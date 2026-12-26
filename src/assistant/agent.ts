// The assistant's tool loop: ask the model, run the tools it calls, feed the
// results back, until it answers in text or the round limit is reached.
// Transport (model streaming, tool calls) is injected so it can be tested.

import type { ChartSpec } from './chart';
import { AssistantTurn, ToolCall, Usage, argumentsComplete, parseArguments } from './stream';

/** Multimodal user content (OpenAI format), used for screenshots. */
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[]; reasoning_content?: string }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolResult {
  text: string;
  isError: boolean;
  /** An image for the model to look at (data URL), e.g. a screenshot. */
  image?: string;
  /** Replaces `text` in the saved conversation when an image was sent (images aren't kept). */
  historyText?: string;
  /** A chart to show the user in the conversation. */
  chart?: ChartSpec;
}

export interface AgentDeps {
  /** Streams one completion; calls onUpdate with the turn so far and resolves with the final turn. */
  complete: (
    messages: ChatMessage[],
    onUpdate: (turn: AssistantTurn) => void,
    signal: AbortSignal,
    opts?: { noTools?: boolean }
  ) => Promise<AssistantTurn>;
  callTool: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>;
  /** Calls that only read may run at the same time; anything touching the screen runs in order. */
  canRunTogether?: (name: string) => boolean;
  /** Called after each tool call (e.g. to open a dashboard the tool created). */
  afterTool?: (name: string, result: ToolResult) => void;
}

/** What the UI shows: thinking, assistant text and the tool steps in between. */
export type Step =
  | { kind: 'thinking'; text: string; durationMs?: number }
  | { kind: 'text'; text: string }
  | {
      kind: 'tool';
      id: string;
      name: string;
      args: string;
      status: 'running' | 'done' | 'error';
      result?: string;
      image?: string;
      chart?: ChartSpec;
    };

export interface AgentResult {
  added: ChatMessage[];
  usage: Usage;
  /** The answer stopped at the tool call limit (the user can continue). */
  limitReached?: boolean;
  /** The answer hit the model's output limit (the user can continue). */
  cutOff?: boolean;
}

/**
 * Thrown when an answer fails partway. `added` is what the conversation keeps,
 * as for a stopped answer, so the next message can build on the work done.
 */
export class FailedError extends Error {
  constructor(
    message: string,
    readonly added: ChatMessage[],
    readonly usage: Usage
  ) {
    super(message);
    this.name = 'FailedError';
  }
}

/**
 * Thrown when the user stops an answer. `added` is what the conversation keeps
 * of it: the finished rounds, a result for every tool call that didn't run, and
 * the partial text, so the model knows what happened before the next message.
 */
export class StoppedError extends Error {
  constructor(
    readonly added: ChatMessage[],
    readonly usage: Usage
  ) {
    super('Stopped.');
    this.name = 'StoppedError';
  }
}

export const STOPPED_NOTE = '[The user stopped this answer here.]';
export const INTERRUPTED_NOTE = '[This answer was interrupted here, before it was finished.]';
export const EMPTY_ANSWER = 'The model returned an empty answer.';

/**
 * Closes an unfinished answer so the conversation stays valid: every tool call
 * gets a result, and the note says why the answer ends there.
 */
export function closeAnswer(added: ChatMessage[], partial: string, note: string, notRun: string): ChatMessage[] {
  const out: ChatMessage[] = [];
  let open: ToolCall[] = [];
  const settle = () => {
    for (const c of open) {
      out.push({ role: 'tool', tool_call_id: c.id, content: notRun });
    }
    open = [];
  };
  for (const m of added) {
    if (m.role !== 'tool') {
      settle();
    }
    out.push(m);
    if (m.role === 'assistant') {
      open = [...(m.tool_calls ?? [])];
    } else if (m.role === 'tool') {
      // By position: ids may repeat from one round to the next.
      const i = open.findIndex((c) => c.id === m.tool_call_id);
      if (i !== -1) {
        open.splice(i, 1);
      }
    }
  }
  settle();
  out.push({ role: 'assistant', content: partial ? `${partial}\n\n${note}` : note });
  return out;
}

/**
 * Servers that send `reasoning_content` want it on every assistant message, so
 * the ones without it (written by the plugin, or saved by an older version)
 * get an empty one. Nothing changes for other servers.
 */
function withReasoning(messages: ChatMessage[]): ChatMessage[] {
  if (!messages.some((m) => m.role === 'assistant' && m.reasoning_content !== undefined)) {
    return messages;
  }
  return messages.map((m) =>
    m.role === 'assistant' && m.reasoning_content === undefined ? { ...m, reasoning_content: '' } : m
  );
}

export const MAX_TOOL_ROUNDS = 50;
const MAX_PARALLEL = 5;
/** After this many identical calls (same tool and arguments) in one answer, the model is told to stop repeating. */
export const REPEAT_LIMIT = 3;
const LIMIT_NOTE =
  '(The tool call limit for this answer is reached; tools are not available now. Tell the user briefly what you did, what is done and what is left. They can reply "continue" for you to go on.)';
// Tool results can be large (dashboards, query rows); cap what goes back to the model.
export const MAX_TOOL_RESULT_CHARS = 20000;

export function truncate(text: string, max = MAX_TOOL_RESULT_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} characters]`;
}

function addUsage(a: Usage, b?: Usage): Usage {
  if (!b) {
    return a;
  }
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
    cost: a.cost === undefined && b.cost === undefined ? undefined : (a.cost ?? 0) + (b.cost ?? 0),
    generationMs:
      a.generationMs === undefined && b.generationMs === undefined
        ? undefined
        : (a.generationMs ?? 0) + (b.generationMs ?? 0),
    firstTokenMs: a.firstTokenMs ?? b.firstTokenMs,
    // The last request shows how full the context ended up.
    contextTokens: b.contextTokens ?? a.contextTokens,
    contextSize: b.contextSize ?? a.contextSize,
    dropped: Math.max(a.dropped ?? 0, b.dropped ?? 0) || undefined,
    shortened: Math.max(a.shortened ?? 0, b.shortened ?? 0) || undefined,
  };
}

/**
 * Runs the loop for the conversation in `messages` (ending with the user's
 * message). Returns the messages to append and the total usage. `onSteps`
 * receives the steps of this reply as they change.
 */
export async function runAgent(
  messages: ChatMessage[],
  deps: AgentDeps,
  onSteps: (steps: Step[]) => void,
  signal: AbortSignal,
  now: () => number = Date.now,
  /** Called after each finished round with the messages so far (to save them). */
  onRound?: (added: ChatMessage[]) => void
): Promise<AgentResult> {
  // `added` is what the conversation keeps; `wire` is what the model gets in
  // this run, the same plus images (too large to keep in history).
  const added: ChatMessage[] = [];
  const wire: ChatMessage[] = [];
  const push = (m: ChatMessage, onWire: ChatMessage = m) => {
    added.push(m);
    wire.push(onWire);
  };
  const steps: Step[] = [];
  let usage: Usage = { promptTokens: 0, completionTokens: 0 };
  const emit = () => onSteps(steps.map((s) => ({ ...s })));

  const seenCalls = new Map<string, number>();
  const ids = new Set(messages.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => c.id) : [])));
  /** Some servers number the calls anew in every answer, or not at all. */
  const unique = (call: ToolCall): ToolCall => {
    let id = call.id;
    for (let n = 1; !id || ids.has(id); n++) {
      id = `${call.id || 'call'}_${n}`;
    }
    ids.add(id);
    return id === call.id ? call : { ...call, id };
  };
  let partial = '';
  try {
    return await loop();
  } catch (e) {
    if (signal.aborted) {
      const note = 'Not run: the user stopped the answer.';
      throw new StoppedError(closeAnswer(added, partial, STOPPED_NOTE, note), usage);
    }
    const message = e instanceof Error ? e.message : String(e);
    const kept = closeAnswer(added, partial, `[This answer failed here: ${message}]`, 'Not run: the answer failed.');
    throw new FailedError(message, kept, usage);
  }

  async function loop(): Promise<AgentResult> {
    for (let round = 0; ; round++) {
      // At the limit, one last turn without tools: the model says where it got to.
      const final = round >= MAX_TOOL_ROUNDS;
      if (final) {
        wire.push({ role: 'user', content: LIMIT_NOTE });
      }
      const start = now();
      let thinkingIndex = -1;
      let thinkingEnd: number | undefined;
      const textIndex = steps.push({ kind: 'text', text: '' }) - 1;
      const sync = (turn: AssistantTurn) => {
        if (turn.reasoning && thinkingIndex === -1) {
          // Thinking goes before this round's text.
          steps.splice(textIndex, 0, { kind: 'thinking', text: '' });
          thinkingIndex = textIndex;
        }
        const tIdx = thinkingIndex === -1 ? textIndex : textIndex + 1;
        if (thinkingIndex !== -1) {
          if (turn.content && thinkingEnd === undefined) {
            thinkingEnd = now();
          }
          steps[thinkingIndex] = { kind: 'thinking', text: turn.reasoning, durationMs: (thinkingEnd ?? now()) - start };
        }
        steps[tIdx] = { kind: 'text', text: turn.content };
        partial = turn.content;
      };
      const turn = await deps.complete(
        withReasoning([...messages, ...wire]),
        (partial) => {
          sync(partial);
          emit();
        },
        signal,
        final ? { noTools: true } : undefined
      );
      sync(turn);
      partial = '';
      usage = addUsage(usage, turn.usage);
      const tIdx = thinkingIndex === -1 ? textIndex : textIndex + 1;
      const calls = final ? [] : turn.toolCalls.filter((c) => c.function.name).map(unique);
      // Providers reject a conversation with broken JSON in it, so a cut-off call is kept without its arguments.
      const kept = calls.map((c) =>
        argumentsComplete(c.function.arguments) ? c : { ...c, function: { ...c.function, arguments: '{}' } }
      );
      push({
        role: 'assistant',
        content: turn.content,
        ...(kept.length ? { tool_calls: kept } : {}),
        ...(turn.returnReasoning ? { reasoning_content: turn.reasoning } : {}),
      });
      if (!turn.content) {
        steps.splice(tIdx, 1);
      }
      emit();
      if (calls.length === 0) {
        if (!turn.content.trim() && turn.finishReason !== 'length') {
          added.pop();
          throw new Error(EMPTY_ANSWER);
        }
        return {
          added,
          usage,
          ...(final ? { limitReached: true } : {}),
          ...(turn.finishReason === 'length' ? { cutOff: true } : {}),
        };
      }
      const images: ContentPart[] = [];
      const run = async (call: ToolCall, stepIndex: number): Promise<ToolResult> => {
        const { name, arguments: raw } = call.function;
        let result: ToolResult;
        if (!argumentsComplete(raw)) {
          result = {
            text: 'Not run: the arguments were not complete JSON (the call was probably cut off). Send the whole call again, shorter if it was long.',
            isError: true,
          };
        } else {
          try {
            result = await deps.callTool(name, parseArguments(raw), signal);
          } catch (e) {
            if (signal.aborted) {
              throw e;
            }
            result = { text: `Tool call failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
          }
        }
        steps[stepIndex] = {
          ...(steps[stepIndex] as Extract<Step, { kind: 'tool' }>),
          status: result.isError ? 'error' : 'done',
          result: result.text,
          ...(result.image ? { image: result.image } : {}),
          ...(result.chart ? { chart: result.chart } : {}),
        };
        emit();
        return result;
      };
      const record = (call: ToolCall, result: ToolResult) => {
        const { name, arguments: raw } = call.function;
        if (!signal.aborted) {
          deps.afterTool?.(name, result);
        }
        const signature = `${name} ${raw}`;
        const repeats = (seenCalls.get(signature) ?? 0) + 1;
        seenCalls.set(signature, repeats);
        const repeatNote =
          repeats >= REPEAT_LIMIT
            ? `\n\nNote: you made this exact call ${repeats} times in this answer. Don't repeat it: change your approach, or answer with what you have.`
            : '';
        const content = truncate(result.isError ? `ERROR: ${result.text}` : result.text) + repeatNote;
        push(
          {
            role: 'tool',
            tool_call_id: call.id,
            content: result.image && result.historyText ? result.historyText : content,
          },
          { role: 'tool', tool_call_id: call.id, content }
        );
        if (result.image && !result.isError) {
          images.push(
            { type: 'text', text: `Image from ${name} (call ${call.id}):` },
            { type: 'image_url', image_url: { url: result.image } }
          );
        }
      };
      for (let i = 0; i < calls.length;) {
        // Tools may finish after the user pressed Stop; the ones behind them must not start.
        signal.throwIfAborted();
        // Neighbouring calls that only read run together.
        const batch = [calls[i]];
        while (
          deps.canRunTogether?.(batch[0].function.name) &&
          i + batch.length < calls.length &&
          batch.length < MAX_PARALLEL &&
          deps.canRunTogether(calls[i + batch.length].function.name)
        ) {
          batch.push(calls[i + batch.length]);
        }
        const running = batch.map((call) => {
          const { name, arguments: args } = call.function;
          const index = steps.push({ kind: 'tool', id: call.id, name, args, status: 'running' }) - 1;
          return () => run(call, index);
        });
        emit();
        const results = await Promise.allSettled(running.map((r) => r()));
        // What finished counts, also when the others were stopped.
        batch.forEach((call, n) => {
          const r = results[n];
          if (r.status === 'fulfilled') {
            record(call, r.value);
          }
        });
        const stopped = results.find((r) => r.status === 'rejected');
        if (stopped) {
          throw stopped.reason;
        }
        i += batch.length;
      }
      signal.throwIfAborted();
      onRound?.([...added]);
      if (images.length) {
        // Tool messages can't carry images, so they follow as a user message (this run only).
        wire.push({ role: 'user', content: images });
      }
    }
  }
}
