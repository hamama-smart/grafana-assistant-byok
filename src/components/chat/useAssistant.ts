import { capturePage } from '../../assistant/capture';
import { CHART_TOOL, chartTool } from '../../assistant/chart';
import { Rule, parseRules, rulesForPrompt } from '../../assistant/rules';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePageComponents, usePageContext, useQuestions } from '@grafana/assistant';
import { useRestrictedGrafanaApis } from '@grafana/data';
import { mcp } from '@grafana/llm';
import { useMcpClient } from '../../assistant/mcpClient';
import { config, getBackendSrv, isAppPluginInstalled, locationService, usePluginUserStorage } from '@grafana/runtime';
import type { AgentDeps } from '../../assistant/agent';
import {
  AssistantConfig,
  ModelOption,
  fetchConfig,
  fetchModels,
  streamCompletion,
} from '../../assistant/backendClient';
import {
  COMPACT_AT,
  KEEP_RECENT,
  SUMMARIZER_PROMPT,
  compactionCut,
  modelHistory,
  transcript,
} from '../../assistant/compaction';
import {
  ContextPart,
  breakdown,
  calibrate,
  contextOptions,
  estimateTokens,
  fitMessages,
  messagesTokens,
  minimumContextSize,
  outputReserve,
} from '../../assistant/budget';
import {
  ClientTool,
  DashboardMutationAPI,
  buildClientTools,
  currentView,
  dashboardToOpen,
  goTo,
  onDashboardPath,
} from '../../assistant/clientTools';
import { PageContext, contextForPrompt, contextFromLocation } from '../../assistant/context';
import { systemPrompt } from '../../assistant/prompt';
import { McpContent, mcpResult } from '../../assistant/mcpResult';
import { NEEDS_APP, filterToolsByAvailability } from '../../assistant/toolFilter';
import { PLUGIN_BASE_URL } from '../../constants';
import { ChatContextItem, formatItem } from '../../sdk/contextItems';
import { findSkill, useAssistantExtensions } from '../../sdk/extensions';
import type { Conversation } from '../../assistant/storage';
import { ChatStore, OpenRequest, SendEnv, getChatStore, useChatState } from '../../state/chatStore';

/** What the context meter shows. */
export interface ContextInfo {
  parts: ContextPart[];
  /** Estimated tokens of the next request. */
  total: number;
  size: number;
  contextLength: number;
  options: number[];
  /** Kept free for the answer. */
  reserve: number;
  /** Smaller sizes can't hold the instructions and tools. */
  minSize: number;
  /** Prompt tokens the provider reported for the last request. */
  lastActual?: number;
  lastTrimmed: boolean;
  /** The older messages are summarized (auto-compaction). */
  compacted?: { upTo: number; tokensBefore: number };
  /** There are older messages that could be summarized. */
  canCompact: boolean;
}

export type Health =
  | { state: 'loading' }
  | { state: 'ok' }
  /** `setup`: an admin has to configure the plugin first; otherwise trying again may help. */
  | { state: 'error'; message: string; setup?: boolean };

type DatasourceInfo = { uid: string; type: string };
const DATASOURCES_TTL_MS = 60000;
let datasourcesCache: { at: number; list: Promise<DatasourceInfo[] | null> } | null = null;
/**
 * The data sources this user can see, or null when they can't be read (then no
 * tool is left out because of them). Only good answers are kept, for a minute.
 */
function datasources(): Promise<DatasourceInfo[] | null> {
  if (!datasourcesCache || Date.now() - datasourcesCache.at > DATASOURCES_TTL_MS) {
    const list = getBackendSrv()
      .get<DatasourceInfo[]>('/api/datasources', undefined, undefined, { showErrorAlert: false })
      .catch(() => {
        datasourcesCache = null;
        // Without permission to list them, Grafana's own settings still name the usable ones.
        const known = Object.values(config.datasources ?? {}).filter((d) => d.uid && d.type);
        return known.length ? known.map((d) => ({ uid: d.uid, type: d.type })) : null;
      });
    datasourcesCache = { at: Date.now(), list };
  }
  return datasourcesCache.list;
}

let appsPromise: Promise<Set<string>> | null = null;
/** The app plugins some Grafana tools need, of those that are installed. */
function installedApps(): Promise<Set<string>> {
  if (!appsPromise) {
    const ids = Array.from(new Set(NEEDS_APP.map((n) => n.app)));
    appsPromise = Promise.all(ids.map((id) => isAppPluginInstalled(id).catch(() => false))).then(
      (installed) => new Set(ids.filter((_, i) => installed[i]))
    );
  }
  return appsPromise;
}

/** How long the chat waits for the user's saved preferences. */
const PREFS_WAIT_MS = 3000;
const CONFIG_TTL_MS = 5 * 60000;
let configPromise: Promise<AssistantConfig> | null = null;
let configAt = 0;
function loadConfig(): Promise<AssistantConfig> {
  if (!configPromise || Date.now() - configAt > CONFIG_TTL_MS) {
    configAt = Date.now();
    configPromise = fetchConfig().catch((e) => {
      configPromise = null;
      throw e;
    });
  }
  return configPromise;
}

type Catalog = Awaited<ReturnType<typeof fetchModels>>;
let catalogPromise: Promise<Catalog> | null = null;
let catalogAt = 0;
/** The last list that could be read, for new chat views. */
let lastCatalog: Catalog | null = null;
/** All the models users can pick. Only read when needed: there can be hundreds. */
function loadCatalog(): Promise<Catalog> {
  if (!catalogPromise || Date.now() - catalogAt > CONFIG_TTL_MS) {
    catalogAt = Date.now();
    const mine = fetchModels()
      .catch((): Catalog => ({ models: [], error: 'The other models can’t be listed right now.' }))
      .then((c) => {
        if (catalogPromise === mine) {
          if (c.error) {
            catalogPromise = null;
          } else {
            lastCatalog = c;
          }
        }
        return c;
      });
    catalogPromise = mine;
  }
  return catalogPromise;
}

const titleCache = new Map<string, Promise<{ title?: string; panels: Map<string, string> }>>();

/** Clears the per-tab caches (for tests, and after an admin changes settings). */
export function resetAssistantCaches() {
  configPromise = null;
  catalogPromise = null;
  lastCatalog = null;
  datasourcesCache = null;
  appsPromise = null;
  titleCache.clear();
}

function dashboardInfo(uid: string) {
  if (!titleCache.has(uid)) {
    titleCache.set(
      uid,
      getBackendSrv()
        .get(`/api/dashboards/uid/${encodeURIComponent(uid)}`, undefined, undefined, { showErrorAlert: false })
        .then(
          (r: {
            dashboard?: { title?: string; panels?: Array<{ id?: number; title?: string; panels?: unknown[] }> };
          }) => {
            const panels = new Map<string, string>();
            const walk = (list?: Array<{ id?: number; title?: string; panels?: unknown[] }>) =>
              list?.forEach((p) => {
                if (p.id !== undefined && p.title) {
                  panels.set(String(p.id), p.title);
                }
                walk(p.panels as typeof list);
              });
            walk(r.dashboard?.panels);
            return { title: r.dashboard?.title, panels };
          }
        )
        .catch(() => ({ panels: new Map<string, string>() }))
    );
  }
  return titleCache.get(uid)!;
}

/** Adds dashboard/panel titles to a context derived from the URL. */
export async function enrichContext(ctx: PageContext | null): Promise<PageContext | null> {
  if (!ctx || (ctx.kind !== 'dashboard' && ctx.kind !== 'panel') || ctx.dashboardTitle) {
    return ctx;
  }
  const info = await dashboardInfo(ctx.dashboardUid);
  if (ctx.kind === 'panel') {
    return { ...ctx, dashboardTitle: info.title, panelTitle: ctx.panelTitle ?? info.panels.get(String(ctx.panelId)) };
  }
  return { ...ctx, dashboardTitle: info.title };
}

/** The user's Grafana timezone, or the browser's ("browser"/unset). */
function userTimezone(tz?: string): string {
  return tz && tz !== 'browser' && tz !== 'default' ? tz : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

interface Prefs {
  model?: string;
  effort?: string;
  /** Context size chosen per model. */
  contextSizes?: Record<string, number>;
}

function parsePrefs(saved: string | null | undefined): Prefs {
  try {
    const prefs = JSON.parse(saved || '{}');
    return prefs && typeof prefs === 'object' ? prefs : {};
  } catch {
    // Broken preferences: start with the defaults.
    return {};
  }
}

const mergePrefs = (old: Prefs, changes: Prefs): Prefs => ({
  ...old,
  ...changes,
  contextSizes: { ...old.contextSizes, ...changes.contextSizes },
});

/** The rules in `now` that weren't in `before`. */
const addedSince = (before: Rule[], now: Rule[]) => now.filter((r) => !before.some((b) => b.id === r.id));

/** The context size to use: the user's choice or the model's default, within its window. */
export function effectiveContextSize(model: ModelOption | undefined, chosen: number | undefined): number {
  const length = model?.contextLength ?? 65536;
  return Math.min(chosen ?? model?.defaultContext ?? Math.min(length, 128000), length);
}

/**
 * The assistant never saves anything itself: Grafana tools that write (save
 * dashboards, alert rules, contact points, silences, folders, annotations,
 * data sources, snapshots) are not offered. Changes are made in Grafana's own
 * editors and forms, unsaved, and the user saves them.
 */
const WRITE_TOOLS_ALLOWED = new Set(['query_sql', 'generate_deeplink']);
export function isReadOnlyTool(t: { name: string; annotations?: { readOnlyHint?: boolean } }): boolean {
  if (WRITE_TOOLS_ALLOWED.has(t.name)) {
    return true;
  }
  const hint = t.annotations?.readOnlyHint;
  if (hint !== undefined) {
    return hint;
  }
  return /^(get|list|search|query|find|describe|check|analyze|validate|fetch|read)_|_read$/.test(t.name);
}

/**
 * Grafana's `get_panel_image` needs the image renderer, and its result is an
 * image: offer it only when Grafana can render and the model can see.
 */
export function canRenderPanels(vision: boolean): boolean {
  return vision && Boolean(config.rendererAvailable);
}

const RULES_KEY = 'rules';
const PREFS_KEY = 'preferences';

interface ContextInfoInput {
  config: AssistantConfig | null;
  model?: string;
  contextSize?: number;
  mode: string;
  skill?: string;
  context: PageContext | null;
  attached: ChatContextItem[];
  current: Conversation;
  input: string;
  user: typeof config.bootData.user;
  extensions: ReturnType<typeof useAssistantExtensions>;
  canEdit: boolean;
  pageItems: ChatContextItem[];
  userRules: Rule[];
  toolDefs: unknown[];
}

/** Estimates what the next request's context holds (for the context meter). */
function computeContextInfo(x: ContextInfoInput): ContextInfo | null {
  if (!x.config) {
    return null;
  }
  const modelInfo = x.config.models.find((m) => m.id === x.model);
  const size = effectiveContextSize(modelInfo, x.contextSize);
  const contextLength = modelInfo?.contextLength ?? size;
  const instructions = systemPrompt({
    userName: x.user.name || x.user.login,
    userRole: x.user.orgRole,
    now: new Date(),
    timezone: userTimezone(x.user.timezone),
    mode: x.mode,
    contributedModes: x.extensions.modes,
    skill: findSkill(x.extensions.skills, x.skill),
    availableSkills: x.extensions.skills,
    canEditOpenDashboard: x.canEdit,
    canSee: Boolean(modelInfo?.vision),
  });
  const pageContext = [
    ...(x.context ? [contextForPrompt(x.context)] : []),
    ...x.attached.map(formatItem),
    ...x.pageItems.map(formatItem),
  ];
  const parts = breakdown({
    instructions,
    orgRules: rulesForPrompt(x.config.orgRules),
    userRules: rulesForPrompt(x.userRules),
    pageContext,
    tools: x.toolDefs,
    messages: modelHistory(x.current.messages, x.current.compaction),
    draft: x.input,
  });
  const last = [...x.current.exchanges].reverse().find((e) => e.usage?.contextTokens);
  return {
    parts,
    total: parts.reduce((n, p) => n + p.tokens, 0),
    size,
    contextLength,
    options: contextOptions(contextLength, size),
    reserve: outputReserve(size),
    minSize: minimumContextSize(parts),
    lastActual: last?.usage?.contextTokens,
    lastTrimmed: last?.usage ? (last.usage.dropped ?? 0) + (last.usage.shortened ?? 0) > 0 : false,
    compacted: x.current.compaction
      ? { upTo: x.current.compaction.upTo, tokensBefore: x.current.compaction.tokensBefore }
      : undefined,
    canCompact:
      compactionCut(x.current.messages, x.current.compaction?.upTo ?? 0, 0) > (x.current.compaction?.upTo ?? 0),
  };
}

/** Everything a chat view needs: shared state, config, rules, and send/stop actions. */
export function useAssistant(opts: { trackPage: boolean }) {
  const user = config.bootData.user;
  const store: ChatStore = getChatStore(user.login);
  const state = useChatState(store);
  const { client, enabled: mcpEnabled, error: mcpError, reconnect } = useMcpClient();
  const restricted = useRestrictedGrafanaApis() as { dashboardMutationAPI?: DashboardMutationAPI };
  const userStorage = usePluginUserStorage();
  const pageItems = usePageContext({ allowQuestions: false, allowComponents: true });
  const questions = useQuestions();
  const components = usePageComponents();
  const extensions = useAssistantExtensions();
  const [savedConfig, setSavedConfig] = useState<AssistantConfig | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(() => lastCatalog);
  /** The configuration, with every model known so far. */
  const assistantConfig = useMemo<AssistantConfig | null>(() => {
    if (!savedConfig) {
      return null;
    }
    const recommended = savedConfig.models.map((m) => ({ ...m, recommended: true }));
    const ids = new Set(recommended.map((m) => m.id));
    return { ...savedConfig, models: [...recommended, ...(catalog?.models ?? []).filter((m) => !ids.has(m.id))] };
  }, [savedConfig, catalog]);
  const loadModels = useCallback(
    // A list that can't be read right now says nothing about the models known before.
    () => void loadCatalog().then((c) => setCatalog((old) => (c.error && old ? { ...old, error: c.error } : c))),
    []
  );
  /** A model's abilities. The list may not have been read yet when a message is sent. */
  const findModel = useCallback(
    async (id: string | undefined) => {
      const known = assistantConfig?.models.find((m) => m.id === id);
      return known || !assistantConfig || !id ? known : (await loadCatalog()).models.find((m) => m.id === id);
    },
    [assistantConfig]
  );
  const [health, setHealth] = useState<Health>({ state: 'loading' });
  const [userRules, setUserRules] = useState<Rule[]>([]);
  const [prefsReady, setPrefsReady] = useState(false);
  const prefsRef = useRef<Prefs>({ contextSizes: {} });
  /** What was read from the storage: nothing after a failed read, which Grafana doesn't report. */
  const readRules = useRef<Rule[]>([]);
  /** What the user chose since. */
  const chosenPrefs = useRef<Prefs>({});

  const [reloads, setReloads] = useState(0);
  /** Reads the configuration again (after an error, or when an admin changed it). */
  const reload = useCallback(() => {
    resetAssistantCaches();
    setCatalog(null);
    setReloads((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadConfig()
      .then((c) => {
        if (cancelled) {
          return;
        }
        setSavedConfig(c);
        setHealth(
          c.configured
            ? { state: 'ok' }
            : {
                state: 'error',
                setup: true,
                message: 'No model provider key is configured. An admin can set it on the plugin’s configuration page.',
              }
        );
      })
      .catch(
        (e) =>
          !cancelled && setHealth({ state: 'error', message: e?.message ?? 'Could not reach the assistant backend.' })
      );
    return () => {
      cancelled = true;
    };
  }, [reloads]);

  // The saved choice may be a model that isn't a recommended one, or that is gone.
  const { model: chosenModel, effort: chosenEffort } = state;
  useEffect(() => {
    if (!assistantConfig) {
      return;
    }
    const known = assistantConfig.models.some((m) => m.id === chosenModel);
    if (!known && chosenModel && !catalog) {
      loadModels();
    } else if (!known && !(chosenModel && catalog?.error)) {
      store.setModel(assistantConfig.defaultModel);
      store.setContextSize(prefsRef.current.contextSizes?.[assistantConfig.defaultModel]);
    }
    if (!chosenEffort || !assistantConfig.efforts.includes(chosenEffort)) {
      store.setEffort(assistantConfig.defaultEffort);
    }
  }, [assistantConfig, catalog, loadModels, chosenModel, chosenEffort, store]);

  // Per-user rules and model/effort preferences (Grafana user storage).
  useEffect(() => {
    let cancelled = false;
    // A question can be waiting for these; storage that doesn't answer must not block the chat.
    const timer = setTimeout(() => setPrefsReady(true), PREFS_WAIT_MS);
    Promise.allSettled([userStorage.getItem(RULES_KEY), userStorage.getItem(PREFS_KEY)]).then(([rules, saved]) => {
      clearTimeout(timer);
      if (cancelled) {
        return;
      }
      readRules.current = parseRules((rules.status === 'fulfilled' && rules.value) || '');
      setUserRules(readRules.current);
      // What the user chose while this was being read stays.
      const prefs = mergePrefs(parsePrefs(saved.status === 'fulfilled' ? saved.value : null), chosenPrefs.current);
      prefsRef.current = prefs;
      if (prefs.model) {
        store.setModel(prefs.model);
      }
      if (prefs.effort) {
        store.setEffort(prefs.effort);
      }
      const model = store.getState().model;
      store.setContextSize(model ? prefs.contextSizes?.[model] : undefined);
      setPrefsReady(true);
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [userStorage, store]);

  const saveUserRules = useCallback(
    async (rules: Rule[]) => {
      // Rules the user has never seen, because reading them failed before, must not be lost.
      const unseen = addedSince(readRules.current, parseRules((await userStorage.getItem(RULES_KEY)) ?? ''));
      const all = [...unseen.filter((r) => !rules.some((x) => x.id === r.id)), ...rules];
      const value = JSON.stringify(all);
      await userStorage.setItem(RULES_KEY, value);
      if ((await userStorage.getItem(RULES_KEY)) !== value) {
        throw new Error("Grafana didn't save your rules. Try again.");
      }
      readRules.current = all;
      setUserRules(all);
      return all;
    },
    [userStorage]
  );

  const savePrefs = useCallback(
    (patch: Partial<Prefs>) => {
      prefsRef.current = mergePrefs(prefsRef.current, patch);
      chosenPrefs.current = mergePrefs(chosenPrefs.current, patch);
      // Merged with what is saved: reading it may have failed before.
      void userStorage
        .getItem(PREFS_KEY)
        .then((saved) =>
          userStorage.setItem(PREFS_KEY, JSON.stringify(mergePrefs(parsePrefs(saved), chosenPrefs.current)))
        )
        .catch(() => {});
    },
    [userStorage]
  );
  const setModel = useCallback(
    (model: string) => {
      store.setModel(model);
      store.setContextSize(prefsRef.current.contextSizes?.[model]);
      savePrefs({ model });
    },
    [store, savePrefs]
  );
  const setEffort = useCallback(
    (effort: string) => {
      store.setEffort(effort);
      savePrefs({ effort });
    },
    [store, savePrefs]
  );
  const setContextSize = useCallback(
    (size: number) => {
      store.setContextSize(size);
      const model = store.getState().model;
      if (model) {
        savePrefs({ contextSizes: { [model]: size } });
      }
    },
    [store, savePrefs]
  );

  // Follow the page the user is on (side chat only).
  useEffect(() => {
    if (!opts.trackPage) {
      return;
    }
    let seq = 0;
    const update = (pathname: string, search: string) => {
      if (pathname.startsWith(PLUGIN_BASE_URL)) {
        return;
      }
      const mine = ++seq;
      enrichContext(contextFromLocation(pathname, search)).then((ctx) => {
        if (mine === seq) {
          store.setPageContext(ctx);
        }
      });
    };
    const loc = locationService.getLocation();
    update(loc.pathname, loc.search);
    const sub = locationService.getLocationObservable().subscribe((l) => update(l.pathname, l.search));
    return () => sub.unsubscribe();
  }, [opts.trackPage, store]);

  const mutationApi = restricted.dashboardMutationAPI;

  /** The tools offered to the model (browser tools + Grafana MCP tools). */
  const buildTools = useCallback(
    async (model: string | undefined) => {
      const [modelInfo, dsList] = await Promise.all([findModel(model), datasources()]);
      const typeOf = (uid: string) => dsList?.find((d) => d.uid === uid)?.type;
      const clientTools: ClientTool[] = buildClientTools({
        datasourceTypeOf: typeOf,
        mutationApi,
        functions: extensions.functions,
        skills: extensions.skills,
        userStorage,
        capture: modelInfo?.vision ? capturePage : undefined,
        extraTools: [chartTool(typeOf)],
      });
      // Without Grafana's tools the assistant still has its own.
      const rawMcpTools = client ? await client.listTools().catch(() => []) : [];
      const allMcpTools = mcp.convertToolsToOpenAI(
        (rawMcpTools as Parameters<typeof mcp.convertToolsToOpenAI>[0]).filter(
          (t) => isReadOnlyTool(t) && (t.name !== 'get_panel_image' || canRenderPanels(Boolean(modelInfo?.vision)))
        )
      );
      const mcpTools = dsList
        ? filterToolsByAvailability(allMcpTools, new Set(dsList.map((d) => d.type)), await installedApps())
        : allMcpTools;
      const clientNames = new Set(clientTools.map((t) => t.definition.function.name));
      const tools = [
        ...clientTools.map((t) => t.definition),
        ...mcpTools.filter((t) => !clientNames.has(t.function.name)),
      ];
      return { clientTools, clientNames, tools, modelInfo };
    },
    [findModel, mutationApi, extensions, userStorage, client]
  );

  // Development builds only: lets scripts call the browser tools directly
  // (dev/compat-test.mjs runs every tool against each Grafana version).
  useEffect(() => {
    if (process.env.NODE_ENV !== 'development') {
      return;
    }
    let cancelled = false;
    buildTools(state.model)
      .then(({ clientTools }) => {
        if (cancelled) {
          return;
        }
        (window as unknown as Record<string, unknown>).__assistantTools = {
          names: clientTools.map((t) => t.definition.function.name),
          run: (name: string, args: Record<string, unknown> = {}) => {
            const t = clientTools.find((x) => x.definition.function.name === name);
            return t
              ? t.run(args, new AbortController().signal)
              : Promise.resolve({ text: `no tool ${name}`, isError: true });
          },
        };
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [buildTools, state.model]);

  // Tool definitions for the context meter (refreshed when the model changes).
  const [toolDefs, setToolDefs] = useState<unknown[]>([]);
  useEffect(() => {
    let cancelled = false;
    buildTools(state.model)
      .then((t) => !cancelled && setToolDefs(t.tools))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [buildTools, state.model]);

  const env: SendEnv = useMemo(
    () => ({
      snapshot: async () => {
        const text = JSON.stringify(await currentView(mutationApi));
        return text.length > 30000 ? `${text.slice(0, 30000)}…[truncated]` : text;
      },
      compact: async (conversation, { force, next }, signal) => {
        const model = store.getState().model;
        const modelInfo = await findModel(model);
        const size = effectiveContextSize(modelInfo, store.getState().contextSize);
        const budget = size - outputReserve(size);
        const fixed =
          estimateTokens(toolDefs) +
          estimateTokens(rulesForPrompt(assistantConfig?.orgRules ?? [])) +
          estimateTokens(rulesForPrompt(userRules)) +
          1500;
        const history = modelHistory(conversation.messages, conversation.compaction);
        const total = fixed + messagesTokens(history) + (next ? messagesTokens([next]) : 0);
        if (!force && total <= COMPACT_AT * budget) {
          return null;
        }
        const from = conversation.compaction?.upTo ?? 0;
        const cut = compactionCut(conversation.messages, from, Math.max(2000, KEEP_RECENT * budget - fixed));
        if (cut <= from) {
          return null;
        }
        const input = [
          conversation.compaction ? `Earlier summary:\n${conversation.compaction.summary}` : '',
          transcript(conversation.messages.slice(from, cut)),
        ]
          .filter(Boolean)
          .join('\n\n---\n\n');
        const turn = await streamCompletion(
          {
            model,
            effort: 'none',
            messages: [
              { role: 'system', content: SUMMARIZER_PROMPT },
              { role: 'user', content: input },
            ],
          },
          () => {},
          signal
        );
        const summary = turn.content.trim();
        if (!summary) {
          return null;
        }
        return {
          summary,
          upTo: cut,
          at: Date.now(),
          tokensBefore: messagesTokens(conversation.messages.slice(0, cut)),
        };
      },
      makeDeps: async ({ model, effort, contextSize, mode, skill, onNotice }): Promise<AgentDeps> => {
        const { clientTools, clientNames, tools, modelInfo } = await buildTools(model);
        const offered = new Set(tools.map((t) => t.function.name));
        const size = effectiveContextSize(modelInfo, contextSize);
        const orgRulesText = rulesForPrompt(assistantConfig?.orgRules ?? []);
        const skillInfo = findSkill(extensions.skills, skill);
        const prompt = systemPrompt({
          userName: user.name || user.login,
          userRole: user.orgRole,
          now: new Date(),
          timezone: userTimezone(user.timezone),
          mode,
          userRules,
          contributedModes: extensions.modes,
          skill: skillInfo,
          availableSkills: extensions.skills,
          context: pageItems.map(formatItem),
          // The mutation API exists on every page; a dashboard is open only on a dashboard page.
          canEditOpenDashboard: Boolean(mutationApi && clientNames.has('edit_dashboard') && onDashboardPath()),
          canSee: clientNames.has('look_at_dashboard'),
        });
        // Fixed part of every request; the conversation gets what's left.
        // Estimated for each request, because every answer corrects the estimates.
        const fixedTokens = () => estimateTokens(prompt) + estimateTokens(tools) + estimateTokens(orgRulesText);
        return {
          complete: async (messages, onUpdate, signal, opts) => {
            const fixed = fixedTokens();
            const fit = fitMessages(messages, Math.max(1000, size - fixed - outputReserve(size)));
            const estimated = fixed + messagesTokens(fit.messages);
            const turn = await streamCompletion(
              {
                model,
                effort,
                messages: [{ role: 'system', content: prompt }, ...fit.messages],
                tools: opts?.noTools ? undefined : tools,
              },
              onUpdate,
              signal,
              (r) => onNotice(r && `${r.message.split('. ')[0]}. Trying again in ${Math.ceil(r.delayMs / 1000)} s…`)
            );
            if (!turn.usage) {
              return turn;
            }
            calibrate(estimated, turn.usage.promptTokens);
            return {
              ...turn,
              usage: {
                ...turn.usage,
                contextSize: size,
                dropped: fit.dropped || undefined,
                shortened: fit.shortened || undefined,
              },
            };
          },
          // Grafana's own tools only read; the browser tools act on the page, one after another.
          canRunTogether: (name) => offered.has(name) && (!clientNames.has(name) || name === CHART_TOOL),
          callTool: async (name, args, signal) => {
            if (!offered.has(name)) {
              return {
                text: `There is no tool "${name}" here. Use the tools you were given; anything that saves is done by the user in Grafana.`,
                isError: true,
              };
            }
            const local = clientTools.find((t) => t.definition.function.name === name);
            if (local) {
              return local.run(args, signal);
            }
            if (!client) {
              return { text: 'Grafana tools are unavailable', isError: true };
            }
            const result = (await client.callTool(name, args, signal)) as {
              content?: McpContent[];
              isError?: boolean;
            };
            return mcpResult(result.content ?? [], Boolean(result.isError));
          },
          afterTool: (name, result) => {
            if (result.isError) {
              return;
            }
            const target = dashboardToOpen(name, result.text, locationService.getLocation().pathname);
            if (target) {
              goTo(target);
            }
          },
        };
      },
    }),
    [
      client,
      mutationApi,
      extensions,
      user,
      userRules,
      pageItems,
      assistantConfig,
      findModel,
      buildTools,
      store,
      toolDefs,
    ]
  );

  const send = useCallback(
    (text: string, opts: { retry?: boolean; typed?: boolean } = {}) => {
      void store.send(text, env, opts);
    },
    [store, env]
  );

  const open = useCallback((req: OpenRequest) => store.open(req, env), [store, env]);
  const compactNow = useCallback(() => store.compactNow(env), [store, env]);

  const { model, contextSize, mode, skill, context, attached, current, input } = state;
  const contextInfo = useMemo(
    () =>
      computeContextInfo({
        config: assistantConfig,
        model,
        contextSize,
        mode,
        skill,
        context,
        attached,
        current,
        input,
        user,
        extensions,
        canEdit: Boolean(mutationApi) && onDashboardPath(),
        pageItems,
        userRules,
        toolDefs,
      }),
    [
      assistantConfig,
      model,
      contextSize,
      mode,
      skill,
      context,
      attached,
      current,
      input,
      user,
      extensions,
      mutationApi,
      pageItems,
      userRules,
      toolDefs,
    ]
  );

  const ready = health.state === 'ok' && prefsReady;
  return {
    store,
    state,
    health,
    ready,
    mcpEnabled,
    mcpError,
    reconnect,
    reload,
    send,
    open,
    userName: user.name || user.login,
    config: assistantConfig,
    userRules,
    saveUserRules,
    setModel,
    loadModels,
    modelsLoading: !catalog,
    modelsError: catalog?.error,
    setEffort,
    setContextSize,
    contextInfo,
    compactNow,
    extensions,
    questions,
    components,
    pageItems,
    canEditDashboard: Boolean(mutationApi),
  };
}
