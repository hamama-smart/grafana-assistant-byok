// Tools that run in the browser, next to Grafana's MCP tools: navigation,
// live dashboard editing (Grafana's Dashboard Mutation API), dashboard
// previews, and functions other plugins expose to the Assistant.

import { config, getAppEvents, locationService } from '@grafana/runtime';
import { PLUGIN_BASE_URL, SIDEBAR_TITLE, PLUGIN_ID, grafanaPath } from '../constants';
import { z } from 'zod';
import { MAX_TOOL_RESULT_CHARS, type ToolResult, truncate } from './agent';
import type { Capture, CaptureOptions } from './capture';
import type { SkillInfo } from './prompt';
import { checkDropsParts, editSpec, fillWholeDashboard, lostChanges, same } from './dashboardEdit';
import { DatasourceTypeOf, assignIds, classicToV2, flatPanels, v2ToClassic } from './dashboardJson';
import { dashboardOutline, readPanels, readPart } from './dashboardRead';

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ClientTool {
  definition: ToolDefinition;
  run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>;
}

/** Grafana's Dashboard Mutation API (restricted API, granted to grafana-assistant-app). */
export interface DashboardMutationAPI {
  execute(mutation: { type: string; payload: unknown }): Promise<unknown>;
  getPayloadSchema(commandId: string): unknown;
  getAvailableCommands(): string[];
}

/** Functions other plugins expose on grafana-assistant-app/callback/v0-alpha. */
export interface FunctionNamespace {
  namespace: string;
  functions: Record<string, (...args: unknown[]) => unknown>;
}

/** Minimal user storage (usePluginUserStorage). */
export interface KeyValueStorage {
  setItem(key: string, value: string): Promise<void>;
}

export interface ClientToolEnv {
  mutationApi?: DashboardMutationAPI;
  functions?: FunctionNamespace[];
  /** Skills plugins provide (load_skill). */
  skills?: SkillInfo[];
  userStorage?: KeyValueStorage;
  /** Tools passed in by callers (e.g. inline assistant `tools`, created with createTool). */
  extraTools?: ClientTool[];
  /** Data source type by UID (to convert dashboard JSON). */
  datasourceTypeOf?: DatasourceTypeOf;
  /** Takes a screenshot; only set when the selected model accepts images. */
  capture?: (opts: CaptureOptions, signal: AbortSignal) => Promise<Capture>;
}

export const LOOK_TOOL = 'look_at_dashboard';
/** Below this, axis labels and legends are hard to read. */
const READABLE_SCALE = 0.6;

function lookTool(capture: NonNullable<ClientToolEnv['capture']>): ClientTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: LOOK_TOOL,
        description:
          'Take a screenshot of what the user sees and look at it: the open dashboard (all panels), one panel (by title or id), or the current page if it is not a dashboard. Use it to check how panels you created or changed actually look (empty panels, "No data", wrong units, unreadable legends, overlapping panels), to answer questions about what is on screen, and to spot visual anomalies in charts. It shows the page in the user\'s browser with the current time range, so open the dashboard first if needed. Prefer one panel when you only need one.',
        parameters: {
          type: 'object',
          properties: {
            panel: { type: 'string', description: 'Panel title or id; omit for the whole dashboard or page.' },
            part: {
              type: 'number',
              description:
                'Tall dashboards come in parts, from the top: which one (default 1). The result says how many.',
            },
          },
        },
      },
    },
    run: async (args, signal) => {
      try {
        const shot = await capture(
          {
            // A model may send the id as a number.
            panel:
              args.panel !== undefined && args.panel !== null && args.panel !== '' ? String(args.panel) : undefined,
            part: Number(args.part) || undefined,
          },
          signal
        );
        const notes = [
          shot.parts && shot.parts > 1
            ? `This is part ${shot.part} of ${shot.parts}, from the top; call again with "part" for the others.`
            : '',
          shot.scale < READABLE_SCALE
            ? `It is shrunk to ${Math.round(shot.scale * 100)}%, so small text may not be readable: look at single panels with "panel" before judging details.`
            : '',
        ].filter(Boolean);
        return {
          text: [
            `Screenshot of ${shot.description}, ${shot.width}×${shot.height} px. The image follows.`,
            ...notes,
          ].join(' '),
          historyText: `A screenshot of ${shot.description} was shown at the time (images aren't kept in the conversation history).`,
          image: shot.dataUrl,
          isError: false,
        };
      } catch (e) {
        if (signal.aborted) {
          throw e;
        }
        return fail(`Could not take a screenshot: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  };
}

/**
 * Navigates for the user. From the assistant's full page, the page itself goes
 * away, so the side chat opens on the new page to keep the conversation visible.
 */
export function goTo(path: string) {
  const fromChatPage = locationService.getLocation().pathname.startsWith(PLUGIN_BASE_URL);
  locationService.push(path);
  if (fromChatPage) {
    getAppEvents().publish({
      type: 'open-extension-sidebar',
      payload: { pluginId: PLUGIN_ID, componentTitle: SIDEBAR_TITLE, props: {} },
    });
  }
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      // An abort that already happened sends no event.
      return reject(new DOMException('Aborted', 'AbortError'));
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });

/**
 * Navigates and waits until Grafana is really on the new page. Leaving a page
 * with unsaved changes makes Grafana ask the user first; this waits up to a
 * minute for their answer and returns false if the page didn't change, so a
 * tool never edits the wrong thing. With `redirects`, any other page counts:
 * Grafana sends some paths on to another one.
 */
export async function navigate(
  path: string,
  signal: AbortSignal,
  { timeoutMs = 60000, redirects = false } = {}
): Promise<boolean> {
  const target = path.split(/[?#]/)[0].replace(/(.)\/+$/, '$1');
  const start = locationService.getLocation().pathname;
  const there = () => {
    const p = locationService.getLocation().pathname;
    return p === target || (target !== '/' && p.startsWith(`${target}/`)) || (redirects && p !== start);
  };
  goTo(path);
  const end = Date.now() + timeoutMs;
  while (!there() && Date.now() < end) {
    await pause(200, signal);
  }
  return there();
}

/**
 * Opens an edit form. Going from one contact point (or silence) straight to
 * another, Grafana keeps showing the first one's values, so this goes through
 * their list.
 */
async function navigateToForm(path: string, listPath: string, signal: AbortSignal): Promise<boolean> {
  const editing = (p: string) => p.match(/^(.*\/)[^/]+\/edit$/)?.[1];
  const here = locationService.getLocation().pathname;
  const target = path.split('?')[0];
  if (here !== target && editing(here) && editing(here) === editing(target)) {
    if (!(await navigate(listPath, signal, { redirects: true }))) {
      return false;
    }
    // The path changes before the page does; the form must really go.
    const end = Date.now() + 5000;
    while (findForm((v) => isContactPointForm(v) || isSilenceForm(v)) && Date.now() < end) {
      await pause(100, signal);
    }
  }
  return navigate(path, signal);
}

export const BLOCKED =
  "Grafana didn't leave the current page: it is probably asking the user about unsaved changes there. Tell the user to save or discard them, then try again.";

const ok = (text: string): ToolResult => ({ text, isError: false });
const fail = (text: string): ToolResult => ({ text, isError: true });

function stringify(v: unknown): string {
  if (typeof v === 'string') {
    return v;
  }
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
}

/** Only in-app Grafana paths: "/d/abc", "/explore?...". */
export function safeGrafanaPath(path: unknown): string | null {
  if (typeof path !== 'string') {
    return null;
  }
  const p = path.trim();
  if (!p.startsWith('/') || p.startsWith('//')) {
    return null;
  }
  return p;
}

/** JSON Schema for a Grafana mutation command payload (zod schema from core). */
export function payloadJsonSchema(schema: unknown): unknown {
  if (!schema) {
    return null;
  }
  try {
    return z.toJSONSchema(schema as z.ZodType, { unrepresentable: 'any' });
  } catch {
    return { type: 'object', description: 'Payload schema unavailable; see the command name.' };
  }
}

function navigationTools(): ClientTool[] {
  return [
    {
      definition: {
        type: 'function',
        function: {
          name: 'navigate_to',
          description:
            'Open a page in Grafana for the user (the assistant stays open). Use a Grafana path such as "/d/<uid>", "/explore?...", "/alerting/list", "/dashboards". Use it after creating something so the user sees it.',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      },
      run: async (args, signal) => {
        const path = safeGrafanaPath(args.path);
        if (!path) {
          return fail('path must be a Grafana path starting with "/"');
        }
        if (!(await navigate(path, signal, { redirects: true }))) {
          return fail(BLOCKED);
        }
        const now = locationService.getLocation().pathname;
        return ok(`Opened ${path}${path.split(/[?#]/)[0] === now ? '' : ` (the page is ${now})`}`);
      },
    },
  ];
}

/** Planning commands put the dashboard into a read-only "plan preview"; the assistant edits directly instead. */
const HIDDEN_COMMANDS = new Set(['RENDER_PLAN', 'END_PLANNING', 'GET_PLAN']);

/** The commands of the dashboard open right now (none when no dashboard is open). */
export function liveCommands(api: DashboardMutationAPI): string[] {
  try {
    return api.getAvailableCommands().filter((c) => !HIDDEN_COMMANDS.has(c));
  } catch {
    return [];
  }
}

/** Waits until a dashboard is open and editable (its commands are registered), up to `ms`. */
export async function waitForDashboard(api: DashboardMutationAPI, signal: AbortSignal, ms = 10000): Promise<string[]> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const cmds = liveCommands(api);
    if (cmds.includes('ADD_PANEL')) {
      return cmds;
    }
    await pause(200, signal);
  }
  return liveCommands(api);
}

function functionTools(namespaces: FunctionNamespace[]): ClientTool[] {
  const list = namespaces.flatMap((n) => Object.keys(n.functions ?? {}).map((f) => `${n.namespace}.${f}`));
  if (list.length === 0) {
    return [];
  }
  return [
    {
      definition: {
        type: 'function',
        function: {
          name: 'call_plugin_function',
          description: 'Call a function another Grafana plugin exposes to the assistant. Available: ' + list.join(', '),
          parameters: {
            type: 'object',
            properties: {
              namespace: { type: 'string' },
              function: { type: 'string' },
              args: { type: 'array', items: {}, description: 'Positional arguments' },
            },
            required: ['namespace', 'function'],
          },
        },
      },
      run: async (args) => {
        const ns = namespaces.find((n) => n.namespace === args.namespace);
        const fn = ns?.functions?.[String(args.function)];
        if (!fn) {
          return fail(`No function ${String(args.namespace)}.${String(args.function)}`);
        }
        try {
          const result = await fn(...(Array.isArray(args.args) ? args.args : []));
          return ok(stringify(result ?? 'done'));
        } catch (e) {
          return fail(e instanceof Error ? e.message : String(e));
        }
      },
    },
  ];
}

function previewTool(storage: KeyValueStorage): ClientTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'preview_dashboard',
        description:
          'Show the user a draft dashboard without saving it (Grafana opens it as an assistant preview; the user can save it from there). Pass the full dashboard JSON model.',
        parameters: {
          type: 'object',
          properties: { dashboard: { type: 'object', description: 'Dashboard JSON (title, panels, ...)' } },
          required: ['dashboard'],
        },
      },
    },
    run: async (args) => {
      if (!args.dashboard || typeof args.dashboard !== 'object') {
        return fail('dashboard (JSON object) is required');
      }
      const key = `preview-${Date.now()}`;
      await storage.setItem(key, JSON.stringify(args.dashboard));
      // Core reads it back with loadAssistantPreviewDashboard(base64(key)).
      goTo(`/dashboard/assistant-preview/${encodeURIComponent(btoa(key))}`);
      return ok('Opened the dashboard preview for the user.');
    },
  };
}

export function buildClientTools(env: ClientToolEnv): ClientTool[] {
  return [
    ...navigationTools(),
    ...grafanaThingTools(env),
    ...(env.functions ? functionTools(env.functions) : []),
    ...(env.skills?.length ? [skillTool(env.skills)] : []),
    // Previews only when live editing isn't available (the preview page has no Save button).
    ...(env.userStorage && !env.mutationApi ? [previewTool(env.userStorage)] : []),
    ...(env.capture ? [lookTool(env.capture)] : []),
    ...(env.extraTools ?? []),
  ];
}

/**
 * After a tool created or saved a dashboard, the dashboard to open for the
 * user (Grafana's update_dashboard returns its uid/url), unless it's already open.
 */
export function dashboardToOpen(toolName: string, resultText: string, currentPath: string): string | null {
  if (toolName !== 'update_dashboard') {
    return null;
  }
  let parsed: { uid?: unknown; url?: unknown } | null = null;
  try {
    parsed = JSON.parse(resultText);
  } catch {
    const m = resultText.match(/"uid"\s*:\s*"([^"]+)"/);
    parsed = m ? { uid: m[1] } : null;
  }
  const url = typeof parsed?.url === 'string' ? safeGrafanaPath(parsed.url) : null;
  const uid = typeof parsed?.uid === 'string' ? parsed.uid : null;
  const target = url ?? (uid ? `/d/${encodeURIComponent(uid)}` : null);
  if (!target) {
    return null;
  }
  const targetUid = uid ?? target.match(/^\/d\/([^/?]+)/)?.[1];
  if (targetUid && dashboardUid(currentPath) === decode(targetUid)) {
    return null;
  }
  return target;
}

/** The new-alert-rule form URL with the rule filled in (Grafana's `defaults` parameter; nothing is saved). */
export function alertDraftUrl(args: Record<string, unknown>): string {
  const values = { type: 'grafana-alerting', ...ruleFormChanges(args) };
  return `/alerting/new/alerting?defaults=${encodeURIComponent(JSON.stringify(values))}`;
}

async function run(
  api: DashboardMutationAPI,
  type: string,
  payload: unknown = {}
): Promise<{ success?: boolean; data?: any; error?: string }> {
  const r = (await api.execute({ type, payload })) as { success?: boolean; data?: any; error?: string } | undefined;
  return r ?? {};
}

export interface PatchOp {
  op: 'add' | 'replace' | 'remove';
  path: string;
  value?: unknown;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** "/panels/id=4/title" as its steps; "id=N", "name=x" and "refId=A" pick a list item. */
export function pathSteps(path: unknown): string[] {
  const text = String(path ?? '');
  const steps = text
    .split('/')
    .slice(1)
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (!text.startsWith('/') || steps.length === 0 || steps.some((s) => FORBIDDEN_KEYS.has(s))) {
    throw new Error(`Invalid path "${text}"`);
  }
  return steps;
}

/** Where a step of a path leads in `container`: a list index or a key. "-" is the place after a list's end. */
export function resolveStep(container: any, step: string, path: string): string | number {
  if (container === null || typeof container !== 'object') {
    throw new Error(`Path not found: "${path}"`);
  }
  if (!Array.isArray(container)) {
    if (step === '-' || /^(id|name|refId)=/.test(step)) {
      throw new Error(`"${step}" needs a list, but there is none at "${path}"`);
    }
    return step;
  }
  const by = step.match(/^(id|name|refId)=(.+)$/);
  if (by) {
    const index = container.findIndex((x) => x && String(x[by[1]]) === by[2]);
    if (index === -1) {
      throw new Error(`No item with ${by[1]} ${by[2]} at "${path}"`);
    }
    return index;
  }
  if (step === '-') {
    return container.length;
  }
  if (!/^\d+$/.test(step)) {
    throw new Error(`"${step}" is not an array index in "${path}"`);
  }
  return Number(step);
}

/** A replaced list item is still the one its path names, also when the new value leaves that out. */
function keepKey(value: unknown, old: any, steps: string[]): unknown {
  const [list, last] = steps.slice(-2);
  const key = last.match(/^(id|name|refId)=/)?.[1] ?? { panels: 'id', targets: 'refId', list: 'name' }[list];
  const missing = key && old?.[key] !== undefined && isPlainObject(value) && (value[key] ?? null) === null;
  return missing ? { ...value, [key]: old[key] } : value;
}

/** JSON Patch (add/replace/remove) with "id=N" path segments selecting array items by id. */
export function applyPatch<T>(doc: T, ops: PatchOp[]): T {
  const out = JSON.parse(JSON.stringify(doc));
  for (const op of ops) {
    const steps = pathSteps(op?.path);
    if (op.op !== 'add' && op.op !== 'replace' && op.op !== 'remove') {
      throw new Error(`Unsupported op "${(op as PatchOp).op}"`);
    }
    if (op.op !== 'remove' && op.value === undefined) {
      throw new Error(`"value" is missing for "${op.path}"`);
    }
    let parent: any = out;
    steps.slice(0, -1).forEach((step, i) => {
      const key = resolveStep(parent, step, op.path);
      if (parent[key] === undefined || parent[key] === null) {
        if (op.op === 'remove' || Array.isArray(parent)) {
          throw new Error(`Path not found: "${op.path}"`);
        }
        // Empty lists are left out of the JSON: what comes next says whether this is one.
        parent[key] = /^(-|0)$/.test(steps[i + 1]) ? [] : {};
      }
      parent = parent[key];
    });
    const last = resolveStep(parent, steps[steps.length - 1], op.path);
    if (Array.isArray(parent)) {
      const index = Number(last);
      if (index > parent.length || (index === parent.length && op.op !== 'add')) {
        throw new Error(`There is no item ${steps[steps.length - 1]} at "${op.path}" (the list has ${parent.length})`);
      }
      const value = op.op === 'replace' ? keepKey(op.value, parent[index], steps) : op.value;
      parent.splice(index, op.op === 'add' ? 0 : 1, ...(op.op === 'remove' ? [] : [value]));
    } else if (op.op === 'remove') {
      if (!(last in parent)) {
        throw new Error(`Path not found: "${op.path}"`);
      }
      delete parent[last];
    } else {
      parent[last] = op.value;
    }
  }
  return out;
}

/** react-hook-form methods of the alert rule form on the page (found through its React fiber). */
interface RuleFormMethods {
  getValues: (name?: string) => any;
  setValue: (name: string, value: unknown, opts?: Record<string, boolean>) => void;
  trigger?: (name?: string) => Promise<boolean>;
}

/** The react-hook-form methods of a form on the page whose values match `is`. */
function findForm(is: (values: Record<string, any>) => boolean): RuleFormMethods | null {
  for (const form of Array.from(document.querySelectorAll('form'))) {
    const key = Object.keys(form).find((k) => k.startsWith('__reactFiber$'));
    let fiber = key ? (form as any)[key] : null;
    for (let depth = 0; fiber && depth < 200; depth++, fiber = fiber.return) {
      for (const v of [fiber.memoizedProps?.value, fiber.memoizedProps]) {
        if (v && typeof v.setValue === 'function' && typeof v.getValues === 'function' && v.control) {
          const values = v.getValues();
          if (values && typeof values === 'object' && is(values)) {
            return v as RuleFormMethods;
          }
        }
      }
    }
  }
  return null;
}

/** Waits (up to 15 s) for a form to be on the page. */
async function waitForForm(
  is: (values: Record<string, any>) => boolean,
  signal: AbortSignal
): Promise<RuleFormMethods | null> {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const form = findForm(is);
    if (form) {
      return form;
    }
    if (pageCrashed()) {
      return null;
    }
    await pause(250, signal);
  }
  return null;
}

/** Sets form fields as if the user typed them (marked dirty, validated). */
async function fill(form: RuleFormMethods, changes: Record<string, unknown>) {
  for (const [field, value] of Object.entries(changes)) {
    form.setValue(field, value, { shouldDirty: true, shouldTouch: true, shouldValidate: true });
  }
  await form.trigger?.();
}

/** Whether a form value has everything that was filled in (forms add ids and defaults of their own). */
export function holds(value: any, filled: any): boolean {
  if (filled === null || typeof filled !== 'object') {
    return value === filled || (filled === undefined && value === null);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(filled)) {
    return false;
  }
  return (
    (!Array.isArray(filled) || value.length === filled.length) &&
    Object.keys(filled).every((k) => holds(value[k], filled[k]))
  );
}

/**
 * Fills the form, then checks a moment later that the values stuck: some forms
 * load their saved values just after they appear and would overwrite them.
 */
async function fillAndKeep(
  find: () => RuleFormMethods | null,
  form: RuleFormMethods,
  changes: Record<string, unknown>,
  signal: AbortSignal
): Promise<boolean> {
  let current: RuleFormMethods | null = form;
  for (let attempt = 0; attempt < 4 && current; attempt++) {
    await fill(current, changes);
    await pause(1000, signal);
    current = find() ?? current;
    const values = current.getValues();
    if (Object.entries(changes).every(([k, v]) => holds(values[k], v))) {
      // Validate again with the final values: errors from a check that ran while
      // the form was resetting (e.g. "Required." under filled silence matchers) go away.
      await current.trigger?.();
      return true;
    }
  }
  return false;
}

/** Grafana's error page ("An unexpected error happened") replaced the page. */
export function pageCrashed(): boolean {
  return Array.from(document.querySelectorAll('h1, h2, h3')).some((h) =>
    /an unexpected error happened/i.test(h.textContent ?? '')
  );
}

const PAGE_CRASHED =
  'Grafana\'s page failed with an error for these values (it shows "An unexpected error happened"). Check the arguments, e.g. each query\'s relativeTimeRange {from, to} in seconds, and try again.';

const FORM_FAILED =
  "The form is open, but its fields couldn't be filled in automatically. Tell the user exactly which fields to change.";

const EXPRESSION_TYPES = new Set(['math', 'reduce', 'resample', 'classic_conditions', 'threshold', 'sql']);

function seconds(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v;
  }
  if (typeof v === 'string') {
    if (/^\d+$/.test(v.trim())) {
      return Number(v);
    }
    const ms = durationMs(v.replace(/^now-?/, ''));
    if (ms !== undefined) {
      return ms / 1000;
    }
  }
  return fallback;
}

/**
 * Rule queries as Grafana's form expects them. Grafana's form crashes on a
 * relativeTimeRange without `to` (models often leave it out), so time ranges
 * get both numbers; expressions get the "__expr__" data source.
 */
export function normalizeRuleQueries(data: unknown[]): Args[] {
  return data
    .filter((q): q is Args => Boolean(q) && typeof q === 'object')
    .map((q, i) => {
      const refId = typeof q.refId === 'string' && q.refId ? q.refId : String.fromCharCode(65 + i);
      const model = q.model && typeof q.model === 'object' ? { ...q.model, refId } : { refId };
      const isExpr = q.datasourceUid === '__expr__' || (!q.datasourceUid && EXPRESSION_TYPES.has(model.type));
      const out: Args = { ...q, refId, model, ...(isExpr ? { datasourceUid: '__expr__' } : {}) };
      const range = q.relativeTimeRange;
      if (range && typeof range === 'object') {
        out.relativeTimeRange = { from: seconds(range.from, isExpr ? 0 : 600), to: seconds(range.to, 0) };
      } else if (!isExpr) {
        out.relativeTimeRange = { from: 600, to: 0 };
      } else {
        delete out.relativeTimeRange;
      }
      return out;
    });
}

async function folderTitle(uid: string): Promise<string> {
  const r = await fetch(grafanaPath(`/api/folders/${encodeURIComponent(uid)}`), { credentials: 'same-origin' }).catch(
    () => null
  );
  const body = r?.ok ? await r.json().catch(() => null) : null;
  return typeof body?.title === 'string' ? body.title : '';
}

const noFolder = (uid: string) => `Could not read folder "${uid}". Check its uid with search_folders.`;

const formFailed = () => fail(pageCrashed() ? PAGE_CRASHED : FORM_FAILED);

/** Form field values for the friendly change arguments (shared with draft_alert_rule). */
export function ruleFormChanges(args: Record<string, unknown>, current?: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const set = (k: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== '') {
      out[k] = v;
    }
  };
  set('name', args.title);
  set('queries', Array.isArray(args.data) && args.data.length ? normalizeRuleQueries(args.data) : undefined);
  set('condition', args.condition);
  if (typeof args.folder_uid === 'string' && args.folder_uid) {
    out.folder = { uid: args.folder_uid, title: String(args.folder_title ?? '') };
  }
  set('group', args.group);
  set('evaluateEvery', args.evaluate_every);
  set('evaluateFor', args.pending_period);
  set('noDataState', args.no_data_state);
  set('execErrState', args.exec_err_state);
  if (typeof args.paused === 'boolean') {
    out.isPaused = args.paused;
  }
  // Labels/annotations: merge into the current ones; null removes a key.
  for (const [arg, field] of [
    ['labels', 'labels'],
    ['annotations', 'annotations'],
  ] as const) {
    const changes = args[arg];
    if (changes && typeof changes === 'object' && !Array.isArray(changes)) {
      const merged = new Map<string, string>(
        (Array.isArray(current?.[field]) ? current![field] : [])
          .filter((p: { key?: string }) => p?.key)
          .map((p: { key: string; value: string }) => [p.key, p.value])
      );
      for (const [k, v] of Object.entries(changes as Record<string, unknown>)) {
        if (v === null) {
          merged.delete(k);
        } else {
          merged.set(k, String(v));
        }
      }
      out[field] = Array.from(merged, ([key, value]) => ({ key, value }));
    }
  }
  if (typeof args.contact_point === 'string' && args.contact_point) {
    out.manualRouting = true;
    // The rule's own grouping, timings and mute timings stay.
    out.contactPoints = {
      ...current?.contactPoints,
      grafana: {
        overrideGrouping: false,
        groupBy: [],
        overrideTimings: false,
        groupWaitValue: '',
        groupIntervalValue: '',
        repeatIntervalValue: '',
        muteTimeIntervals: [],
        ...current?.contactPoints?.grafana,
        selectedContactPoint: args.contact_point,
      },
    };
  }
  return out;
}

/** A Grafana-managed contact point (receiver) by title: resource name (the edit URL's id) and provenance. */
async function receiverByTitle(title: string): Promise<{ id: string; provenance?: string } | { error: string }> {
  const namespace = encodeURIComponent(config.namespace || 'default');
  const res = await fetch(
    grafanaPath(`/apis/notifications.alerting.grafana.app/v1beta1/namespaces/${namespace}/receivers`),
    { credentials: 'same-origin' }
  ).catch(() => null);
  const body = (res?.ok ? await res.json().catch(() => null) : null) as {
    items?: Array<{ metadata?: { name?: string; annotations?: Record<string, string> }; spec?: { title?: string } }>;
  } | null;
  if (!body) {
    return {
      error:
        res?.status === 401 || res?.status === 403
          ? "The user isn't allowed to see contact points."
          : `Could not read the contact points${res && !res.ok ? ` (Grafana answered ${res.status})` : ''}. Try again.`,
    };
  }
  const r = body.items?.find((i) => i.spec?.title === title);
  return r?.metadata?.name
    ? { id: r.metadata.name, provenance: r.metadata.annotations?.['grafana.com/provenance'] }
    : { error: `No contact point named "${title}". Check the names with alerting_manage_routing.` };
}

/**
 * Why an edit can't be saved in Grafana's editor when the thing is provisioned
 * (Grafana answers "request affects resources created via provisioning API"), or
 * undefined when it isn't. provenance: '' / 'none' = made in the UI.
 */
export function provisionedRefusal(
  what: string,
  provenance: string | undefined,
  alternative: string
): string | undefined {
  if (!provenance || provenance === 'none') {
    return undefined;
  }
  const source =
    provenance === 'file'
      ? 'a provisioning file'
      : provenance === 'api'
        ? 'the provisioning API (e.g. Terraform or a script)'
        : `"${provenance}"`;
  return (
    `${what} is provisioned (by ${source}), so Grafana refuses changes saved from its editor; the form was not opened. ` +
    `Tell the user, show the exact change to make where it is provisioned, and mention that ${alternative}`
  );
}

const UNITS: Array<[string, RegExp, number]> = [
  ['w', /^(w|wk|wks|week|weeks)$/, 6048e5],
  ['d', /^(d|day|days)$/, 864e5],
  ['h', /^(h|hr|hrs|hour|hours)$/, 36e5],
  ['m', /^(m|min|mins|minute|minutes)$/, 6e4],
  ['s', /^(s|sec|secs|second|seconds)$/, 1e3],
];

/** "90m", "2h", "1h30m", "30 min", "2 hours" -> milliseconds. */
export function durationMs(text: string): number | undefined {
  let total = 0;
  const rest = text.trim().replace(/(\d+(?:\.\d+)?)\s*([a-z]+)\s*(?:,|and\b)?\s*/gi, (part, n, name) => {
    // "M" is a month elsewhere in Grafana, so single letters must be lower case.
    const unit = UNITS.find(([, names]) => names.test(name.length > 1 ? name.toLowerCase() : name));
    total += unit ? parseFloat(n) * unit[2] : 0;
    return unit ? '' : part;
  });
  return total > 0 && rest === '' ? total : undefined;
}

/** Milliseconds as Grafana writes durations: "1h30m". */
export function durationText(ms: number): string {
  let left = Math.round(ms / 1000) * 1000;
  return UNITS.map(([unit, , size]) => {
    const n = Math.floor(left / size);
    left -= n * size;
    return n ? `${n}${unit}` : '';
  }).join('');
}

// ---------------------------------------------------------------------------
// Symmetric tools: get_current, and open_/create_/edit_<thing> for dashboards,
// alert rules, contact points and silences (+ open_explore,
// open_notification_policies). Nothing is ever saved: create_ and edit_ put
// the change in Grafana's own editor, unsaved, and the user clicks Save.
//
// How each one works (and what to re-check when Grafana is upgraded) is in
// docs/compatibility.md.

type Args = Record<string, any>;

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  runFn: ClientTool['run']
): ClientTool {
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description,
        parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
      },
    },
    run: runFn,
  };
}

const UNSAVED = 'Nothing is saved: the user reviews it and clicks Save.';

// --- dashboards (Dashboard Mutation API: GET_SPEC / APPLY_SPEC) -------------

/** Whether a dashboard (or a new one) is the page open now. */
export function onDashboardPath(uid?: string): boolean {
  const p = locationService.getLocation().pathname;
  return uid ? dashboardUid(p) === uid : /^\/d\/|^\/dashboard\/new/.test(p);
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The uid in a dashboard's path, exactly ("/d/<uid>/..."). */
function dashboardUid(path: string): string | undefined {
  const uid = path.match(/^\/d\/([^/?#]+)/)?.[1];
  return uid && decode(uid);
}

const THRESHOLD_PANELS = new Set(['stat', 'gauge', 'bargauge']);

/**
 * Grafana colors a new stat or gauge panel without thresholds red above 80,
 * whatever the unit, so a healthy value looks like an alarm. New panels the
 * model added without thresholds get one neutral step instead.
 */
export function neutralThresholds(dash: Args, existingIds: Set<number>) {
  const visit = (panels: unknown) => {
    if (!Array.isArray(panels)) {
      return;
    }
    for (const p of panels as Args[]) {
      if (!p || typeof p !== 'object') {
        continue;
      }
      visit(p.panels);
      if (!THRESHOLD_PANELS.has(p.type) || existingIds.has(Number(p.id))) {
        continue;
      }
      const defaults = ((p.fieldConfig ??= {}).defaults ??= {});
      if (!defaults.thresholds) {
        defaults.thresholds = { mode: 'absolute', steps: [{ color: 'green', value: null }] };
      }
    }
  };
  visit(dash.panels);
}

/** The spec of the dashboard being edited, as Grafana has it now. */
async function readSpec(api: DashboardMutationAPI): Promise<Args> {
  const cur = await run(api, 'GET_SPEC');
  if (!cur.success || !cur.data?.spec) {
    throw new Error(cur.error ?? 'Could not read the open dashboard');
  }
  return cur.data.spec;
}

/** What GET_PANEL_ERRORS found, for the model. Panels are named by the id in the classic JSON. */
export function panelReport(data: Args, spec: Args): string[] {
  const names = (list: unknown, describe: (p: Args) => string = () => '') => {
    const all = Array.isArray(list) ? list : [];
    const text = all.slice(0, 20).map((p: Args) => {
      const panel = spec.elements?.[p.element]?.spec;
      return `${panel?.id ?? p.element} "${p.title ?? panel?.title ?? ''}"${describe(p)}`;
    });
    return text.length ? text.join('; ') + (all.length > 20 ? `; and ${all.length - 20} more` : '') : '';
  };
  const errors = names(data.errors, (p) => {
    const messages = (Array.isArray(p.errors) ? p.errors : []).map((e: Args) => String(e?.message ?? '')).join(', ');
    return `: ${messages.slice(0, 500) || 'unknown error'}`;
  });
  const empty = names(data.noDataPanels);
  const unchecked = names(data.uncheckedPanels);
  return [
    errors ? `Panel errors (fix them with edit_dashboard): ${errors}.` : 'No panel errors reported.',
    ...(empty ? [`Panels without data in this time range: ${empty}.`] : []),
    ...(unchecked ? [`Not checked, because they haven't finished loading: ${unchecked}.`] : []),
  ];
}

async function applySpec(
  api: DashboardMutationAPI,
  spec: Args,
  notes: string[],
  signal: AbortSignal
): Promise<ToolResult> {
  let applied: { success?: boolean; error?: string };
  try {
    // Grafana's check also removes what it doesn't know, so it is only used when it loses nothing.
    applied = await run(api, 'APPLY_SPEC', { spec, validate: !checkDropsParts(spec) });
  } catch (e) {
    return fail(`APPLY_SPEC failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!applied.success) {
    const error = applied.error ?? 'unknown error';
    return fail(
      /permission|not allowed|forbidden|snapshot/i.test(error)
        ? `The dashboard was not applied: ${error}. The user can't change this dashboard; don't retry.`
        : `The dashboard was not applied: ${error}. Fix the JSON and try again.`
    );
  }
  const uid = dashboardUid(locationService.getLocation().pathname);
  const panelCount = Object.keys(spec.elements).length;
  const lines = [
    `Applied "${spec.title}" (${uid ? `uid ${uid}` : 'a new dashboard'}, ${panelCount} panels, time ${spec.timeSettings.from} to ${spec.timeSettings.to}). ${UNSAVED}`,
    ...notes,
  ];
  if (liveCommands(api).includes('GET_PANEL_ERRORS')) {
    // Time for the queries to run. The change is made, so stopping only ends the wait.
    await pause(2500, signal).catch(() => {});
    if (!signal.aborted) {
      const errs = await run(api, 'GET_PANEL_ERRORS').catch(() => null);
      lines.push(...(errs?.success ? panelReport(errs.data ?? {}, spec) : []));
    }
  }
  // Another dashboard may have taken over the page while this one was applied.
  const live = panelCount ? await readSpec(api).catch(() => null) : null;
  if (live && Object.keys(live.elements ?? {}).length === 0) {
    return fail(
      'The change was sent, but the open dashboard has no panels: Grafana was probably still opening it. Check with get_current, then try again.'
    );
  }
  return ok(lines.join('\n'));
}

const ignoredNote = (paths: string[]) =>
  `No effect (Grafana dashboards have no such fields there): ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ` and ${paths.length - 10} more` : ''}. Don't report these as done.`;

/** Builds a new dashboard from classic JSON. */
async function createFrom(
  api: DashboardMutationAPI,
  typeOf: DatasourceTypeOf,
  sent: Args,
  signal: AbortSignal
): Promise<ToolResult> {
  let built: ReturnType<typeof classicToV2>;
  const dash: Args = JSON.parse(JSON.stringify(sent));
  try {
    // Here, so what was sent and what came out can be compared by id.
    assignIds(flatPanels(dash));
    neutralThresholds(dash, new Set());
    built = classicToV2(dash, typeOf);
  } catch (e) {
    return fail(`The dashboard was not created: ${e instanceof Error ? e.message : String(e)}.`);
  }
  const ignored = lostChanges({}, dash, v2ToClassic(built.spec));
  return applySpec(api, built.spec, [...built.warnings, ...(ignored.length ? [ignoredNote(ignored)] : [])], signal);
}

/** Applies an edit to the open dashboard; everything the edit doesn't mention stays as it is. */
async function editFrom(
  api: DashboardMutationAPI,
  typeOf: DatasourceTypeOf,
  signal: AbortSignal,
  edit: (dash: Args) => Args
): Promise<ToolResult> {
  let result: ReturnType<typeof editSpec>;
  try {
    const spec = await readSpec(api);
    result = editSpec(spec, edit(v2ToClassic(spec)), typeOf, neutralThresholds);
  } catch (e) {
    return fail(
      `Nothing was changed: ${e instanceof Error ? e.message : String(e)}. Read the dashboard with get_current to check the ids and paths.`
    );
  }
  const { spec, changed, notes, ignored } = result;
  if (!changed) {
    const why = [...notes, ...(ignored.length ? [ignoredNote(ignored)] : [])];
    return why.length
      ? fail(`Nothing was changed. ${why.join(' ')}`)
      : ok('Nothing to change: the dashboard already is as requested.');
  }
  return applySpec(api, spec, [...notes, ...(ignored.length ? [ignoredNote(ignored)] : [])], signal);
}

/** Whether a spec has the panels of a saved dashboard's classic JSON. */
/** Whether a new, unsaved dashboard has something the user added: panels, variables, links or annotations. */
export function hasOwnContent(spec: Args): boolean {
  // Grafana can start a new dashboard with empty filter variables of its own.
  const own = (v: Args) =>
    v.kind === 'AdhocVariable'
      ? Boolean(v.spec?.filters?.length)
      : v.kind !== 'GroupByVariable' || Boolean([v.spec?.current?.value ?? []].flat().filter(Boolean).length);
  return Boolean(
    Object.keys(spec.elements ?? {}).length ||
    spec.links?.length ||
    spec.variables?.some(own) ||
    spec.annotations?.some((a: Args) => !a.spec?.builtIn)
  );
}

function samePanels(spec: Args, saved: Args): boolean {
  const ids = (dash: Args) =>
    flatPanels(dash)
      .map((p) => Number(p.id))
      .sort((a, b) => a - b);
  return same(ids(v2ToClassic(spec)), ids(saved));
}

/**
 * Waits until the dashboard the mutation API edits passes `test` (the old one
 * can linger briefly after navigating). The uid is empty for a new dashboard,
 * and undefined when Grafana doesn't say.
 */
async function waitForScene(
  api: DashboardMutationAPI,
  signal: AbortSignal,
  test: (spec: Args, uid: string | undefined) => boolean,
  ms = 15000
): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const spec = (await run(api, 'GET_SPEC')).data?.spec;
      const uid = liveCommands(api).includes('GET_DASHBOARD_INFO')
        ? (await run(api, 'GET_DASHBOARD_INFO')).data?.uid
        : undefined;
      if (spec && test(spec, uid)) {
        return true;
      }
    } catch {
      // not ready yet
    }
    await pause(250, signal);
  }
  return false;
}

function dashboardTools(api: DashboardMutationAPI, typeOf: DatasourceTypeOf): ClientTool[] {
  /** Opens a dashboard and waits until it is the one being edited. Returns what went wrong, if anything. */
  const open = async (uid: string, signal: AbortSignal): Promise<string | null> => {
    const here = onDashboardPath(uid);
    let saved: { title?: string; panels?: Args[] } | undefined;
    if (!here) {
      const res = await fetch(grafanaPath(`/api/dashboards/uid/${encodeURIComponent(uid)}`), {
        credentials: 'same-origin',
      }).catch(() => null);
      if (res?.status === 404) {
        return `There is no dashboard with uid "${uid}". Find it with search_dashboards.`;
      }
      // Other errors don't count: this API refuses some dashboards that open fine.
      saved = res?.ok ? (await res.json().catch(() => null))?.dashboard : undefined;
    }
    const previous = here ? undefined : await readSpec(api).catch(() => undefined);
    if (!here && !(await navigate(`/d/${encodeURIComponent(uid)}`, signal))) {
      return BLOCKED;
    }
    await waitForDashboard(api, signal);
    const loaded = await waitForScene(api, signal, (spec, liveUid) => {
      // Grafana says which dashboard it is editing; without that, tell it from the previous one.
      if (liveUid) {
        return liveUid === uid;
      }
      return (
        here ||
        !previous ||
        !same(spec, previous) ||
        (Boolean(saved) && spec.title === saved!.title && samePanels(spec, saved!))
      );
    });
    return loaded ? null : `Dashboard "${uid}" did not finish loading, so nothing was done. Try again.`;
  };
  return [
    tool(
      'open_dashboard',
      'Open a dashboard for the user, without changing it.',
      { uid: { type: 'string' } },
      ['uid'],
      async (args, signal) => {
        if (typeof args.uid !== 'string' || !args.uid) {
          return fail('uid is required');
        }
        const problem = await open(args.uid, signal);
        if (problem) {
          return fail(problem);
        }
        return ok(`Opened dashboard ${args.uid}. get_current returns it (with any unsaved changes).`);
      }
    ),
    tool(
      'create_dashboard',
      'Create a dashboard, unsaved: opens a new dashboard and builds it from classic Grafana dashboard JSON in one go (title, description, tags, time {from, to}, refresh, panels [{id, type, title, gridPos {x, y, w, h} (24 columns), datasource {type, uid}, targets [...], fieldConfig {defaults {unit, ...}, overrides}, options, transformations, repeat}], rows as panels of type "row", templating.list, annotations.list). Pick a time range that shows the data. ' +
        UNSAVED +
        ' Reports panel errors.',
      { dashboard: { type: 'object', description: 'Classic dashboard JSON.' }, folder_uid: { type: 'string' } },
      ['dashboard'],
      async (args, signal) => {
        if (!args.dashboard || typeof args.dashboard !== 'object') {
          return fail('dashboard (classic dashboard JSON) is required.');
        }
        const folder =
          typeof args.folder_uid === 'string' && args.folder_uid
            ? `?folderUid=${encodeURIComponent(args.folder_uid)}`
            : '';
        const here = locationService.getLocation();
        if (here.pathname === '/dashboard/new') {
          const open = await readSpec(api).catch(() => undefined);
          if (open && hasOwnContent(open)) {
            return fail(
              `Nothing was created: a new dashboard that isn't saved yet, "${open.title}", is already open. Tell the user to save or discard it first, or change it with edit_dashboard.`
            );
          }
          // Grafana reloads a new dashboard for another folder without a sign of it; from another page it's clear.
          const folderOf = (search: string) => new URLSearchParams(search).get('folderUid') ?? '';
          if (folderOf(here.search ?? '') !== folderOf(folder) && !(await navigate('/dashboards', signal))) {
            return fail(BLOCKED);
          }
        }
        if (!(await navigate(`/dashboard/new${folder}`, signal))) {
          return fail(BLOCKED);
        }
        const cmds = await waitForDashboard(api, signal);
        // The new dashboard is empty and has no uid yet; the previous one may be empty too.
        const ready = await waitForScene(
          api,
          signal,
          (spec, uid) => !uid && Object.keys(spec.elements ?? {}).length === 0
        );
        if (!cmds.includes('APPLY_SPEC') || !ready) {
          return fail('The new dashboard did not open for editing.');
        }
        return createFrom(api, typeOf, args.dashboard, signal);
      }
    ),
    tool(
      'edit_dashboard',
      'Change a dashboard, unsaved (opens it if uid is given and it is not open). Either `operations`: JSON Patch on its classic JSON (as get_current returns it), e.g. {op: "replace", path: "/panels/id=4/fieldConfig/defaults/unit", value: "percent"} ("id=N" selects the panel with that id, "name=x" a variable, "-" appends) - best for almost every change; or `dashboard`: the whole changed classic JSON (panels missing from it are removed). What you don\'t change stays as it is. Dashboards with tabs or auto grids have a `layout` object (Grafana v2 layout, panels named "panel-<id>") instead of gridPos: change it to move panels, and add new panels to it. ' +
        UNSAVED +
        ' Reports panel errors.',
      {
        uid: { type: 'string', description: 'Dashboard UID (default: the open dashboard).' },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['add', 'replace', 'remove'] },
              path: { type: 'string' },
              value: {},
            },
            required: ['op', 'path'],
          },
        },
        dashboard: { type: 'object', description: 'Whole classic dashboard JSON (instead of operations).' },
      },
      [],
      async (args, signal) => {
        const problem = typeof args.uid === 'string' && args.uid ? await open(args.uid, signal) : null;
        if (problem) {
          return fail(problem);
        }
        if (!liveCommands(api).includes('APPLY_SPEC') || !onDashboardPath()) {
          return fail('No dashboard is open. Pass uid, or open it with open_dashboard.');
        }
        const { dashboard, operations } = args as Args;
        if (dashboard && typeof dashboard === 'object' && !Array.isArray(dashboard)) {
          if (dashboard._outline) {
            return fail('That is only an outline of the dashboard. Send operations instead of the whole JSON.');
          }
          const open = dashboardUid(locationService.getLocation().pathname);
          if (!args.uid && typeof dashboard.uid === 'string' && dashboard.uid && dashboard.uid !== open) {
            return fail(
              `Nothing was changed: this JSON is of dashboard "${dashboard.uid}", but ${open ? `"${open}"` : 'a new dashboard'} is open. ` +
                `Pass uid "${dashboard.uid}" to change that one, or ${open ? `uid "${open}"` : 'the JSON without its uid'} to replace what is open.`
            );
          }
          return editFrom(api, typeOf, signal, (current) => fillWholeDashboard(current, dashboard));
        }
        if (Array.isArray(operations)) {
          return editFrom(api, typeOf, signal, (current) => applyPatch(current, operations));
        }
        return fail('Pass operations (JSON Patch) or dashboard (whole classic JSON).');
      }
    ),
  ];
}

// --- alert rules (new: ?defaults= URL prefill; edit: form state) ------------

const isRuleForm = (v: Args) => 'queries' in v && 'name' in v && 'condition' in v;

const RULE_ARGS = {
  title: { type: 'string', description: 'Rule name.' },
  data: {
    type: 'array',
    items: { type: 'object' },
    description: 'All queries and expressions, Grafana-managed rule data format (see alerting_rules_read).',
  },
  condition: { type: 'string', description: 'refId of the condition, e.g. "C".' },
  folder_uid: { type: 'string' },
  folder_title: { type: 'string' },
  group: { type: 'string', description: 'Evaluation group.' },
  evaluate_every: { type: 'string', description: 'e.g. "1m".' },
  pending_period: { type: 'string', description: 'e.g. "5m".' },
  labels: { type: 'object', description: 'Label key/values (edit: merged, null removes).' },
  annotations: {
    type: 'object',
    description: 'e.g. {summary, description, runbook_url} (edit: merged, null removes).',
  },
  no_data_state: { type: 'string', enum: ['NoData', 'Alerting', 'OK', 'KeepLast'] },
  exec_err_state: { type: 'string', enum: ['Error', 'Alerting', 'OK', 'KeepLast'] },
  contact_point: { type: 'string', description: 'Contact point to notify.' },
  paused: { type: 'boolean' },
};

function alertRuleTools(): ClientTool[] {
  return [
    tool(
      'open_alert_rule',
      'Open an alert rule (its view page) for the user, without changing it.',
      { uid: { type: 'string' } },
      ['uid'],
      async (args, signal) => {
        if (typeof args.uid !== 'string' || !args.uid) {
          return fail('uid is required');
        }
        if (!(await navigate(`/alerting/grafana/${encodeURIComponent(args.uid)}/view`, signal))) {
          return fail(BLOCKED);
        }
        return ok(`Opened alert rule ${args.uid}.`);
      }
    ),
    tool(
      'create_alert_rule',
      'Create a Grafana-managed alert rule, unsaved: opens the new alert rule form filled in. `data` is usually the data query (refId A, datasourceUid, relativeTimeRange {from: seconds, to: 0}, model), a reduce expression (B, datasourceUid "__expr__", model {type: "reduce", expression: "A", reducer: "last"}) and a threshold (C, model {type: "threshold", expression: "B", conditions: [{evaluator: {type: "gt", params: [value]}}]}), condition "C". ' +
        UNSAVED,
      RULE_ARGS,
      ['title', 'data', 'condition'],
      async (args, signal) => {
        if (!Array.isArray(args.data) || args.data.length === 0 || typeof args.title !== 'string') {
          return fail('title, data (non-empty array) and condition are required.');
        }
        if (typeof args.folder_uid === 'string' && args.folder_uid && !args.folder_title) {
          // The form shows the folder by the title it is given.
          args = { ...args, folder_title: await folderTitle(args.folder_uid) };
          if (!args.folder_title) {
            return fail(noFolder(String(args.folder_uid)));
          }
        }
        if (!(await navigate(alertDraftUrl(args), signal))) {
          return fail(BLOCKED);
        }
        const form = await waitForForm(
          (v) => isRuleForm(v) && locationService.getLocation().pathname.startsWith('/alerting/new'),
          signal
        );
        if (!form) {
          return formFailed();
        }
        // The URL prefill is official; if a Grafana version ignores it, fill the form instead.
        if (
          form.getValues('name') !== args.title &&
          !(await fillAndKeep(() => findForm(isRuleForm), form, ruleFormChanges(args, form.getValues()), signal))
        ) {
          return formFailed();
        }
        return ok(
          `Opened the new alert rule form filled in with "${args.title}". ${UNSAVED} Tell them to check the query preview and threshold.`
        );
      }
    ),
    tool(
      'edit_alert_rule',
      'Change an existing Grafana-managed alert rule, unsaved: opens its edit form with your changes filled in. Pass only what changes; labels/annotations merge (null removes a key); `data` replaces all queries/expressions (read the rule first with alerting_rules_read or get_current). ' +
        UNSAVED,
      { uid: { type: 'string', description: 'Alert rule UID.' }, ...RULE_ARGS },
      ['uid'],
      async (args, signal) => {
        if (typeof args.uid !== 'string' || !args.uid) {
          return fail('uid is required.');
        }
        const saved = await fetch(grafanaPath(`/api/v1/provisioning/alert-rules/${encodeURIComponent(args.uid)}`), {
          credentials: 'same-origin',
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        const refused = provisionedRefusal(
          `Alert rule "${saved?.title ?? args.uid}"`,
          saved?.provenance,
          "the rule page's More → Duplicate makes an editable copy (then the provisioned one should be removed at its source)."
        );
        if (refused) {
          return fail(refused);
        }
        if (typeof args.folder_uid === 'string' && args.folder_uid && !args.folder_title) {
          args = { ...args, folder_title: await folderTitle(args.folder_uid) };
          if (!args.folder_title) {
            return fail(noFolder(String(args.folder_uid)));
          }
        }
        if (!(await navigate(`/alerting/${encodeURIComponent(String(args.uid))}/edit`, signal))) {
          return fail(BLOCKED);
        }
        // The edit form doesn't carry the rule uid (13.4 leaves it empty): recognise it by
        // the page and the rule's saved title, so the previous page's form is never filled.
        const isThisRule = (v: Args) =>
          isRuleForm(v) &&
          locationService.getLocation().pathname.includes(`/${args.uid}/edit`) &&
          (!saved?.title || v.name === saved.title || v.uid === args.uid);
        const form = await waitForForm(isThisRule, signal);
        if (!form) {
          return formFailed();
        }
        const changes = ruleFormChanges(args, form.getValues());
        if (!(await fillAndKeep(() => findForm(isRuleForm), form, changes, signal))) {
          return formFailed();
        }
        return ok(
          `Opened the edit form of alert rule ${args.uid} with ${Object.keys(changes).join(', ') || 'no'} changes. ${UNSAVED}`
        );
      }
    ),
  ];
}

// --- contact points (form state; edit URL needs the receiver resource name) --

const isContactPointForm = (v: Args) => 'items' in v && 'name' in v && Array.isArray(v.items);

const isPlainObject = (v: unknown): v is Args => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The values in nested settings by their path, as Grafana names secrets: {tlsConfig: {clientKey}} -> "tlsConfig.clientKey". */
function byPath(settings: Args, path = ''): Array<[string, unknown]> {
  return Object.entries(settings).flatMap(([k, v]) =>
    isPlainObject(v) ? byPath(v, `${path}${k}.`) : [[`${path}${k}`, v] as [string, unknown]]
  );
}

/** What Grafana's API shows instead of a saved secret. */
const REDACTED = '[REDACTED]';

/** Settings given by the model, without the secrets it only saw as redacted: those stay as they are. */
function withoutRedacted(settings: unknown): Args {
  return Object.fromEntries(
    Object.entries(isPlainObject(settings) ? settings : {}).flatMap(([k, v]) =>
      v === REDACTED ? [] : [[k, isPlainObject(v) ? withoutRedacted(v) : v]]
    )
  );
}

/** `changes` merged into `settings` at every level; lists and plain values are replaced. */
function mergeSettings(settings: Args, changes: Args): Args {
  const out = { ...settings };
  for (const [k, v] of Object.entries(changes)) {
    if (FORBIDDEN_KEYS.has(k)) {
      throw new Error(`Invalid setting "${k}"`);
    }
    out[k] = isPlainObject(v) ? mergeSettings(isPlainObject(out[k]) ? out[k] : {}, v) : v;
  }
  return out;
}

/**
 * Settings and secrets go into an integration together: the form keeps a new
 * secret with the settings. `secureFields` says which secrets are already
 * saved; Grafana keeps the saved one unless its mark is cleared, as the form's
 * Reset button does.
 */
function setIntegration(item: Args, settings: unknown, secrets: unknown) {
  const changes = withoutRedacted(settings);
  item.settings = mergeSettings(item.settings, changes);
  const given = byPath(withoutRedacted(secrets));
  for (const [path, value] of given) {
    const keys = path.split('.');
    if (keys.some((k) => FORBIDDEN_KEYS.has(k))) {
      throw new Error(`Invalid setting "${path}"`);
    }
    const last = keys.pop()!;
    const parent = keys.reduce<Args>((at, k) => (at[k] = isPlainObject(at[k]) ? { ...at[k] } : {}), item.settings);
    parent[last] = value;
  }
  const saved = item.secureFields;
  const replaced = [...given, ...byPath(changes).filter(([path]) => saved[path])];
  item.secureFields = { ...saved, ...Object.fromEntries(replaced.map(([path]) => [path, ''])) };
}

/** Merges integration changes into the form's items: with index -> update, without -> append, remove: true -> delete. */
export function mergeIntegrations(items: Args[], changes: Args[]): Args[] {
  const out: Args[] = items.map((i) => ({ ...i, settings: { ...i.settings }, secureFields: { ...i.secureFields } }));
  const removed = new Set<number>();
  changes.forEach((c, n) => {
    const index = c.index === undefined || c.index === null || c.index === '' ? undefined : Number(c.index);
    // Deleting one in the form only marks it until the form is saved.
    if (index === undefined ? c.remove : !items[index] || items[index].__deleted) {
      const valid = items.flatMap((it, i) => (it.__deleted ? [] : `${i} (${it.type})`)).join(', ') || 'none';
      throw new Error(
        `${index === undefined ? 'To remove an integration, give its index' : `There is no integration with index ${c.index}`}. Existing ones: ${valid}`
      );
    }
    const patch = {
      ...(c.type ? { type: c.type } : {}),
      ...(c.disable_resolve_message !== undefined ? { disableResolveMessage: Boolean(c.disable_resolve_message) } : {}),
    };
    if (index !== undefined) {
      if (c.remove) {
        removed.add(index);
        return;
      }
      if (c.type && c.type !== out[index].type) {
        // Another type starts empty, as in the form.
        Object.assign(out[index], { settings: {}, secureFields: {}, version: undefined });
      }
      Object.assign(out[index], patch);
      setIntegration(out[index], c.settings, c.secure_settings);
    } else {
      const added: Args = {
        __id: `assistant-${Date.now()}-${n}`,
        type: c.type ?? 'email',
        settings: {},
        secureFields: {},
        disableResolveMessage: Boolean(c.disable_resolve_message),
      };
      setIntegration(added, c.settings, c.secure_settings);
      out.push(added);
    }
  });
  return out.filter((_, i) => !removed.has(i));
}

const SECRET_NAME =
  /pass(word|phrase)|secret|token|credentials|(api|private|access|integration|service|client|user)_?key/i;

/** Services where knowing the address is enough to post messages. */
const SECRET_URL = new Set(['slack', 'discord', 'googlechat', 'teams', 'dingding', 'victorops', 'wecom']);

/** An integration's settings without the secrets typed into the form, and the names of all secrets it has. */
export function splitSecrets(item: Args): { settings: Args; secrets: string[] } {
  const marked: Args = item.secureFields ?? {};
  const secrets = new Set(Object.keys(marked).filter((k) => marked[k]));
  const visible = (settings: Args, path = ''): Args =>
    Object.fromEntries(
      Object.entries(settings).flatMap(([k, v]) => {
        const at = `${path}${k}`;
        if (isPlainObject(v)) {
          return [[k, visible(v, `${at}.`)]];
        }
        const secret = at === 'url' ? SECRET_URL.has(item.type) : SECRET_NAME.test(k) && !/url$/i.test(k);
        if (at in marked || secret) {
          if (v) {
            secrets.add(at);
          }
          return [];
        }
        return [[k, v]];
      })
    );
  return { settings: visible(item.settings ?? {}), secrets: [...secrets] };
}

/** The integrations a change is about, told apart by a setting, so a mix-up is noticed before saving. */
export function changedIntegrations(items: Args[], changes: Args[]): string {
  return changes
    .map((c) => {
      const old = c.index === undefined || c.index === null || c.index === '' ? undefined : items[Number(c.index)];
      if (!old) {
        return `added ${c.type ?? 'email'}`;
      }
      const [setting] = byPath(splitSecrets(old).settings).filter(([, v]) => v && typeof v !== 'object');
      const which = `${c.index} (${old.type}${setting ? `, ${setting[0]} was ${String(setting[1]).slice(0, 80)}` : ''})`;
      return `${c.remove ? 'removed' : 'changed'} ${which}`;
    })
    .join('; ');
}

const INTEGRATIONS_ARG = {
  type: 'array',
  description:
    'Integrations: [{index (edit: which existing one, 0-based, from get_current; omit to add), type ("email"|"telegram"|"webhook"|"slack"|...), settings {...} (merged at every level; null clears one), secure_settings {...secrets, e.g. bottoken} , disable_resolve_message, remove: true}]',
  items: { type: 'object' },
};

function contactPointTools(): ClientTool[] {
  const editPath = (id: string) =>
    `/alerting/notifications/receivers/${encodeURIComponent(id)}/edit?alertmanager=grafana`;
  return [
    tool(
      'open_contact_point',
      'Open a contact point (its edit page) for the user, without changing it.',
      { name: { type: 'string' } },
      ['name'],
      async (args, signal) => {
        const receiver = await receiverByTitle(String(args.name ?? ''));
        if ('error' in receiver) {
          return fail(receiver.error);
        }
        if (!(await navigateToForm(editPath(receiver.id), '/alerting/notifications', signal))) {
          return fail(BLOCKED);
        }
        return ok(`Opened contact point "${args.name}".`);
      }
    ),
    tool(
      'create_contact_point',
      'Create a contact point, unsaved: opens the new contact point form filled in. ' +
        UNSAVED +
        ' (They can use Test first.)',
      { name: { type: 'string' }, integrations: INTEGRATIONS_ARG },
      ['name', 'integrations'],
      async (args, signal) => {
        if (!(await navigate('/alerting/notifications/receivers/new?alertmanager=grafana', signal))) {
          return fail(BLOCKED);
        }
        const form = await waitForForm((v) => isContactPointForm(v) && !v.name, signal);
        if (!form) {
          return formFailed();
        }
        // The new form starts with one empty email integration: replace it.
        const integrations = Array.isArray(args.integrations) ? args.integrations : [];
        const filled = await fillAndKeep(
          () => findForm(isContactPointForm),
          form,
          {
            name: String(args.name ?? ''),
            items: mergeIntegrations(
              [],
              integrations.map((i: Args) => ({ ...i, index: undefined }))
            ),
          },
          signal
        );
        if (!filled) {
          return formFailed();
        }
        return ok(`Opened the new contact point form filled in with "${args.name}". ${UNSAVED}`);
      }
    ),
    tool(
      'edit_contact_point',
      "Change a contact point, unsaved: opens its edit form with your changes filled in. Integration changes merge into the existing ones by index (open it with open_contact_point and take them from get_current: alerting_manage_routing lists them in another order). Leave out secrets you don't change. " +
        UNSAVED,
      {
        name: { type: 'string', description: 'Current name.' },
        new_name: { type: 'string' },
        integrations: INTEGRATIONS_ARG,
      },
      ['name'],
      async (args, signal) => {
        const receiver = await receiverByTitle(String(args.name ?? ''));
        if ('error' in receiver) {
          return fail(receiver.error);
        }
        const refused = provisionedRefusal(
          `Contact point "${args.name}"`,
          receiver.provenance,
          'a new contact point made in the UI (create_contact_point) can be edited freely.'
        );
        if (refused) {
          return fail(refused);
        }
        if (!(await navigateToForm(editPath(receiver.id), '/alerting/notifications', signal))) {
          return fail(BLOCKED);
        }
        const form = await waitForForm((v) => isContactPointForm(v) && v.name === args.name, signal);
        if (!form) {
          return formFailed();
        }
        const changes: Args = {};
        if (typeof args.new_name === 'string' && args.new_name) {
          changes.name = args.new_name;
        }
        let what = '';
        if (Array.isArray(args.integrations)) {
          try {
            const items = form.getValues('items') ?? [];
            // Described first: the form's own values may change with the form.
            what = changedIntegrations(items, args.integrations);
            changes.items = mergeIntegrations(items, args.integrations);
          } catch (e) {
            return fail(`The form is open but unchanged. ${e instanceof Error ? e.message : String(e)}.`);
          }
        }
        if (!(await fillAndKeep(() => findForm(isContactPointForm), form, changes, signal))) {
          return formFailed();
        }
        return ok(
          `Opened contact point "${args.name}" with ${Object.keys(changes).join(', ') || 'no'} changes filled in${what ? `: ${what}` : ''}. ${UNSAVED}`
        );
      }
    ),
  ];
}

// --- silences (form state) ------------------------------------------------

const isSilenceForm = (v: Args) => 'matchers' in v && 'comment' in v;

const SILENCE_ARGS = {
  matchers: {
    type: 'array',
    items: { type: 'object' },
    description:
      '[{name, value, operator: "="|"!="|"=~"|"!~"}], e.g. {name: "alertname", value: "pH too low"} (replaces the matchers).',
  },
  comment: { type: 'string' },
  duration: { type: 'string', description: 'e.g. "2h", "1d" (starts now).' },
  starts_at: { type: 'string', description: 'RFC3339 (instead of duration).' },
  ends_at: { type: 'string', description: 'RFC3339 (instead of duration).' },
};

export function silenceChanges(args: Args): Args {
  const changes: Args = {};
  if (Array.isArray(args.matchers)) {
    changes.matchers = args.matchers.map((m: Args) => ({
      name: String(m.name ?? ''),
      value: String(m.value ?? ''),
      // Matchers read from Grafana say it with two flags instead.
      operator: m.operator || (m.isEqual === false ? '!' : '=') + (m.isRegex ? '~' : m.isEqual === false ? '=' : ''),
    }));
  }
  if (typeof args.comment === 'string') {
    changes.comment = args.comment;
  }
  const date = (name: string): Date | undefined => {
    if (args[name] === undefined || args[name] === null || args[name] === '') {
      return undefined;
    }
    const d = new Date(String(args[name]));
    if (Number.isNaN(d.getTime())) {
      throw new Error(`${name} "${args[name]}" is not a date. Use RFC3339, e.g. "2026-01-31T14:00:00Z"`);
    }
    return d;
  };
  let start = date('starts_at');
  let end = date('ends_at');
  if (args.duration !== undefined && args.duration !== null && args.duration !== '') {
    const ms = durationMs(String(args.duration));
    if (!ms) {
      throw new Error(`Duration "${args.duration}" can't be read. Use e.g. "30m", "2h", "1d" or "1h30m"`);
    }
    start ??= new Date();
    end = new Date(start.getTime() + ms);
    changes.duration = durationText(ms);
  }
  if (start && end && end <= start) {
    throw new Error('ends_at must be after starts_at');
  }
  if (start) {
    changes.startsAt = start.toISOString();
  }
  if (end) {
    changes.endsAt = end.toISOString();
  }
  return changes;
}

function silenceTools(): ClientTool[] {
  const fillSilence = async (path: string, id: string, args: Args, signal: AbortSignal, what: string) => {
    let changes: Args;
    try {
      changes = silenceChanges(args);
    } catch (e) {
      return fail(`${e instanceof Error ? e.message : String(e)}.`);
    }
    if (!(await navigateToForm(path, '/alerting/silences', signal))) {
      return fail(BLOCKED);
    }
    const form = await waitForForm((v) => isSilenceForm(v) && (v.id ?? '') === id, signal);
    if (!form) {
      return formFailed();
    }
    if (!(await fillAndKeep(() => findForm(isSilenceForm), form, changes, signal))) {
      return formFailed();
    }
    const { startsAt, endsAt } = form.getValues();
    return ok(
      `Opened ${what} with ${Object.keys(changes).join(', ') || 'no'} changes filled in; it runs from ${startsAt} to ${endsAt}. ${UNSAVED} (The form previews which alerts it affects.)`
    );
  };
  return [
    tool(
      'open_silence',
      'Open a silence for the user, without changing it.',
      { id: { type: 'string' } },
      ['id'],
      async (args, signal) => {
        if (
          !(await navigate(
            `/alerting/silence/${encodeURIComponent(String(args.id ?? ''))}/view?alertmanager=grafana`,
            signal
          ))
        ) {
          return fail(BLOCKED);
        }
        return ok(`Opened silence ${args.id}.`);
      }
    ),
    tool(
      'create_silence',
      'Create an alert silence, unsaved: opens the new silence form filled in. ' + UNSAVED,
      SILENCE_ARGS,
      ['matchers'],
      (args, signal) =>
        fillSilence('/alerting/silence/new?alertmanager=grafana', '', args, signal, 'the new silence form')
    ),
    tool(
      'edit_silence',
      'Change a silence, unsaved: opens its edit form with your changes filled in (ids from alerting_silences_read). ' +
        UNSAVED,
      { id: { type: 'string' }, ...SILENCE_ARGS },
      ['id'],
      (args, signal) =>
        fillSilence(
          `/alerting/silence/${encodeURIComponent(String(args.id ?? ''))}/edit?alertmanager=grafana`,
          String(args.id ?? ''),
          args,
          signal,
          `silence ${args.id}`
        )
    ),
  ];
}

// --- explore and notification policies (open only) --------------------------

export function exploreUrl(args: Args, typeOf: DatasourceTypeOf): string {
  const uid = String(args.datasource_uid ?? '');
  const type = typeOf(uid);
  const queries = (Array.isArray(args.queries) && args.queries.length ? args.queries : [{}]).map(
    (q: Args, i: number) => ({
      refId: q.refId ?? String.fromCharCode(65 + i),
      datasource: { uid, ...(type ? { type } : {}) },
      ...q,
    })
  );
  const panes = {
    a: { datasource: uid, queries, range: { from: String(args.from ?? 'now-1h'), to: String(args.to ?? 'now') } },
  };
  const orgId = config.bootData?.user?.orgId;
  return `/explore?schemaVersion=1&panes=${encodeURIComponent(JSON.stringify(panes))}${orgId ? `&orgId=${orgId}` : ''}`;
}

function otherTools(typeOf: DatasourceTypeOf): ClientTool[] {
  return [
    tool(
      'open_explore',
      'Open Explore for the user with a query (and time range) filled in, e.g. to show raw data behind a panel. Nothing to save.',
      {
        datasource_uid: { type: 'string' },
        queries: {
          type: 'array',
          items: { type: 'object' },
          description: 'Queries in the data source format, e.g. [{rawSql, format: "table"}].',
        },
        from: { type: 'string', description: 'e.g. "now-24h".' },
        to: { type: 'string' },
      },
      ['datasource_uid'],
      async (args, signal) => {
        if (!(await navigate(exploreUrl(args, typeOf), signal))) {
          return fail(BLOCKED);
        }
        return ok('Opened Explore with the query.');
      }
    ),
    tool(
      'open_notification_policies',
      'Open the notification policies page (who gets which alerts). Editing them is left to the user.',
      {},
      [],
      async (_args, signal) => {
        if (!(await navigate('/alerting/routes', signal))) {
          return fail(BLOCKED);
        }
        return ok('Opened notification policies.');
      }
    ),
  ];
}

// --- get_current -------------------------------------------------------------

/** Room for the rest of a result around the dashboard JSON. */
const MAX_DASHBOARD_CHARS = MAX_TOOL_RESULT_CHARS - 1000;

/**
 * What is open right now, including unsaved changes (also used for "attach
 * what's on screen"). A dashboard too large for one result comes as an outline,
 * unless `whole` is set.
 */
export async function currentView(api: DashboardMutationAPI | undefined, whole = false): Promise<Args> {
  const loc = locationService.getLocation();
  const path = loc.pathname;
  const page = { path, query: loc.search, title: document.title };
  if (api && /^\/d\/|^\/dashboard\/new/.test(path) && liveCommands(api).includes('GET_SPEC')) {
    const r = await run(api, 'GET_SPEC');
    if (r.success && r.data?.spec) {
      const dashboard = v2ToClassic(r.data.spec);
      const fits = whole || JSON.stringify(dashboard).length <= MAX_DASHBOARD_CHARS;
      return {
        kind: 'dashboard',
        uid: dashboardUid(path),
        page,
        dashboard: fits ? dashboard : dashboardOutline(dashboard, MAX_DASHBOARD_CHARS),
      };
    }
  }
  let m = path.match(/^\/alerting\/grafana\/([^/]+)\/view/);
  if (m) {
    const rule = await fetch(grafanaPath(`/api/v1/provisioning/alert-rules/${m[1]}`), { credentials: 'same-origin' })
      .then((x) => (x.ok ? x.json() : null))
      .catch(() => null);
    return { kind: 'alert_rule', mode: 'view', uid: m[1], page, rule };
  }
  m = path.match(/^\/alerting\/silence\/([^/]+)\/view/);
  if (m) {
    const silence = await fetch(grafanaPath(`/api/alertmanager/grafana/api/v2/silence/${m[1]}`), {
      credentials: 'same-origin',
    })
      .then((x) => (x.ok ? x.json() : null))
      .catch(() => null);
    return { kind: 'silence', mode: 'view', id: m[1], page, silence };
  }
  const rule = findForm(isRuleForm);
  if (rule) {
    const { queries, ...rest } = rule.getValues();
    return {
      kind: 'alert_rule',
      mode: /\/new/.test(path) ? 'new (unsaved form)' : 'edit (unsaved form)',
      page,
      form: { ...rest, data: queries },
    };
  }
  const cp = findForm(isContactPointForm);
  if (cp) {
    const v = cp.getValues();
    return {
      kind: 'contact_point',
      mode: /\/new/.test(path) ? 'new (unsaved form)' : 'edit (unsaved form)',
      page,
      form: {
        name: v.name,
        integrations: (v.items ?? []).flatMap((i: Args, index: number) => {
          if (i.__deleted) {
            return [];
          }
          const { settings, secrets } = splitSecrets(i);
          return [
            {
              index,
              type: i.type,
              settings,
              secrets_set: secrets,
              disable_resolve_message: i.disableResolveMessage,
            },
          ];
        }),
      },
    };
  }
  const sil = findForm(isSilenceForm);
  if (sil) {
    const { matchers, comment, startsAt, endsAt, duration } = sil.getValues();
    return {
      kind: 'silence',
      mode: /\/new/.test(path) ? 'new (unsaved form)' : 'edit (unsaved form)',
      page,
      form: { matchers, comment, startsAt, endsAt, duration },
    };
  }
  if (path.startsWith('/explore')) {
    try {
      return { kind: 'explore', page, panes: JSON.parse(new URLSearchParams(loc.search).get('panes') ?? '{}') };
    } catch {
      // fall through
    }
  }
  return { kind: 'page', page };
}

function valueAt(dash: Args, path: string): unknown {
  const value = pathSteps(path).reduce<any>((at, step) => at[resolveStep(at, step, path)] ?? null, dash);
  if (value === null) {
    throw new Error(`There is nothing at "${path}"`);
  }
  return value;
}

function getCurrentTool(api: DashboardMutationAPI | undefined): ClientTool {
  return tool(
    'get_current',
    'What the user has open right now, including unsaved changes: the dashboard (classic JSON), the alert rule / contact point / silence being edited (form values), a rule or silence being viewed, the Explore query, or else the page path and title. Read it before editing what is open. Large dashboards come as an outline; read their parts with panel_ids or path.',
    {
      panel_ids: {
        type: 'array',
        items: { type: 'number' },
        description: 'Only these panels of the open dashboard, in full.',
      },
      path: {
        type: 'string',
        description: 'Only this part of the open dashboard, e.g. "/panels/id=4/targets" or "/templating/list/0".',
      },
    },
    [],
    async (args) => {
      try {
        const ids = Array.isArray(args.panel_ids) && args.panel_ids.length ? args.panel_ids : undefined;
        const path = typeof args.path === 'string' && args.path ? args.path : undefined;
        if (ids || path) {
          const { dashboard } = await currentView(api, true);
          if (!dashboard) {
            return fail('No dashboard is open.');
          }
          const part = ids
            ? readPanels(dashboard, ids, MAX_DASHBOARD_CHARS)
            : readPart(valueAt(dashboard, path!), path!, MAX_DASHBOARD_CHARS);
          return ok(JSON.stringify(part));
        }
        return ok(truncate(JSON.stringify(await currentView(api))));
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
  );
}

/** Loads a plugin skill's instructions (the prompt lists only titles, to stay short). */
function skillTool(skills: SkillInfo[]): ClientTool {
  return tool(
    'load_skill',
    "Load a plugin skill's instructions by id (the ids are listed in the system prompt), then follow them.",
    { id: { type: 'string' } },
    ['id'],
    async (args) => {
      const s = skills.find((k) => k.id === args.id || k.localId === args.id || k.title === args.id);
      return s ? ok(`## Skill: ${s.title}\n${s.description}\n\n${s.content}`) : fail(`No skill "${args.id}".`);
    }
  );
}

// --- the user's own view -----------------------------------------------------
// The Grafana LLM app's tools act as its service account (limited to the
// user's permissions): its user_info describes the service account, and its
// list_snapshots lists only snapshots that account made (none). These answer
// as the signed-in user instead.

function identityTools(): ClientTool[] {
  return [
    tool(
      'user_info',
      'Who the signed-in user is: login, name, email, organization and role, Grafana server admin or not.',
      {},
      [],
      async () => {
        const u = config.bootData.user;
        return ok(
          JSON.stringify({
            login: u.login,
            name: u.name,
            email: u.email,
            orgName: u.orgName,
            orgRole: u.orgRole,
            isGrafanaAdmin: u.isGrafanaAdmin,
            timezone: u.timezone,
          })
        );
      }
    ),
    tool(
      'list_snapshots',
      'List dashboard snapshots the user can see (name, key, creation and expiry). Read one with get_snapshot and its key.',
      { query: { type: 'string', description: 'Filter by name.' }, limit: { type: 'number' } },
      [],
      async (args) => {
        const params = new URLSearchParams({ limit: String(Number(args.limit) || 50) });
        if (typeof args.query === 'string' && args.query) {
          params.set('query', args.query);
        }
        const res = await fetch(grafanaPath(`/api/dashboard/snapshots?${params}`), { credentials: 'same-origin' });
        if (!res.ok) {
          return fail(`Grafana answered ${res.status} listing snapshots.`);
        }
        const list = (await res.json()) as Array<Record<string, unknown>>;
        return ok(
          JSON.stringify(
            list.map(({ name, key, created, expires, external, externalUrl }) => ({
              name,
              key,
              created,
              expires,
              ...(external ? { externalUrl } : {}),
            }))
          )
        );
      }
    ),
  ];
}

function grafanaThingTools(env: ClientToolEnv): ClientTool[] {
  const typeOf = env.datasourceTypeOf ?? (() => undefined);
  return [
    getCurrentTool(env.mutationApi),
    ...(env.mutationApi ? dashboardTools(env.mutationApi, typeOf) : []),
    ...alertRuleTools(),
    ...contactPointTools(),
    ...silenceTools(),
    ...otherTools(typeOf),
    ...identityTools(),
  ];
}
