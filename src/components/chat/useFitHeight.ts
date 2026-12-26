import { RefObject, useLayoutEffect, useState } from 'react';

const MIN_HEIGHT = 240;

/** The part of the window that can be seen: without the on-screen keyboard and the browser's bars. */
function visible(): { height: number; hidden: number } {
  const vv = window.visualViewport;
  // Pinch zoom also shrinks the visual viewport; the layout must not follow it.
  if (!vv || vv.scale > 1.01) {
    return { height: window.innerHeight, hidden: 0 };
  }
  return { height: vv.height, hidden: Math.max(0, window.innerHeight - vv.height) };
}

/**
 * The height (px) from the top of an element to the bottom of the visible
 * window, so the composer stays in view on any screen, also above a phone's keyboard.
 */
export function useFitHeight(ref: RefObject<HTMLElement | null>, bottomGap: number): number | undefined {
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    const measure = () => {
      const el = ref.current;
      if (el) {
        const top = el.getBoundingClientRect().top + window.scrollY;
        setHeight(Math.max(MIN_HEIGHT, Math.floor(visible().height - top - bottomGap)));
      }
    };
    measure();
    // Banners above the page come and go, and move it.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(document.body);
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [ref, bottomGap]);
  return height;
}

/** Size of the floating window: Grafana anchors it to the bottom right and leaves the height to us. */
export function useFloatingBox(enabled: boolean): { height: number; marginBottom: number } | undefined {
  const [box, setBox] = useState<{ height: number; marginBottom: number }>();
  useLayoutEffect(() => {
    if (!enabled) {
      return;
    }
    const measure = () => {
      const { height, hidden } = visible();
      setBox({ height: Math.max(MIN_HEIGHT, Math.min(720, Math.floor(height - 32))), marginBottom: hidden });
    };
    measure();
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [enabled]);
  return enabled ? box : undefined;
}
