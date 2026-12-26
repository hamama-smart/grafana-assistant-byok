// One chat state for the whole plugin, shared by the side chat, the full page
// and the inline assistant, so a conversation continues when you switch views
// or navigate.

import { COMPACT_STEP, Compaction, modelHistory } from '../assistant/compaction';
import { useSyncExternalStore } from 'react';
import { ACTIVE_CHAT_ID_KEY, PLUGIN_BASE_URL } from '../constants';
import {
  AgentDeps,
  ChatMessage,
  FailedError,
  INTERRUPTED_NOTE,
  STOPPED_NOTE,
  Step,
  StoppedError,
  closeAnswer,
  runAgent,
} from '../assistant/agent';
import { CONTEXT_MARKER } from '../assistant/budget';
import { PageContext, contextForPrompt } from '../assistant/context';
import {
  Conversation,
  Exchange,
  MAX_VERSIONS,
  Version,
  allVersions,
  conversationsKey,
  deleteConversation,
  loadConversations,
  newConversation,
  saveConversation,
  titleFrom,
} from '../assistant/storage';
import { ChatContextItem, chipOf, formatItem, mergeItems } from '../sdk/contextItems';
import { beat, isRunning } from './heartbeat';

/** What callers pass when opening the assistant (SDK openAssistant / sidebar props). */
export interface OpenRequest {
  requestId?: string;
  prompt?: string;
  context?: ChatContextItem[];
  autoSend?: boolean;
  origin?: string;
  mode?: string;
  chatId?: string;
  appendContext?: boolean;
  skill?: string;
}

export interface ChatState {
  conversations: Conversation[];
  current: Conversation;
  /** Steps of the reply being generated, if any. */
  live: Step[] | null;
  /** The conversation that reply belongs to (another one may be on screen). */
  liveId: string | null;
  /** Shown while waiting to ask a busy provider again. */
  notice: string | null;
  /** The older messages are being summarized on request. */
  compacting: boolean;
  /** The last message of this conversation is being edited; `draft` was in the composer before. */
  editing: { id: string; draft: string } | null;
  /** Context derived from the page the user is on (dashboard/panel). */
  context: PageContext | null;
  /** True when the user removed the page context chip. */
  contextDismissed: boolean;
  /** Context set explicitly (e.g. "Ask about this panel"); kept until the user leaves that dashboard. */
  contextPinned: boolean;
  /** Context items attached by Grafana/plugins (SDK), sent with the next message. */
  attached: ChatContextItem[];
  /** The composer text (shared by the side chat and the full page). */
  input: string;
  /** Bumped when something asks the composer to take focus. */
  focusTick: number;
  model?: string;
  effort?: string;
  /** Attach a snapshot of what's on screen (get_current) to each message. */
  attachScreen: boolean;
  /** Context size chosen for the current model (tokens); unset = the model's default. */
  contextSize?: number;
  mode: string;
  skill?: string;
}

export interface SendEnv {
  /** Builds the model/tool transport for this message. */
  makeDeps: (opts: {
    model?: string;
    effort?: string;
    contextSize?: number;
    mode: string;
    skill?: string;
    /** The provider is busy: what to tell the user (null: it answered). */
    onNotice: (notice: string | null) => void;
  }) => Promise<AgentDeps>;
  /**
   * Summarizes older messages when the conversation (plus `next`) gets close
   * to the context size, or always with `force`. Null: nothing to do.
   */
  compact?: (
    conversation: Conversation,
    opts: { force: boolean; next?: ChatMessage },
    signal: AbortSignal
  ) => Promise<Compaction | null>;
  /** What's on screen right now, for "attach what's on screen". */
  snapshot?: () => Promise<string>;
}

const DRAW_MS = 40;

/** The error of an answer the user stopped. */
export const STOPPED = 'Stopped.';

type Listener = () => void;

/** The user is on the assistant's full page, not on the page the context is about. */
const onOwnPage = () => window.location.pathname.includes(PLUGIN_BASE_URL);

/** After a page reload the conversation that was on screen continues, if it was used this recently. */
export const RESUME_WITHIN_MS = 6 * 3600 * 1000;

function resumable(conversations: Conversation[], storage: Storage): Conversation | undefined {
  try {
    const id = storage.getItem(ACTIVE_CHAT_ID_KEY);
    const c = id ? conversations.find((x) => x.id === id) : undefined;
    return c && Date.now() - c.updatedAt < RESUME_WITHIN_MS ? c : undefined;
  } catch {
    return undefined;
  }
}

export class ChatStore {
  private state: ChatState;
  private listeners = new Set<Listener>();
  private abort: AbortController | null = null;
  private handledRequests = new Set<string>();
  /** The conversation being answered, as last saved. */
  private running: Conversation | null = null;

  constructor(
    private login: string,
    private storage: Storage = window.localStorage
  ) {
    const conversations = loadConversations(login, storage);
    this.state = {
      conversations,
      current: resumable(conversations, storage) ?? newConversation(),
      live: null,
      liveId: null,
      notice: null,
      compacting: false,
      editing: null,
      context: null,
      contextDismissed: false,
      contextPinned: false,
      attached: [],
      input: '',
      focusTick: 0,
      attachScreen: false,
      mode: 'assistant',
    };
  }

  getState = (): ChatState => this.state;

  /**
   * Follows what other tabs save: the list, and the conversation on screen when
   * nothing is being answered here. Returns the function that stops it.
   */
  watchOtherTabs(target: Window = window): () => void {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== conversationsKey(this.login)) {
        return;
      }
      const conversations = this.withUnsaved(loadConversations(this.login, this.storage));
      const { current } = this.state;
      const stored = conversations.find((c) => c.id === current.id);
      const newer =
        stored && (stored.rev !== current.rev ? stored.updatedAt >= current.updatedAt : stored.title !== current.title);
      this.set({ conversations, ...(newer && !this.busy && !this.state.editing ? { current: stored } : {}) });
    };
    target.addEventListener('storage', onStorage);
    return () => target.removeEventListener('storage', onStorage);
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<ChatState>) {
    this.state = { ...this.state, ...patch };
    if (patch.current) {
      this.writeActiveChat();
    }
    this.listeners.forEach((l) => l());
  }

  /** Core reads this to add "Ask Assistant" requests to the conversation on screen. */
  private writeActiveChat() {
    try {
      if (this.state.current.exchanges.length) {
        this.storage.setItem(ACTIVE_CHAT_ID_KEY, this.state.current.id);
      } else {
        this.storage.removeItem(ACTIVE_CHAT_ID_KEY);
      }
    } catch {
      // storage unavailable
    }
  }

  /** Another tab is writing this conversation's last answer. */
  answeredElsewhere(id: string): boolean {
    return id !== this.running?.id && isRunning(id, this.storage);
  }

  get busy() {
    return this.state.live !== null || this.state.compacting;
  }

  /** Saves with a new revision. If another tab saved the conversation meanwhile, this one becomes a copy. */
  private save(c: Conversation): Conversation {
    const stored = this.find(c.id);
    const conflict = stored?.rev !== undefined && stored.rev !== c.rev;
    const saved: Conversation = {
      ...c,
      // Renaming, here or in another tab, changes the title but not the revision.
      ...(conflict ? { id: newConversation().id } : { title: stored?.title || c.title }),
      rev: Math.random().toString(36).slice(2, 10),
    };
    this.store(saved);
    return saved;
  }
  private conversationsSaved: Conversation[] = [];

  private store(c: Conversation) {
    this.unsaved.delete(c.id);
    const list = saveConversation(this.login, c, this.storage, () => this.unsaved.set(c.id, c));
    this.conversationsSaved = this.withUnsaved(list);
  }

  /** Conversations the browser has no room for: they last until the page closes. */
  private unsaved = new Map<string, Conversation>();

  isUnsaved(id: string): boolean {
    return this.unsaved.has(id);
  }

  private withUnsaved(list: Conversation[]): Conversation[] {
    return this.unsaved.size
      ? [...this.unsaved.values(), ...list.filter((c) => !this.unsaved.has(c.id))].sort(
          (a, b) => b.updatedAt - a.updatedAt
        )
      : list;
  }

  /** The newest copy of a conversation. */
  private find(id: string): Conversation | undefined {
    return this.unsaved.get(id) ?? loadConversations(this.login, this.storage).find((x) => x.id === id);
  }

  setModel(model: string) {
    this.set({ model });
  }

  setEffort(effort: string) {
    this.set({ effort });
  }

  setAttachScreen(attachScreen: boolean) {
    this.set({ attachScreen });
  }

  setContextSize(contextSize: number | undefined) {
    this.set({ contextSize });
  }

  setMode(mode: string) {
    this.set({ mode });
  }

  setSkill(skill: string | undefined) {
    this.set({ skill });
  }

  setInput(input: string) {
    this.set({ input });
  }

  focus() {
    this.set({ focusTick: this.state.focusTick + 1 });
  }

  /**
   * Context from the current page. A pinned context (set with `pin`, e.g. from a
   * panel menu) wins over page tracking until the user leaves its dashboard.
   */
  setPageContext(context: PageContext | null, opts: { pin?: boolean } = {}) {
    if (opts.pin) {
      this.set({ context, contextDismissed: false, contextPinned: true });
      return;
    }
    const current = this.state.context;
    if (
      this.state.contextPinned &&
      current &&
      'dashboardUid' in current &&
      context &&
      'dashboardUid' in context &&
      context.dashboardUid === current.dashboardUid
    ) {
      return;
    }
    if (JSON.stringify(context) !== JSON.stringify(current)) {
      this.set({ context, contextDismissed: false, contextPinned: false });
    }
  }

  dismissContext() {
    this.set({ context: null, contextDismissed: true, contextPinned: false });
  }

  attach(items: ChatContextItem[]) {
    this.set({ attached: mergeItems(this.state.attached, items) });
  }

  detach(id: string) {
    this.set({ attached: this.state.attached.filter((i) => i.node.id !== id) });
  }

  newChat() {
    this.set({ current: newConversation(), attached: [], skill: undefined, ...this.endEdit() });
  }

  select(id: string) {
    if (id === this.state.current.id) {
      return;
    }
    const c =
      this.running?.id === id ? this.running : (this.find(id) ?? this.state.conversations.find((x) => x.id === id));
    if (c) {
      this.set({ current: c, ...this.endEdit() });
    }
  }

  /** Deletes a conversation; `restore` brings it back. The one being answered can't be deleted. */
  remove(id: string): Conversation | undefined {
    if (this.running?.id === id) {
      return undefined;
    }
    const removed = this.state.conversations.find((c) => c.id === id);
    this.unsaved.delete(id);
    const conversations = this.withUnsaved(deleteConversation(this.login, id, this.storage));
    const open = this.state.current.id === id;
    this.set({ conversations, ...(open ? { current: newConversation(), ...this.endEdit() } : {}) });
    return removed;
  }

  restore(c: Conversation) {
    this.store(c);
    this.set({ conversations: this.conversationsSaved });
  }

  rename(id: string, title: string) {
    const name = title.replace(/\s+/g, ' ').trim();
    const c = this.find(id);
    if (!c || !name || this.running?.id === id) {
      return;
    }
    // The revision stays: whoever is answering this conversation goes on in it.
    this.store({ ...c, title: name });
    const { current } = this.state;
    this.set({
      conversations: this.conversationsSaved,
      ...(current.id === id ? { current: { ...current, title: name } } : {}),
    });
  }

  /** Puts the last message in the composer to change it and ask again. */
  startEdit() {
    const { current, input, editing } = this.state;
    const last = current.exchanges[current.exchanges.length - 1];
    if (last && !this.busy) {
      this.set({
        editing: { id: current.id, draft: editing ? editing.draft : input },
        input: last.user,
        focusTick: this.state.focusTick + 1,
      });
    }
  }

  cancelEdit() {
    this.set(this.endEdit());
  }

  /** Leaves edit mode and puts back what was in the composer before. */
  private endEdit(): Partial<ChatState> {
    const { editing } = this.state;
    return editing ? { editing: null, input: editing.draft } : {};
  }

  /** Shows another answer to the last message (after a retry or edit). */
  showVersion(index: number) {
    const c = this.state.current;
    const last = c.exchanges[c.exchanges.length - 1];
    if (!last || this.busy || this.answeredElsewhere(c.id)) {
      return;
    }
    const versions = allVersions(last, c.messages.slice(last.messagesBefore ?? 0));
    const v = versions[index];
    if (!v) {
      return;
    }
    const exchange: Exchange = { ...v.exchange, versions, version: index };
    const saved = this.save({
      ...c,
      exchanges: [...c.exchanges.slice(0, -1), exchange],
      messages: [...c.messages.slice(0, last.messagesBefore ?? 0), ...v.messages],
    });
    this.set({ current: saved, conversations: this.conversationsSaved });
  }

  stop() {
    this.abort?.abort();
  }

  /** Summarizes the older messages now ("Compact now" in the context meter). */
  async compactNow(env: SendEnv): Promise<boolean> {
    if (this.busy || !env.compact) {
      return false;
    }
    const conversation = this.state.current;
    const controller = new AbortController();
    this.abort = controller;
    this.set({ compacting: true });
    try {
      const next = await env.compact(conversation, { force: true }, controller.signal);
      if (!next) {
        return false;
      }
      const updated = this.save({ ...conversation, compaction: next, updatedAt: Date.now() });
      this.set({
        conversations: this.conversationsSaved,
        ...(this.state.current.id === conversation.id ? { current: updated } : {}),
      });
      return true;
    } catch {
      return false;
    } finally {
      this.abort = null;
      this.set({ compacting: false });
    }
  }

  /**
   * Handles a request to open the assistant (from openAssistant/toggleAssistant
   * in Grafana or another plugin). Each requestId is handled once.
   */
  open(req: OpenRequest, env: SendEnv) {
    if (req.requestId) {
      if (this.handledRequests.has(req.requestId)) {
        return;
      }
      this.handledRequests.add(req.requestId);
    }
    if (req.chatId && req.chatId !== this.state.current.id) {
      this.select(req.chatId);
    } else if (!req.chatId && !req.appendContext && (req.prompt || req.context?.length) && !this.busy) {
      // A new request starts a new conversation unless it continues one.
      this.set({ current: newConversation(), attached: [], ...this.endEdit() });
    }
    if (req.mode) {
      this.setMode(req.mode);
    }
    if (req.skill) {
      this.setSkill(req.skill.replace(/^\//, ''));
    }
    if (req.context?.length) {
      this.attach(req.context);
    }
    const prompt = req.prompt?.trim();
    if (!prompt) {
      return;
    }
    // Naming a skill never auto-sends (SDK contract).
    const autoSend = req.skill ? false : (req.autoSend ?? true);
    if (autoSend && !this.busy) {
      void this.send(prompt, env, { origin: req.origin });
    } else {
      this.set({ input: prompt, focusTick: this.state.focusTick + 1 });
    }
  }

  /**
   * Sends a message. With `retry`, the last exchange is asked again (with the
   * same context) and its earlier answers stay available as versions. Only a
   * message typed in the composer (`typed`) clears the composer.
   */
  async send(text: string, env: SendEnv, opts: { retry?: boolean; origin?: string; typed?: boolean } = {}) {
    const content = text.trim();
    if (!content || this.busy) {
      return;
    }
    let base = this.state.current;
    const last = opts.retry ? base.exchanges[base.exchanges.length - 1] : undefined;
    let versions: Version[] = [];
    // Retries reuse the first attempt's context, whatever page is open now.
    let reuse: string | undefined;
    if (last) {
      const before = last.messagesBefore ?? base.messages.length;
      const sent = base.messages[before]?.content;
      reuse = typeof sent === 'string' ? (sent.split(CONTEXT_MARKER)[1] ?? '') : undefined;
      versions = allVersions(last, base.messages.slice(before));
      base = { ...base, messages: base.messages.slice(0, before), exchanges: base.exchanges.slice(0, -1) };
      if (base.compaction && base.compaction.upTo > base.messages.length) {
        base = { ...base, compaction: undefined };
      }
    }
    const retrying = reuse !== undefined;
    const pageContext = retrying ? (last?.context ?? null) : this.state.context;
    const attached = retrying ? [] : this.state.attached;
    let contextBlocks = retrying
      ? [reuse!].filter(Boolean)
      : [...(pageContext ? [contextForPrompt(pageContext, onOwnPage())] : []), ...attached.map(formatItem)];
    const history = base.messages;
    const attachScreen = !retrying && this.state.attachScreen && Boolean(env.snapshot);
    const { model, effort, contextSize, mode, skill } = this.state;
    let exchange: Exchange = {
      user: content,
      steps: [],
      context: pageContext ?? undefined,
      attachments: retrying ? last?.attachments : attached.map((i) => chipOf(i).label),
      origin: last?.origin ?? opts.origin,
      messagesBefore: history.length,
      model,
      mode,
      pending: true,
    };
    const messageFor = (): ChatMessage => ({
      role: 'user',
      content: contextBlocks.length ? `${content}${CONTEXT_MARKER}${contextBlocks.join('\n\n')}` : content,
    });
    let userMessage = messageFor();
    let compaction = base.compaction;
    let steps: Step[] = [];
    const controller = new AbortController();
    this.abort = controller;

    // Saved at once and after every round, so a reload or crash doesn't lose the question or the work.
    const checkpoint = (added: ChatMessage[]) => {
      const kept: ChatMessage[] = [userMessage, ...closeAnswer(added, '', INTERRUPTED_NOTE, 'Not run: interrupted.')];
      const next: Conversation = {
        ...(this.running ?? base),
        title: base.title || titleFrom(content),
        updatedAt: Date.now(),
        messages: [...history, ...kept],
        compaction,
        exchanges: [
          ...base.exchanges,
          {
            ...exchange,
            steps: steps.filter((s) => s.kind !== 'tool' || s.status !== 'running'),
            ...(versions.length ? { versions, version: versions.length } : {}),
          },
        ],
      };
      const from = this.running?.id ?? base.id;
      const saved = this.save(next);
      this.running = saved;
      this.set({
        conversations: this.conversationsSaved,
        liveId: saved.id,
        ...(this.state.current.id === from ? { current: saved } : {}),
      });
    };
    // Tokens arrive faster than the screen needs them: draw at most every 40 ms.
    let draw: ReturnType<typeof setTimeout> | undefined;
    const show = (s: Step[]) => {
      steps = s;
      draw ??= setTimeout(() => {
        draw = undefined;
        this.set({ live: steps });
      }, DRAW_MS);
    };
    const stopBeat = beat(() => this.running?.id ?? base.id, this.storage);
    this.set({
      live: [],
      ...(opts.typed ? { input: '' } : {}),
      // What was in the composer before the edit comes back.
      ...this.endEdit(),
      ...(retrying ? {} : { attached: [] }),
    });
    checkpoint([]);

    let kept: ChatMessage[];
    try {
      if (attachScreen) {
        const snap = await env.snapshot!().catch(() => '');
        if (snap && !controller.signal.aborted) {
          contextBlocks = [...contextBlocks, `What's on screen right now (including unsaved changes):\n${snap}`];
          userMessage = messageFor();
        }
      }
      // Auto-compaction: summarize older messages if the context is getting full.
      if (env.compact) {
        const step: Step = { kind: 'tool', id: 'compact', name: COMPACT_STEP, args: '{}', status: 'running' };
        let shown = false;
        const timer = setTimeout(() => {
          shown = true;
          this.set({ live: [step] });
        }, 300);
        try {
          const next = await env.compact(
            { ...base, compaction },
            { force: false, next: userMessage },
            controller.signal
          );
          if (next) {
            compaction = next;
            show([{ ...step, status: 'done', result: next.summary }]);
            checkpoint([]);
          } else if (shown) {
            this.set({ live: [] });
          }
        } catch (e) {
          if (controller.signal.aborted) {
            throw e;
          }
          // Not fatal: the request is still trimmed to fit.
        } finally {
          clearTimeout(timer);
        }
      }
      const compactSteps = steps;
      const deps = await env.makeDeps({
        model,
        effort,
        contextSize,
        mode,
        skill,
        onNotice: (notice) => this.set({ notice }),
      });
      const result = await runAgent(
        [...modelHistory(history, compaction), userMessage],
        deps,
        (s) => show([...compactSteps, ...s]),
        controller.signal,
        Date.now,
        checkpoint
      );
      kept = result.added;
      exchange = {
        ...exchange,
        usage: result.usage,
        ...(result.limitReached ? { limitReached: true } : {}),
        ...(result.cutOff ? { cutOff: true } : {}),
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const partial = e instanceof StoppedError || e instanceof FailedError ? e : undefined;
      const usage = partial?.usage;
      kept =
        partial?.added ??
        closeAnswer([], '', controller.signal.aborted ? STOPPED_NOTE : `[This answer failed here: ${message}]`, '');
      exchange = {
        ...exchange,
        error: controller.signal.aborted ? STOPPED : message,
        usage: usage && (usage.promptTokens || usage.completionTokens) ? usage : undefined,
      };
    }
    // Nothing is running any more, whatever the steps said when it ended.
    steps = steps.map((s) => (s.kind === 'tool' && s.status === 'running' ? { ...s, status: 'error' as const } : s));
    exchange = { ...exchange, steps, pending: undefined };
    const messages = [userMessage, ...kept];
    if (versions.length) {
      const all = [...versions, { exchange, messages }].slice(-MAX_VERSIONS);
      exchange = { ...exchange, versions: all, version: all.length - 1 };
    }
    const from = this.running?.id ?? base.id;
    const finished = this.save({
      ...(this.running ?? base),
      updatedAt: Date.now(),
      messages: [...history, ...messages],
      compaction,
      exchanges: [...base.exchanges, exchange],
    });
    clearTimeout(draw);
    stopBeat();
    this.abort = null;
    this.running = null;
    this.set({
      conversations: this.conversationsSaved,
      live: null,
      liveId: null,
      notice: null,
      ...(this.state.current.id === from ? { current: finished } : {}),
    });
  }
}

let store: ChatStore | null = null;

/** The plugin-wide store for this browser tab. */
export function getChatStore(login: string): ChatStore {
  if (!store) {
    store = new ChatStore(login);
    store.watchOtherTabs();
  }
  return store;
}

/** For tests. */
export function resetChatStore() {
  store = null;
}

export function useChatState(s: ChatStore): ChatState {
  return useSyncExternalStore(s.subscribe, s.getState);
}
