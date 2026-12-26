import React, { createContext, useContext, useMemo } from 'react';
import { css } from '@emotion/css';
import { GrafanaTheme2, locationUtil, renderMarkdown, textUtil } from '@grafana/data';
import { config } from '@grafana/runtime';
import { ErrorBoundary, useStyles2 } from '@grafana/ui';
import { goTo } from '../../assistant/clientTools';
import { copyText } from './clipboard';

/** Inline code in a table cell longer than this (a whole query) may wrap; shorter (IDs, units) stays on one line. */
const LONG_CELL_CODE = 24;

/** Query languages that can be opened in Explore, with the data source types that run them. */
const EXPLORE: Record<string, string> = { promql: 'prometheus', logql: 'loki', traceql: 'tempo' };

/** UIDs of the data sources an answer queried, the last one first (joined with spaces, so memoized text stays put). */
export const QueriedDatasources = createContext('');

/** The data source to run a query with: the one this answer used, the default one of that type, else the first. */
export function datasourceFor(language: string, queried = ''): string | undefined {
  const type = EXPLORE[language];
  const all = Object.values(config.datasources ?? {}).filter((d) => type && d.type === type && d.uid);
  const used = queried.split(' ').find((uid) => all.some((d) => d.uid === uid));
  return used ?? (all.find((d) => d.isDefault) ?? all[0])?.uid;
}

/** Grafana's own pictures. Any other address of this server could be a query or a redirect. */
const OWN_IMAGE = /^\/(public|render|avatar)\/(?!.*\.\.)/;

function exploreQuery(language: string, uid: string, code: string): string {
  const query = { refId: 'A', datasource: { uid }, ...(language === 'traceql' ? { query: code } : { expr: code }) };
  const pane = { datasource: uid, queries: [query], range: { from: 'now-1h', to: 'now' } };
  return `/explore?schemaVersion=1&orgId=${config.bootData.user.orgId}&panes=${encodeURIComponent(JSON.stringify({ a: pane }))}`;
}

/** Turns `- [x]` items into a visible box: the sanitizer drops checkboxes. Code blocks stay as they are. */
export function taskLists(text: string): string {
  let fenced = false;
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
      }
      return fenced
        ? line
        : line.replace(
            /^(\s*(?:[-*+]|\d+\.)\s+)\[([ xX])\]\s/,
            (_, item, mark) => `${item}${mark === ' ' ? '☐' : '☑'} `
          );
    })
    .join('\n');
}

/** The direction most of an element's text runs in; code doesn't count. */
export function directionOf(el: Element): 'rtl' | 'ltr' {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('code, pre').forEach((c) => c.remove());
  const text = copy.textContent ?? '';
  const rtl = text.match(/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/g)?.length ?? 0;
  const ltr = text.match(/[A-Za-z\u00C0-\u024F\u0370-\u052F]/g)?.length ?? 0;
  return rtl > ltr ? 'rtl' : 'ltr';
}

function button(doc: Document, className: string, attribute: string, label: string, value = '') {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = className;
  b.setAttribute(attribute, value);
  b.textContent = label;
  return b;
}

/**
 * Works on the sanitized HTML before it reaches the page: a scroll wrapper for
 * tables, a header with the language and buttons for code blocks, text
 * direction per paragraph, and no way for an answer to load anything from
 * other sites by itself.
 */
export function decorate(
  html: string,
  classes: { table: string; code: string; codeHeader: string; codeButton: string }
): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const { body } = doc;
  // An image is fetched as soon as it's shown. Its address could carry data out
  // (a prompt injection in a dashboard or log line), so other sites' images become links.
  body.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') ?? '';
    let own = src.startsWith('data:image/');
    try {
      const url = new URL(src, window.location.href);
      own ||= url.origin === window.location.origin && OWN_IMAGE.test(locationUtil.stripBaseFromUrl(url.pathname));
    } catch {
      // not a URL
    }
    if (!own) {
      const link = doc.createElement('a');
      link.href = src;
      link.textContent = img.getAttribute('alt') ? `${img.getAttribute('alt')} (${src})` : src;
      img.replaceWith(link);
    } else {
      img.setAttribute('loading', 'lazy');
    }
  });
  body
    .querySelectorAll('picture source, source, track, video, audio, iframe, object, embed')
    .forEach((el) => el.remove());
  body.querySelectorAll('[style]').forEach((el) => el.removeAttribute('style'));
  body.querySelectorAll('a[href]').forEach((a) => {
    try {
      if (new URL(a.getAttribute('href')!, window.location.href).origin !== window.location.origin) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    } catch {
      a.removeAttribute('href');
    }
  });
  // Hebrew, Arabic and English mix: each paragraph finds its own direction. Containers
  // get theirs from all their text, so bullets, quote bars and columns are on the right side.
  body.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, td, th').forEach((el) => {
    el.setAttribute('dir', el.querySelector('p, ul, ol, blockquote') ? directionOf(el) : 'auto');
  });
  body.querySelectorAll('ul, ol, table, blockquote').forEach((el) => el.setAttribute('dir', directionOf(el)));
  body.querySelectorAll('table').forEach((table) => {
    const wrap = doc.createElement('div');
    wrap.className = classes.table;
    wrap.tabIndex = 0;
    table.replaceWith(wrap);
    wrap.appendChild(table);
  });
  body.querySelectorAll('td code').forEach((code) => {
    if ((code.textContent ?? '').length > LONG_CELL_CODE) {
      code.setAttribute('data-long', '');
    }
  });
  body.querySelectorAll('pre').forEach((pre) => {
    const language =
      pre
        .querySelector('code')
        ?.className.match(/language-([\w+#.-]+)/)?.[1]
        ?.toLowerCase() ?? '';
    // The newline before the closing fence would show as an empty line.
    const code = pre.querySelector('code') ?? pre;
    if (code.lastChild?.nodeType === Node.TEXT_NODE) {
      code.lastChild.textContent = (code.lastChild.textContent ?? '').replace(/\n+$/, '');
    }
    const wrap = doc.createElement('div');
    wrap.className = classes.code;
    const header = doc.createElement('div');
    header.className = classes.codeHeader;
    const name = doc.createElement('span');
    name.textContent = language;
    header.appendChild(name);
    if (datasourceFor(language)) {
      header.appendChild(button(doc, classes.codeButton, 'data-explore-code', 'Open in Explore', language));
    }
    header.appendChild(button(doc, classes.codeButton, 'data-copy-code', 'Copy'));
    pre.replaceWith(wrap);
    wrap.append(header, pre);
  });
  return body.innerHTML;
}

type ComponentMap = Record<string, React.ComponentType<Record<string, unknown>>>;

const TAG =
  /<([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)((?:\s+[A-Za-z_][A-Za-z0-9_-]*=(?:"[^"]*"|'[^']*'|\{[^}]*\}))*)\s*\/>/g;
const ATTR = /([A-Za-z_][A-Za-z0-9_-]*)=(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g;

function parseAttrs(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const m of raw.matchAll(ATTR)) {
    const [, name, dq, sq, expr] = m;
    if (expr !== undefined) {
      try {
        out[name] = JSON.parse(expr);
      } catch {
        out[name] = expr;
      }
    } else {
      out[name] = dq ?? sq ?? '';
    }
  }
  return out;
}

/** Splits text into Markdown and registered component tags (<namespace_Component prop="..."/>). */
export function splitComponents(
  text: string,
  names: Set<string>
): Array<{ md: string } | { name: string; props: Record<string, unknown> }> {
  if (names.size === 0) {
    return [{ md: text }];
  }
  const parts: Array<{ md: string } | { name: string; props: Record<string, unknown> }> = [];
  let last = 0;
  for (const m of text.matchAll(TAG)) {
    // Inside a code block it's an example, not a widget.
    const fences = text.slice(0, m.index).match(/^\s*(```|~~~)/gm)?.length ?? 0;
    if (!names.has(m[1]) || fences % 2 === 1) {
      continue;
    }
    parts.push({ md: text.slice(last, m.index) });
    parts.push({ name: m[1], props: parseAttrs(m[2] ?? '') });
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push({ md: text.slice(last) });
  return parts.filter((p) => !('md' in p) || p.md.trim());
}

/** Markdown with page-registered assistant components (SDK provideComponents) rendered in place. */
export function RichText({ text, components }: { text: string; components?: ComponentMap }) {
  const names = useMemo(() => new Set(Object.keys(components ?? {})), [components]);
  const parts = useMemo(() => splitComponents(text, names), [text, names]);
  return (
    <>
      {parts.map((p, i) => {
        if ('md' in p) {
          return <Markdown key={i} text={p.md} />;
        }
        const Component = components![p.name];
        // Another plugin's component must not take the conversation down with it.
        return (
          <ErrorBoundary key={i}>
            {({ error }) => (error ? <p>This part of the answer could not be shown.</p> : <Component {...p.props} />)}
          </ErrorBoundary>
        );
      })}
    </>
  );
}

export const Markdown = React.memo(function Markdown({ text }: { text: string }) {
  const queried = useContext(QueriedDatasources);
  const styles = useStyles2(getStyles);
  const html = useMemo(
    () =>
      decorate(textUtil.sanitize(renderMarkdown(taskLists(text))), {
        table: styles.tableWrap,
        code: styles.code,
        codeHeader: styles.codeHeader,
        codeButton: styles.codeButton,
      }),
    [text, styles]
  );

  const onClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const action = target.closest<HTMLButtonElement>('button[data-copy-code], button[data-explore-code]');
    if (action) {
      const code = action.parentElement?.nextElementSibling?.textContent ?? '';
      const language = action.getAttribute('data-explore-code');
      if (language) {
        const uid = datasourceFor(language, queried);
        if (uid) {
          goTo(exploreQuery(language, uid, code.trim()));
        }
        return;
      }
      void copyText(code.replace(/\n$/, '')).then((ok) => {
        action.textContent = ok ? 'Copied' : 'Couldn’t copy';
        setTimeout(() => (action.textContent = 'Copy'), 1500);
      });
      return;
    }
    const anchor = target.closest('a');
    if (!anchor?.href || e.metaKey || e.ctrlKey || e.shiftKey || anchor.target === '_blank') {
      return;
    }
    const url = new URL(anchor.href, window.location.href);
    const path = locationUtil.stripBaseFromUrl(url.pathname + url.search + url.hash);
    // Files and API answers aren't pages of the app; let the browser open them.
    if (url.origin === window.location.origin && !/^\/(api|apis|public|render|avatar)\//.test(path)) {
      e.preventDefault();
      goTo(path);
    }
  };

  return <div className={styles.markdown} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

const getStyles = (theme: GrafanaTheme2) => ({
  markdown: css({
    lineHeight: 1.6,
    // break-word (not anywhere) so tables don't shrink columns to one letter.
    overflowWrap: 'break-word',
    '& p': { margin: theme.spacing(0, 0, 1) },
    '& p:last-child': { marginBottom: 0 },
    '& ul, & ol': { paddingInlineStart: theme.spacing(2.5), margin: theme.spacing(0, 0, 1) },
    '& li': { marginBottom: theme.spacing(0.25) },
    '& h1, & h2, & h3, & h4': { fontSize: theme.typography.h5.fontSize, margin: theme.spacing(1.5, 0, 0.75) },
    '& code': {
      fontSize: '0.9em',
      padding: '1px 4px',
      borderRadius: theme.shape.radius.default,
      background: theme.colors.background.secondary,
      direction: 'ltr',
      unicodeBidi: 'isolate',
      // A long query or metric name in a sentence breaks instead of running off the
      // panel (Grafana's global styles keep code on one line).
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
    },
    '& pre': {
      margin: 0,
      padding: theme.spacing(0.5, 1.5, 1.25),
      background: 'none',
      border: 'none',
      overflowX: 'auto',
      direction: 'ltr',
      textAlign: 'left',
    },
    '& pre code': {
      padding: 0,
      background: 'none',
      fontSize: theme.typography.bodySmall.fontSize,
      whiteSpace: 'inherit',
      overflowWrap: 'normal',
    },
    '& a': { color: theme.colors.text.link, textDecoration: 'underline', textUnderlineOffset: 2 },
    '& img': { maxWidth: '100%', height: 'auto' },
    '& hr': { border: 'none', borderTop: `1px solid ${theme.colors.border.weak}`, margin: theme.spacing(2, 0) },
    '& table': { borderCollapse: 'collapse', minWidth: '100%', fontSize: theme.typography.bodySmall.fontSize },
    // Prose in cells wraps (break-word never splits a word, so columns keep at
    // least their longest word); headers and code stay on one line, and
    // tables wider than that scroll sideways in their wrapper.
    '& th, & td': {
      border: `1px solid ${theme.colors.border.weak}`,
      padding: theme.spacing(0.5, 1),
      textAlign: 'start',
      verticalAlign: 'top',
    },
    '& [align="right"]': { textAlign: 'end', fontVariantNumeric: 'tabular-nums' },
    '& [align="center"]': { textAlign: 'center' },
    '& th, & td code': { whiteSpace: 'nowrap' },
    // A whole query in a cell wraps instead of pushing the table off the panel.
    '& td code[data-long]': {
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
      direction: 'ltr',
      unicodeBidi: 'isolate',
    },
    '& td': { minWidth: '4em', maxWidth: '32em' },
    '& th': { background: theme.colors.background.secondary, fontWeight: theme.typography.fontWeightMedium },
    '& blockquote': {
      margin: theme.spacing(1, 0),
      paddingInlineStart: theme.spacing(1.5),
      borderInlineStart: `3px solid ${theme.colors.border.medium}`,
      color: theme.colors.text.secondary,
    },
  }),
  tableWrap: css({ overflowX: 'auto', margin: theme.spacing(1, 0) }),
  code: css({
    margin: theme.spacing(1, 0),
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.canvas,
    border: `1px solid ${theme.colors.border.weak}`,
    overflow: 'hidden',
    direction: 'ltr',
  }),
  codeHeader: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(0.5),
    padding: theme.spacing(0.5, 0.5, 0, 1.5),
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
    '& > span': { flex: 1 },
  }),
  codeButton: css({
    background: 'none',
    border: 'none',
    borderRadius: theme.shape.radius.default,
    color: 'inherit',
    padding: theme.spacing(0.25, 0.75),
    cursor: 'pointer',
    '&:hover, &:focus-visible': { color: theme.colors.text.primary, background: theme.colors.action.hover },
    '@media (pointer: coarse)': { minHeight: 36 },
  }),
});
