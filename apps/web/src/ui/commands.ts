import { useEffect, useSyncExternalStore, type ReactNode } from 'react';

/**
 * Action registry for the command palette (⌘K). Screens add their commands via
 * `useCommands` (valid while the screen is shown).
 */
export type CommandGroup = 'Actions' | 'Pages' | 'Settings';

export interface Command {
  id: string;
  group: CommandGroup;
  label: string;
  /** extra search words (no need for variants without diacritics, it is normalized) */
  keywords?: string;
  icon?: ReactNode;
  shortcut?: string;
  hint?: string;
  run: () => void;
}

const sources = new Map<string, Command[]>();
const listeners = new Set<() => void>();
let snapshot: Command[] = [];

function emit() {
  snapshot = [...sources.values()].flat();
  for (const l of listeners) l();
}

export function setCommands(owner: string, cmds: Command[]) {
  sources.set(owner, cmds);
  emit();
}

export function clearCommands(owner: string) {
  if (sources.delete(owner)) emit();
}

/** Registers a screen's commands; `deps` decides when they refresh. */
export function useCommands(owner: string, build: () => Command[], deps: unknown[]) {
  useEffect(() => {
    setCommands(owner, build());
    return () => clearCommands(owner);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export function useAllCommands(): Command[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
  );
}

/** Ignores diacritics and case: "facade" finds "Façade". */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Match: every query word must be in the label or keywords. Returns a score
 * (lower = better) and the match range in the label for highlighting, or null.
 */
export function matchCommand(c: Command, query: string): { score: number; hit: [number, number] | null } | null {
  const q = fold(query.trim());
  if (!q) return { score: 0, hit: null };
  const label = fold(c.label);
  const hay = `${label} ${fold(c.keywords ?? '')}`;
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.every((w) => hay.includes(w))) return null;
  const first = label.indexOf(words[0]!);
  const wordStart = first === 0 || (first > 0 && /\s/.test(label[first - 1]!));
  return { score: first < 0 ? 100 : wordStart ? first : 50 + first, hit: first >= 0 ? [first, first + words[0]!.length] : null };
}
