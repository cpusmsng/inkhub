import { useEffect, useRef } from 'react';
import { openLayers } from './Dialog';

/** Focus in a field → single-key shortcuts do not fire. */
export function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return true;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type;
    return !['checkbox', 'radio', 'button', 'submit', 'range', 'color', 'file'].includes(type);
  }
  return false;
}

export type KeyMap = Record<string, (e: KeyboardEvent) => void>;

/**
 * Global shortcuts. Keys: "mod+k" (⌘/Ctrl), "n", "/", "g d" (sequence within 1 s).
 * Except "mod+…", they do not fire in a field or while a dialog is open.
 */
export function useHotkeys(map: KeyMap, enabled = true) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    if (!enabled) return;
    let prefix: { key: string; at: number } | null = null;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const mod = e.metaKey || e.ctrlKey;
      if (mod) {
        const h = ref.current[`mod+${key}`] ?? (e.shiftKey ? ref.current[`mod+shift+${key}`] : undefined);
        if (h) {
          e.preventDefault();
          h(e);
        }
        return;
      }
      if (e.altKey || isTypingTarget(e.target) || openLayers.length > 0) return;
      if (prefix && Date.now() - prefix.at < 1000) {
        const h = ref.current[`${prefix.key} ${key}`];
        prefix = null;
        if (h) {
          e.preventDefault();
          h(e);
          return;
        }
      }
      if (Object.keys(ref.current).some((k) => k.startsWith(`${key} `))) {
        prefix = { key, at: Date.now() };
        return;
      }
      const h = ref.current[key];
      if (h) {
        e.preventDefault();
        h(e);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** "⌘K" on a Mac, "Ctrl+K" elsewhere. */
export const modKey = (k: string) => (isMac ? `⌘${k}` : `Ctrl+${k}`);
