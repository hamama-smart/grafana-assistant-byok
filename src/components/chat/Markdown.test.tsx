import { config } from '@grafana/runtime';
import { renderMarkdown, textUtil } from '@grafana/data';
import { datasourceFor, decorate, directionOf, splitComponents, taskLists } from './Markdown';

const classes = { table: 't', code: 'c', codeHeader: 'h', codeButton: 'b' };
const dom = (html: string) => new DOMParser().parseFromString(decorate(html, classes), 'text/html').body;
const md = (text: string) => dom(textUtil.sanitize(renderMarkdown(taskLists(text))));

describe('decorate', () => {
  it.each([
    '<img src="https://evil.example/p?d=secret" alt="x">',
    '<img src="//evil.example/p">',
    '<img src="/api/datasources/proxy/1/x">',
    '<img src="/public/../api/x">',
    '<div style="background:url(https://evil.example/p)">x</div>',
    '<video src="https://evil.example/v" autoplay poster="https://evil.example/p"></video>',
    '<audio src="https://evil.example/a" autoplay></audio>',
    '<picture><source srcset="https://evil.example/p"></picture>',
    '<iframe src="https://evil.example"></iframe>',
  ])('loads nothing by itself: %s', (html) => {
    const body = dom(html);
    expect(body.querySelector('img, video, audio, source, iframe, [style]')).toBeNull();
  });

  it("keeps Grafana's own rendered images", () => {
    expect(dom('<img src="/render/d-solo/u1?panelId=2">').querySelector('img')).not.toBeNull();
    expect(dom('<img src="data:image/png;base64,AA==">').querySelector('img')).not.toBeNull();
  });

  it('opens other sites in a new tab and Grafana pages in this one', () => {
    const [out, own] = md('[docs](https://grafana.com/docs) and [board](/d/u1)').querySelectorAll('a');
    expect(out.getAttribute('target')).toBe('_blank');
    expect(out.getAttribute('rel')).toContain('noopener');
    expect(own.getAttribute('target')).toBeNull();
  });

  it('gives code blocks a header and no empty last line', () => {
    const body = md('```yaml\na: 1\n```');
    expect(body.querySelector('.h span')?.textContent).toBe('yaml');
    expect(body.querySelector('[data-copy-code]')).not.toBeNull();
    expect(body.querySelector('pre code')?.textContent).toBe('a: 1');
  });

  it('shows which tasks are done, but not in code', () => {
    expect(md('- [x] one\n- [ ] two').textContent).toMatch(/☑ one[\s\S]*☐ two/);
    expect(taskLists('```\n- [x] one\n```')).toContain('[x]');
  });

  it('finds the direction of each block', () => {
    const body = md('הזיכרון `process_resident_memory_bytes` יציב\n\n- אחת\n- שתיים\n\n> English quote');
    expect(body.querySelector('ul')?.getAttribute('dir')).toBe('rtl');
    expect(body.querySelector('blockquote')?.getAttribute('dir')).toBe('ltr');
    expect(directionOf(body.querySelector('p')!)).toBe('rtl');
  });
});

describe('datasourceFor', () => {
  const before = config.datasources;
  beforeAll(() => {
    config.datasources = {
      a: { uid: 'a', type: 'prometheus' },
      b: { uid: 'b', type: 'prometheus', isDefault: true },
      l: { uid: 'l', type: 'loki' },
    } as never;
  });
  afterAll(() => {
    config.datasources = before;
  });
  it('prefers the one the answer queried, then the default', () => {
    expect(datasourceFor('promql', 'l a')).toBe('a');
    expect(datasourceFor('promql', 'l')).toBe('b');
    expect(datasourceFor('traceql')).toBeUndefined();
    expect(datasourceFor('yaml')).toBeUndefined();
  });
});

describe('splitComponents', () => {
  it('leaves tags in code blocks alone', () => {
    const names = new Set(['x_Card']);
    expect(splitComponents('a <x_Card id="1"/> b', names)).toHaveLength(3);
    expect(splitComponents('```\n<x_Card id="1"/>\n```', names)).toHaveLength(1);
  });
});
