// Which conversations are being answered right now, for the browser's other
// tabs: an unfinished answer is only "interrupted" when no tab is writing it.

const KEY = 'grafana-assistant-running';
const BEAT_MS = 5000;
/** Browsers run timers of hidden tabs once a minute. */
const STALE_MS = 90000;

type Beats = Record<string, number>;

function read(storage: Storage): Beats {
  try {
    const beats = JSON.parse(storage.getItem(KEY) ?? '{}');
    return beats && typeof beats === 'object' ? beats : {};
  } catch {
    return {};
  }
}

function write(storage: Storage, change: (beats: Beats) => void) {
  try {
    const now = Date.now();
    const beats = Object.fromEntries(Object.entries(read(storage)).filter(([, at]) => now - at < STALE_MS));
    change(beats);
    storage.setItem(KEY, JSON.stringify(beats));
  } catch {
    // storage unavailable
  }
}

/** Marks a conversation as being answered until the returned function is called or the page goes away. */
export function beat(id: () => string | undefined, storage: Storage = window.localStorage): () => void {
  let marked: string | undefined;
  const mark = () => {
    const current = id();
    write(storage, (beats) => {
      if (marked && marked !== current) {
        delete beats[marked];
      }
      if (current) {
        beats[current] = Date.now();
      }
    });
    marked = current;
  };
  const clear = () => write(storage, (beats) => marked && delete beats[marked]);
  mark();
  const timer = setInterval(mark, BEAT_MS);
  window.addEventListener('pagehide', clear);
  return () => {
    clearInterval(timer);
    window.removeEventListener('pagehide', clear);
    clear();
  };
}

export function isRunning(id: string, storage: Storage = window.localStorage): boolean {
  const at = read(storage)[id];
  return at !== undefined && Date.now() - at < STALE_MS;
}
