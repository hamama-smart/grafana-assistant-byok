// Talks to our plugin backend: model config and streamed chat completions
// (OpenRouter via the backend, which holds the key, enforces the allowed
// models and adds the org rules).

import { getBackendSrv } from '@grafana/runtime';
import { lastValueFrom } from 'rxjs';
import { PLUGIN_ID, grafanaPath } from '../constants';
import { Rule, parseRules } from './rules';
import { sessionFetch } from './sessionFetch';
import { AssistantTurn, SSEParser, applyChunk, emptyTurn } from './stream';

const BASE = `/api/plugins/${PLUGIN_ID}/resources`;

export interface ModelOption {
  id: string;
  label?: string;
  reasoning?: boolean;
  /** Accepts images (enables the screenshot tool). */
  vision?: boolean;
  /** Context window (tokens), from the admin or the provider. */
  contextLength?: number;
  /** Context size users start with. */
  defaultContext?: number;
  /** Dollars per million tokens; unset when unknown. */
  promptPrice?: number;
  completionPrice?: number;
  /** One of the admin's recommended models. */
  recommended?: boolean;
}

export interface AssistantConfig {
  configured: boolean;
  /** The recommended models; `fetchModels` has all of them. */
  models: ModelOption[];
  defaultModel: string;
  efforts: string[];
  defaultEffort: string;
  orgRules: Rule[];
  isAdmin: boolean;
}

export async function fetchConfig(): Promise<AssistantConfig> {
  const res = await lastValueFrom(
    getBackendSrv().fetch<AssistantConfig>({ url: `${BASE}/config`, showErrorAlert: false })
  );
  return { ...res.data, orgRules: parseRules(res.data.orgRules) };
}

/** Every model the user can pick, the recommended ones first. */
export async function fetchModels(): Promise<{ models: ModelOption[]; error?: string }> {
  const res = await lastValueFrom(
    getBackendSrv().fetch<{ models: ModelOption[]; error?: string }>({ url: `${BASE}/models`, showErrorAlert: false })
  );
  return res.data;
}

export interface CompletionRequest {
  model?: string;
  effort?: string;
  messages: unknown[];
  tools?: unknown[];
  maxTokens?: number;
}

/** The provider is busy or briefly unreachable; the request is tried again after `delayMs`. */
export interface RetryInfo {
  attempt: number;
  delayMs: number;
  message: string;
}

export const LOST_CONNECTION = 'The connection to the model was lost before the answer was finished.';
const SESSION_EXPIRED = 'Your Grafana session has expired. Reload the page and sign in again.';
const MAX_ATTEMPTS = 4;
/** Provider errors that usually pass: rate limits and overload. */
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

class RequestError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
    readonly retryAfterMs?: number
  ) {
    super(message);
  }
}

async function errorFrom(res: Response): Promise<RequestError> {
  if (res.status === 401) {
    return new RequestError(SESSION_EXPIRED, false);
  }
  let message = `The assistant backend returned ${res.status}`;
  // Our backend answers 502 for every provider error and says which one it was.
  let status = res.status;
  let retryAfterMs: number | undefined;
  try {
    const body = await res.json();
    const detail =
      body?.detail?.error?.metadata?.raw ?? body?.detail?.error?.message ?? body?.detail?.message ?? undefined;
    const error = body?.error ?? body?.message;
    const text = typeof error === 'string' ? error.replace(/\.?$/, '.') : '';
    message =
      [text, typeof detail === 'string' && detail && `Provider’s message: ${detail}`].filter(Boolean).join(' ') ||
      message;
    if (typeof body?.status === 'number') {
      status = body.status;
    }
    if (typeof body?.retryAfter === 'number') {
      retryAfterMs = body.retryAfter * 1000;
    }
  } catch {
    // keep the status message
  }
  return new RequestError(message, TRANSIENT.has(status), retryAfterMs);
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal.aborted) {
      stop();
    } else {
      signal.addEventListener('abort', stop, { once: true });
    }
  });
}

/**
 * Streams one completion. Calls `onUpdate` with the turn so far and resolves
 * with the final turn. Rejects with the provider's message on errors. Rate
 * limits and outages are retried while nothing has arrived yet.
 */
export async function streamCompletion(
  req: CompletionRequest,
  onUpdate: (turn: AssistantTurn) => void,
  signal: AbortSignal,
  onRetry?: (info: RetryInfo | null) => void
): Promise<AssistantTurn> {
  for (let attempt = 1; ; attempt++) {
    let started = false;
    try {
      return await streamOnce(
        req,
        (turn) => {
          if (!started) {
            started = true;
            onRetry?.(null);
          }
          onUpdate(turn);
        },
        signal
      );
    } catch (e) {
      const transient = e instanceof RequestError && e.transient;
      if (signal.aborted || started || !transient || attempt >= MAX_ATTEMPTS) {
        throw e;
      }
      const backoff = 1000 * 2 ** (attempt - 1) * (0.75 + Math.random() / 2);
      const delayMs = Math.round(Math.min(30000, Math.max(e.retryAfterMs ?? 0, backoff)));
      onRetry?.({ attempt, delayMs, message: e.message });
      await wait(delayMs, signal);
    }
  }
}

async function streamOnce(
  req: CompletionRequest,
  onUpdate: (turn: AssistantTurn) => void,
  signal: AbortSignal
): Promise<AssistantTurn> {
  const started = performance.now();
  let res: Response;
  try {
    res = await sessionFetch(grafanaPath(`${BASE}/chat/completions`), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        model: req.model,
        effort: req.effort,
        messages: req.messages,
        tools: req.tools?.length ? req.tools : undefined,
        max_tokens: req.maxTokens,
      }),
      signal,
    });
  } catch (e) {
    if (signal.aborted) {
      throw e;
    }
    throw new RequestError('Grafana can’t be reached. Check your connection.', true);
  }
  if (!res.ok || !res.body) {
    throw await errorFrom(res);
  }
  let firstToken: number | undefined;
  let complete = false;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SSEParser();
  let turn = emptyTurn();
  for (;;) {
    let next;
    try {
      next = await reader.read();
    } catch (e) {
      throw signal.aborted ? e : new Error(LOST_CONNECTION);
    }
    // The last event may come without its closing blank line.
    const text = next.done ? '\n\n' : decoder.decode(next.value, { stream: true });
    for (const data of parser.push(text)) {
      if (data === '[DONE]') {
        complete = true;
        continue;
      }
      let chunk: unknown;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      const err = (chunk as { error?: { message?: string } | string }).error;
      if (err) {
        throw new Error((typeof err === 'string' ? err : err.message) || 'The model returned an error.');
      }
      const before = turn;
      turn = applyChunk(turn, chunk);
      if (
        firstToken === undefined &&
        (turn.content !== before.content || turn.reasoning !== before.reasoning || turn.toolCalls !== before.toolCalls)
      ) {
        firstToken = performance.now();
      }
      onUpdate(turn);
    }
    if (next.done) {
      break;
    }
  }
  if (!complete && !turn.finishReason) {
    throw new Error(LOST_CONNECTION);
  }
  if (turn.usage) {
    const end = performance.now();
    turn = {
      ...turn,
      usage: {
        ...turn.usage,
        generationMs: firstToken === undefined ? undefined : Math.round(end - firstToken),
        firstTokenMs: firstToken === undefined ? undefined : Math.round(firstToken - started),
        contextTokens: turn.usage.promptTokens,
      },
    };
  }
  return turn;
}
