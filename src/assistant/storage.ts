// Conversations are kept in the browser's localStorage, per Grafana user.

import type { ChatMessage, Step } from './agent';
import type { Compaction } from './compaction';
import type { PageContext } from './context';
import type { Usage } from './stream';

export interface Exchange {
  user: string;
  steps: Step[];
  error?: string;
  /** Page context that was attached to this message. */
  context?: PageContext;
  /** Number of model messages before this exchange (used to retry it). */
  messagesBefore?: number;
  /** Labels of context items attached by Grafana/plugins. */
  attachments?: string[];
  /** Who opened the assistant with this message (SDK origin). */
  origin?: string;
  model?: string;
  mode?: string;
  usage?: Usage;
  /** The answer stopped at the tool call limit; the user can continue. */
  limitReached?: boolean;
  /** The answer stopped at the model's output limit; the user can continue. */
  cutOff?: boolean;
  /** Still being answered; after a reload this means the answer was interrupted. */
  pending?: boolean;
  /** Every answer to this message after a retry or edit, this one included. */
  versions?: Version[];
  /** Which of `versions` this is. */
  version?: number;
}

/** One attempt at an exchange: what was shown and what the model said. */
export interface Version {
  exchange: Omit<Exchange, 'versions' | 'version'>;
  messages: ChatMessage[];
}

export const MAX_VERSIONS = 4;

/** The exchange without its list of versions. */
export function bare(e: Exchange): Version['exchange'] {
  const { versions, version, ...rest } = e;
  return rest;
}

export interface Conversation {
  id: string;
  title: string;
  updatedAt: number;
  /** Messages sent to the model (without the system prompt). */
  messages: ChatMessage[];
  /** What the UI shows, one entry per user message. */
  exchanges: Exchange[];
  /** Summary of the older messages the model gets instead of them (auto-compaction). */
  compaction?: Compaction;
  /** Changes on every save, to notice that another tab saved it in between. */
  rev?: string;
}

export const MAX_CONVERSATIONS = 50;
/** Tool results kept in saved conversations; the full ones only live while answering. */
export const MAX_SAVED_RESULT = 4000;

export const conversationsKey = (login: string) => `grafana-assistant-app:conversations:${login}`;

export function newConversation(): Conversation {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title: '',
    updatedAt: Date.now(),
    messages: [],
    exchanges: [],
  };
}

export function titleFrom(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}…` : oneLine;
}

export function loadConversations(login: string, storage: Storage = window.localStorage): Conversation[] {
  try {
    const parsed = JSON.parse(storage.getItem(conversationsKey(login)) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Saves the conversation (newest first, empty ones skipped) and returns the updated list. */
export function saveConversation(
  login: string,
  conversation: Conversation,
  storage: Storage = window.localStorage
): Conversation[] {
  conversation = shortened(withoutImages(conversation));
  const others = loadConversations(login, storage).filter((c) => c.id !== conversation.id);
  const list = conversation.exchanges.length ? [conversation, ...others] : others;
  const trimmed = list.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVERSATIONS);
  // Storage full (the quota is shared with Grafana): leave out the oldest
  // conversations, one at a time, never the one being saved.
  const keep = conversation.exchanges.length
    ? [conversation, ...trimmed.filter((c) => c.id !== conversation.id)]
    : trimmed;
  for (let n = keep.length; n >= 1; n--) {
    const fits = keep.slice(0, n);
    try {
      storage.setItem(conversationsKey(login), JSON.stringify(fits));
      return fits.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      // try with one fewer
    }
  }
  // Even this conversation alone doesn't fit: it lives on in memory until the page closes.
  return keep;
}

export function deleteConversation(login: string, id: string, storage: Storage = window.localStorage): Conversation[] {
  const list = loadConversations(login, storage).filter((c) => c.id !== id);
  storage.setItem(conversationsKey(login), JSON.stringify(list));
  return list;
}

/** Whether a conversation matches what the user types in the search field. */
export function matches(c: Conversation, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    return true;
  }
  const text = [
    c.title,
    ...c.exchanges.flatMap((e) => [e.user, ...e.steps.flatMap((s) => (s.kind === 'text' ? [s.text] : []))]),
  ]
    .join('\n')
    .toLowerCase();
  return words.every((w) => text.includes(w));
}

function shortSteps(steps: Step[]): Step[] {
  return steps.map((s) =>
    s.kind === 'tool' && s.result && s.result.length > MAX_SAVED_RESULT
      ? { ...s, result: `${s.result.slice(0, MAX_SAVED_RESULT)}\n…[shortened to save space]` }
      : s
  );
}

/**
 * Tool results are what fills the storage: the copies shown in the steps are
 * shortened, and so are the model's copies in all but the latest exchanges.
 */
function shortened(c: Conversation): Conversation {
  const recent = c.exchanges[c.exchanges.length - 2]?.messagesBefore ?? 0;
  return {
    ...c,
    exchanges: c.exchanges.map((e, i) => ({
      ...e,
      steps: shortSteps(e.steps),
      // Only the last exchange can be switched to another version.
      ...(e.versions
        ? i === c.exchanges.length - 1
          ? {
              versions: e.versions.map((v) => ({
                ...v,
                exchange: { ...v.exchange, steps: shortSteps(v.exchange.steps) },
              })),
            }
          : { versions: undefined, version: undefined }
        : {}),
    })),
    messages: c.messages.map((m, i) =>
      m.role === 'tool' && i < recent && m.content.length > MAX_SAVED_RESULT
        ? { ...m, content: `${m.content.slice(0, MAX_SAVED_RESULT)}\n…[shortened to save space]` }
        : m
    ),
  };
}

/** Screenshots are large; they're shown while answering but never stored. */
export function withoutImages(c: Conversation): Conversation {
  const strip = (steps: Step[]) =>
    steps.map((s) => {
      if (s.kind !== 'tool' || !s.image) {
        return s;
      }
      const { image, ...rest } = s;
      return rest;
    });
  const shows = (steps: Step[]) => steps.some((s) => s.kind === 'tool' && s.image);
  const hasImage =
    c.exchanges.some((e) => shows(e.steps) || e.versions?.some((v) => shows(v.exchange.steps))) ||
    c.messages.some((m) => m.role === 'user' && Array.isArray(m.content));
  if (!hasImage) {
    return c;
  }
  return {
    ...c,
    exchanges: c.exchanges.map((e) => ({
      ...e,
      steps: strip(e.steps),
      ...(e.versions
        ? {
            versions: e.versions.map((v) => ({
              ...v,
              exchange: { ...v.exchange, steps: strip(v.exchange.steps) },
            })),
          }
        : {}),
    })),
    messages: c.messages.filter((m) => !(m.role === 'user' && Array.isArray(m.content))),
  };
}
