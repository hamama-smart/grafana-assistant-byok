import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { css, cx } from '@emotion/css';
import { AppEvents, GrafanaTheme2, useRestrictedGrafanaApis } from '@grafana/data';
import { getAppEvents, locationService } from '@grafana/runtime';
import { Alert, Button, Dropdown, Icon, IconButton, LinkButton, Menu, useStyles2 } from '@grafana/ui';
import { contextIcon, contextLabel } from '../../assistant/context';
import { DISPLAY_NAME, PLUGIN_BASE_URL, PLUGIN_ID } from '../../constants';
import { chipOf } from '../../sdk/contextItems';
import { findSkill, starterFits } from '../../sdk/extensions';
import type { OpenRequest } from '../../state/chatStore';
import { testIds } from '../testIds';
import { UsageNotice, limitReached, useOwnUsage } from '../usage/OwnUsage';
import { Chip, Composer, Option } from './Composer';
import { ContextMeter } from './ContextMeter';
import { SummaryDivider } from './SummaryDivider';
import { HistoryList } from './HistoryList';
import { ExchangeActions, ExchangeView } from './Messages';
import { SettingsPanel } from './SettingsPanel';
import { useAssistant } from './useAssistant';
import { useFitHeight, useFloatingBox } from './useFitHeight';
import { Welcome } from './Welcome';

/** The current Grafana route's path, kept up to date. */
function usePathname(): string {
  const [pathname, setPathname] = useState(() => locationService.getLocation().pathname);
  useEffect(() => {
    const sub = locationService.getLocationObservable().subscribe((l) => setPathname(l.pathname));
    return () => sub.unsubscribe();
  }, []);
  return pathname;
}

interface ExtensionSidebarApi {
  canFloat(): boolean;
  setPresentation(p: 'docked' | 'floating'): void;
}

interface Props {
  variant: 'sidebar' | 'page';
  /** A request to open the assistant (sidebar props from openAssistant). */
  request?: OpenRequest;
  /** Sidebar layout from core. */
  presentation?: 'docked' | 'floating';
}

const BUILT_IN_MODES: Option[] = [
  { value: 'assistant', label: 'Assistant', description: 'Questions, data and navigation' },
  { value: 'dashboarding', label: 'Dashboarding', description: 'Build and change dashboards' },
  { value: 'investigation', label: 'Investigation', description: 'Dig into a problem step by step' },
];

const EFFORT_LABELS: Record<string, { label: string; description: string }> = {
  none: { label: 'Off', description: 'No reasoning: fastest' },
  low: { label: 'Low', description: 'A little reasoning' },
  medium: { label: 'Medium', description: 'More reasoning for harder questions' },
  high: { label: 'High', description: 'Most reasoning: slowest, best for investigations' },
};

export function ChatView({ variant, request, presentation }: Props) {
  const styles = useStyles2(getStyles);
  const pathname = usePathname();
  const sidebar = variant === 'sidebar';
  const a = useAssistant({ trackPage: sidebar });
  const { store, state, health, ready } = a;
  const restricted = useRestrictedGrafanaApis() as { extensionSidebar?: ExtensionSidebarApi };
  const [view, setView] = useState<'chat' | 'history' | 'settings'>('chat');
  const [atBottom, setAtBottom] = useState(true);
  const input = state.input;
  const setInput = (v: string) => store.setInput(v);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const pageHeight = useFitHeight(pageRef, 16);
  const floatingBox = useFloatingBox(sidebar && presentation === 'floating');
  const stickToBottom = useRef(true);

  const busy = store.busy;
  const { usage, reload: reloadUsage } = useOwnUsage(busy);
  const blocked = limitReached(usage);
  /** The answer being written belongs to the conversation on screen. */
  const live = state.liveId === state.current.id ? state.live : null;
  const editing = state.editing?.id === state.current.id;
  const exchanges = state.current.exchanges;
  // The first exchange the model still sees verbatim (earlier ones are summarized).
  const upTo = state.current.compaction?.upTo;
  const summaryAt = upTo === undefined ? -1 : exchanges.findIndex((ex) => (ex.messagesBefore ?? 0) >= upTo);

  // If the tab writing this answer dies, nothing tells us; look again now and then.
  const unfinished = !live && Boolean(exchanges[exchanges.length - 1]?.pending);
  const [, lookAgain] = useState(0);
  useEffect(() => {
    if (unfinished) {
      const timer = setInterval(() => lookAgain((n) => n + 1), 10000);
      return () => clearInterval(timer);
    }
    return undefined;
  }, [unfinished]);

  // Requests from openAssistant()/toggleAssistant() anywhere in Grafana. The
  // sidebar remounts this view per request (key), so it starts on the chat.
  const requestId = request?.requestId;
  useEffect(() => {
    if (request && ready) {
      a.open(request);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handle each request once, when ready
  }, [requestId, ready]);

  // Follow new content only while the user is at the bottom; another
  // conversation (or coming back from the history) starts at its end.
  const shown = useRef('');
  const currentId = state.current.id;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const showing = `${currentId} ${view}`;
    if (shown.current !== showing) {
      shown.current = showing;
      stickToBottom.current = view === 'chat';
      setAtBottom(true);
    }
    if (el && stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [live, exchanges.length, currentId, view]);

  // Charts and images grow after they appear.
  const threadRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const thread = threadRef.current;
    if (!thread || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (el && stickToBottom.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    observer.observe(thread);
    return () => observer.disconnect();
  }, [view]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) {
      const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      stickToBottom.current = bottom;
      setAtBottom(bottom);
    }
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      stickToBottom.current = true;
    }
  };

  const { send } = a;
  /** From the composer, or a suggestion on the welcome screen. */
  const submit = (text: string, typed: boolean) => {
    if (!text.trim() || busy || !ready || blocked) {
      return;
    }
    stickToBottom.current = true;
    send(text, { retry: typed && editing, typed });
    setView('chat');
  };

  const actions: ExchangeActions = useMemo(
    () => ({
      retry: () => {
        const last = store.getState().current.exchanges.at(-1);
        if (last) {
          stickToBottom.current = true;
          send(last.user, { retry: true });
        }
      },
      proceed: () => {
        stickToBottom.current = true;
        send('Continue');
      },
      edit: () => store.startEdit(),
      showVersion: (i) => store.showVersion(i),
    }),
    [send, store]
  );

  const newChat = useCallback(() => {
    store.newChat();
    store.focus();
    setView('chat');
  }, [store]);

  // Read out what happened, not every word as it streams.
  const lastExchange = exchanges[exchanges.length - 1];
  const announcement = live
    ? (state.notice ?? 'Working')
    : lastExchange?.error
      ? lastExchange.error
      : lastExchange && !lastExchange.pending
        ? 'Answer ready'
        : '';

  const modes: Option[] = useMemo(
    () => [
      ...BUILT_IN_MODES,
      ...a.extensions.modes.map((m) => ({ value: m.modeId, label: m.label, description: m.description })),
    ],
    [a.extensions.modes]
  );
  const modelInfo = a.config?.models.find((m) => m.id === state.model);
  const efforts: Option[] = modelInfo?.reasoning
    ? (a.config?.efforts ?? []).map((e) => ({
        value: e,
        label: EFFORT_LABELS[e]?.label ?? e,
        description: EFFORT_LABELS[e]?.description,
      }))
    : [];

  const skillInfo = findSkill(a.extensions.skills, state.skill);
  const skillFound = Boolean(skillInfo);
  const chips: Chip[] = [
    ...(state.context && !editing
      ? [
          {
            id: 'page',
            label: contextLabel(state.context),
            icon: contextIcon(state.context),
            title: sidebar ? 'This page is attached as context' : 'The page you came from is attached as context',
            onRemove: () => store.dismissContext(),
          },
        ]
      : []),
    ...(state.attachScreen && !editing
      ? [
          {
            id: 'screen',
            label: 'What’s on screen',
            icon: 'eye',
            title: 'The page as it is now, with unsaved changes, goes with every message',
            onRemove: () => store.setAttachScreen(false),
          },
        ]
      : []),
    ...state.attached.map((item) => {
      const c = chipOf(item);
      return { ...c, onRemove: () => store.detach(c.id) };
    }),
    ...(state.skill
      ? [
          {
            id: 'skill',
            label: skillInfo ? `/${skillInfo.localId ?? skillInfo.title}` : `/${state.skill} (not found)`,
            icon: skillFound ? 'book-open' : 'exclamation-triangle',
            title: skillFound
              ? `Skill “${skillInfo!.title}”: ${skillInfo!.description}`
              : 'No installed plugin provides this skill, so it adds nothing. Remove it or send without it.',
            onRemove: () => store.setSkill(undefined),
          },
        ]
      : []),
  ];

  const warnings = (
    <>
      {health.state === 'error' && (
        <Alert title="The assistant is not available" severity="warning" className={styles.alert}>
          <div className={styles.warning}>
            {health.message}
            {health.setup && a.config?.isAdmin ? (
              <LinkButton size="sm" icon="cog" href={`/plugins/${PLUGIN_ID}`}>
                Open configuration
              </LinkButton>
            ) : (
              <Button size="sm" variant="secondary" icon="sync" onClick={a.reload}>
                Try again
              </Button>
            )}
          </div>
        </Alert>
      )}
      {store.isUnsaved(state.current.id) && (
        <Alert title="This conversation isn’t saved" severity="warning" className={styles.alert}>
          Your browser’s storage is full, so it will be gone when you close this page. Delete older conversations to
          make room.
        </Alert>
      )}
      {health.state === 'ok' && !a.mcpEnabled && (
        <Alert title="Grafana tools are unavailable" severity="info" className={styles.alert}>
          {a.mcpError?.message ??
            'The Grafana LLM plugin’s MCP server is off, so I can only answer from what you tell me.'}
          {a.reconnect && (
            <div className={styles.warning}>
              <Button size="sm" variant="secondary" icon="sync" onClick={a.reconnect}>
                Try again
              </Button>
            </div>
          )}
        </Alert>
      )}
    </>
  );

  const conversation = (
    <div className={styles.thread} ref={threadRef}>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      {exchanges.length === 0 ? (
        <Welcome
          userName={a.userName}
          context={state.context}
          questions={a.questions}
          starters={a.extensions.starters.filter((st) => starterFits(st, pathname))}
          onPick={(text, context) => {
            if (context?.length) {
              store.attach(context);
            }
            submit(text, false);
          }}
          disabled={!ready || busy || blocked}
          compact={sidebar}
        />
      ) : (
        exchanges.map((ex, i) => (
          <React.Fragment key={`${state.current.id}-${i}`}>
            {i === summaryAt && state.current.compaction && (
              <SummaryDivider summary={state.current.compaction.summary} />
            )}
            <ExchangeView
              exchange={ex}
              live={i === exchanges.length - 1 ? live : null}
              notice={i === exchanges.length - 1 ? state.notice : null}
              isLast={i === exchanges.length - 1}
              elsewhere={Boolean(ex.pending) && i === exchanges.length - 1 && store.answeredElsewhere(state.current.id)}
              busy={busy}
              isAdmin={a.config?.isAdmin}
              actions={actions}
              modelLabel={a.config?.models.find((m) => m.id === ex.model)?.label}
              components={a.components as Record<string, React.ComponentType<Record<string, unknown>>>}
            />
          </React.Fragment>
        ))
      )}
    </div>
  );

  const composer = (
    <>
      <UsageNotice usage={usage} onCheck={reloadUsage} />
      <Composer
        value={input}
        onChange={setInput}
        onSend={() => submit(input, true)}
        onStop={() => store.stop()}
        busy={busy}
        disabled={health.state === 'error' || (blocked && !busy)}
        disabledText={health.state !== 'error' && blocked ? 'You can’t send messages right now' : undefined}
        waiting={!ready}
        editing={editing}
        onCancelEdit={() => store.cancelEdit()}
        onEditLast={exchanges.length ? () => store.startEdit() : undefined}
        chips={chips}
        modes={modes}
        mode={state.mode}
        onModeChange={(m) => store.setMode(m)}
        models={a.config?.models}
        defaultModel={a.config?.defaultModel}
        onModelsOpen={a.loadModels}
        modelsLoading={a.modelsLoading}
        modelsError={a.modelsError}
        model={state.model}
        onModelChange={a.setModel}
        efforts={efforts}
        effort={state.effort}
        onEffortChange={a.setEffort}
        extraActions={
          <IconButton
            name={state.attachScreen ? 'eye' : 'eye-slash'}
            size="sm"
            variant={state.attachScreen ? 'primary' : 'secondary'}
            tooltip={
              state.attachScreen
                ? "Attaching what's on screen to each message (dashboard JSON, form values). Click to stop."
                : "Attach what's on screen to each message (the assistant can also read it itself)"
            }
            aria-pressed={state.attachScreen}
            onClick={() => store.setAttachScreen(!state.attachScreen)}
          />
        }
        status={
          a.contextInfo && (
            <ContextMeter
              info={a.contextInfo}
              onSizeChange={a.setContextSize}
              onCompact={() =>
                void a.compactNow().then((ok) =>
                  getAppEvents().publish({
                    type: ok ? AppEvents.alertSuccess.name : AppEvents.alertWarning.name,
                    payload: [ok ? 'Older messages were summarized' : 'The conversation could not be summarized'],
                  })
                )
              }
              disabled={busy}
            />
          )
        }
        placeholder={
          state.compacting
            ? 'Summarizing older messages…'
            : busy && !live
              ? 'Answering in another conversation…'
              : undefined
        }
        autoFocus={sidebar}
        focusRequest={state.focusTick}
      />
    </>
  );

  const history = (
    <HistoryList
      conversations={state.conversations}
      currentId={state.current.id}
      runningId={state.liveId}
      onSelect={(id) => {
        store.select(id);
        setView('chat');
      }}
      onRename={(id, title) => store.rename(id, title)}
      onDelete={(id) => {
        const removed = store.remove(id);
        return removed && (() => store.restore(removed));
      }}
    />
  );

  const settings = (
    <SettingsPanel
      userRules={a.userRules}
      onSaveUserRules={a.saveUserRules}
      orgRules={a.config?.orgRules ?? []}
      isAdmin={Boolean(a.config?.isAdmin)}
      onOrgRulesSaved={a.reload}
      usage={usage}
    />
  );

  const scrollButton = !atBottom && view === 'chat' && exchanges.length > 0 && (
    <button
      type="button"
      className={styles.scrollButton}
      onClick={scrollToBottom}
      aria-label="Scroll to the latest message"
    >
      <Icon name="arrow-down" />
    </button>
  );

  if (sidebar) {
    const floating = presentation === 'floating';
    const canFloat = restricted.extensionSidebar?.canFloat?.() ?? false;
    return (
      <div
        className={cx(styles.sidebar, floating && styles.floating)}
        style={floatingBox}
        data-testid={testIds.chat.container}
      >
        <div className={styles.header} data-extension-floating-drag-handle="">
          <Icon name="ai-sparkle" className={styles.headerIcon} />
          <div className={styles.headerTitle}>
            <span>{DISPLAY_NAME}</span>
            {view === 'chat' && state.current.title && (
              <span className={styles.headerSub} dir="auto">
                {state.current.title}
              </span>
            )}
          </div>
          <IconButton
            name="history"
            tooltip="Conversations"
            onClick={() => setView(view === 'history' ? 'chat' : 'history')}
            className={cx(view === 'history' && styles.activeButton)}
          />
          <IconButton name="plus" tooltip="New conversation" onClick={newChat} data-testid={testIds.chat.newChat} />
          <Dropdown
            placement="bottom-end"
            overlay={
              <Menu>
                <Menu.Item
                  icon="cog"
                  label={view === 'settings' ? 'Back to the conversation' : 'Rules and usage'}
                  onClick={() => setView(view === 'settings' ? 'chat' : 'settings')}
                />
                {canFloat && (
                  <Menu.Item
                    icon={floating ? 'gf-layout-simple' : 'external-link-alt'}
                    label={floating ? 'Dock to the side' : 'Pop out'}
                    onClick={() => restricted.extensionSidebar?.setPresentation(floating ? 'docked' : 'floating')}
                  />
                )}
                <Menu.Item
                  icon="expand-arrows"
                  label="Open full page"
                  onClick={() => {
                    locationService.push(`${PLUGIN_BASE_URL}/chat`);
                    getAppEvents().publish({ type: 'close-extension-sidebar', payload: undefined });
                  }}
                />
              </Menu>
            }
          >
            <IconButton name="ellipsis-v" tooltip="More" />
          </Dropdown>
          <IconButton
            name="times"
            tooltip="Close"
            onClick={() => getAppEvents().publish({ type: 'close-extension-sidebar', payload: undefined })}
          />
        </div>
        {view === 'history' ? (
          <div className={styles.pane}>{history}</div>
        ) : view === 'settings' ? (
          <div className={styles.pane}>
            <Button icon="arrow-left" size="sm" variant="secondary" fill="text" onClick={() => setView('chat')}>
              Back
            </Button>
            {settings}
          </div>
        ) : (
          <div className={styles.scrollWrap}>
            <div ref={scrollRef} className={styles.scroll} onScroll={onScroll}>
              {warnings}
              {conversation}
            </div>
            {scrollButton}
          </div>
        )}
        <div className={styles.composerSidebar}>{composer}</div>
      </div>
    );
  }

  return (
    <div ref={pageRef} className={styles.page} style={{ height: pageHeight }} data-testid={testIds.chat.container}>
      {/* Narrow screens: the conversation list is a view of its own, opened from here. */}
      <div className={styles.narrowBar}>
        <Button
          icon="history"
          variant="secondary"
          fill={view === 'history' ? 'solid' : 'outline'}
          size="sm"
          onClick={() => setView(view === 'history' ? 'chat' : 'history')}
        >
          Conversations
        </Button>
        <Button icon="plus" variant="secondary" fill="outline" size="sm" onClick={newChat}>
          New
        </Button>
        <IconButton
          name="cog"
          tooltip="Rules and usage"
          onClick={() => setView(view === 'settings' ? 'chat' : 'settings')}
          className={cx(view === 'settings' && styles.activeButton)}
        />
      </div>
      <aside className={cx(styles.pageHistory, view !== 'history' && styles.narrowHidden)}>
        <div className={styles.newChat}>
          <Button icon="plus" variant="secondary" fullWidth onClick={newChat} data-testid={testIds.chat.newChat}>
            New conversation
          </Button>
        </div>
        <div className={styles.pageHistoryList}>{history}</div>
        <Button
          icon="cog"
          variant="secondary"
          fill="text"
          onClick={() => setView(view === 'settings' ? 'chat' : 'settings')}
        >
          Rules and usage
        </Button>
      </aside>
      <section className={cx(styles.pageMain, view === 'history' && styles.narrowHidden)}>
        <div className={styles.scrollWrap}>
          <div ref={scrollRef} className={styles.scroll} onScroll={onScroll}>
            <div className={styles.column}>
              {warnings}
              {view === 'settings' ? settings : conversation}
            </div>
          </div>
          {scrollButton}
        </div>
        <div className={styles.composerPage}>
          <div className={styles.column}>{composer}</div>
        </div>
      </section>
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  sidebar: css({
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    background: theme.colors.background.primary,
  }),
  floating: css({
    borderRadius: 'var(--extension-sidebar-floating-radius, 10px)',
    border: `1px solid ${theme.colors.border.medium}`,
    boxShadow: theme.shadows.z3,
    overflow: 'hidden',
  }),
  header: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(0.25),
    padding: theme.spacing(1, 1, 1, 1.5),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
    flexShrink: 0,
  }),
  headerIcon: css({ color: theme.colors.primary.text, flexShrink: 0, marginInlineEnd: theme.spacing(0.75) }),
  headerTitle: css({
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    fontWeight: theme.typography.fontWeightMedium,
    lineHeight: 1.3,
    // One line each, even in a phone's narrow floating window.
    '& > span': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  }),
  headerSub: css({
    fontSize: theme.typography.bodySmall.fontSize,
    fontWeight: theme.typography.fontWeightRegular,
    color: theme.colors.text.secondary,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  activeButton: css({ color: theme.colors.primary.text }),
  pane: css({ flex: 1, minHeight: 0, overflowY: 'auto', padding: theme.spacing(1.5) }),
  scrollWrap: css({ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }),
  scroll: css({ flex: 1, minHeight: 0, overflowY: 'auto', padding: theme.spacing(2) }),
  scrollButton: css({
    position: 'absolute',
    left: '50%',
    bottom: theme.spacing(1.5),
    transform: 'translateX(-50%)',
    width: 32,
    height: 32,
    borderRadius: '50%',
    border: `1px solid ${theme.colors.border.medium}`,
    background: theme.colors.background.elevated,
    color: theme.colors.text.primary,
    boxShadow: theme.shadows.z2,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  }),
  composerSidebar: css({ padding: theme.spacing(1, 1.5, 1.5), flexShrink: 0 }),
  thread: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(3), minHeight: '100%' }),
  alert: css({ marginBottom: theme.spacing(2) }),
  page: css({
    display: 'flex',
    gap: theme.spacing(2),
    height: 'calc(100vh - 170px)',
    [theme.breakpoints.down('md')]: { flexDirection: 'column', gap: theme.spacing(1) },
  }),
  pageHistory: css({
    width: 260,
    flexShrink: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    paddingInlineEnd: theme.spacing(2),
    borderInlineEnd: `1px solid ${theme.colors.border.weak}`,
    [theme.breakpoints.down('md')]: {
      width: '100%',
      flex: 1,
      minHeight: 0,
      paddingInlineEnd: 0,
      borderInlineEnd: 'none',
      // The bar above has New conversation.
      '& > div:first-child': { display: 'none' },
    },
  }),
  narrowBar: css({
    display: 'none',
    [theme.breakpoints.down('md')]: { display: 'flex', alignItems: 'center', gap: theme.spacing(1), flexShrink: 0 },
  }),
  narrowHidden: css({ [theme.breakpoints.down('md')]: { display: 'none' } }),
  newChat: css({ display: 'flex' }),
  pageHistoryList: css({ flex: 1, minHeight: 0, overflowY: 'auto' }),
  pageMain: css({ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }),
  column: css({
    width: '100%',
    maxWidth: 820,
    margin: '0 auto',
    display: 'flex',
    flexDirection: 'column',
    minHeight: '100%',
  }),
  composerPage: css({
    flexShrink: 0,
    padding: theme.spacing(1, 2, 0),
    '& > div': { minHeight: 0 },
    [theme.breakpoints.down('md')]: { paddingInline: 0 },
  }),
  warning: css({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(1),
  }),
});
