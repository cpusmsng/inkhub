import { CornerDownLeft, Search } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Kbd } from './Button';
import { matchCommand, useAllCommands, type Command, type CommandGroup } from './commands';
import { openLayers } from './Dialog';

const GROUPS: CommandGroup[] = ['Actions', 'Pages', 'Settings'];

/**
 * Command palette (⌘K / Ctrl+K). Searches ignoring diacritics, ↑↓ ↵ Esc, Tab = next group,
 * ">" at the start = commands only (Actions group).
 */
export function CommandPalette(props: { onClose: () => void }) {
  const all = useAllCommands();
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const onlyActions = q.startsWith('>');
  const query = onlyActions ? q.slice(1) : q;
  const results = useMemo(() => {
    const out: { cmd: Command; hit: [number, number] | null; score: number }[] = [];
    for (const cmd of all) {
      if (onlyActions && cmd.group !== 'Actions') continue;
      const m = matchCommand(cmd, query);
      if (m) out.push({ cmd, ...m });
    }
    // order: groups, by score within a group (in registration order for an empty query)
    return GROUPS.flatMap((g) => out.filter((r) => r.cmd.group === g).sort((a, b) => a.score - b.score)).slice(0, 60);
  }, [all, query, onlyActions]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  useEffect(() => {
    const layer = -1;
    openLayers.push(layer);
    const prev = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => {
      const i = openLayers.lastIndexOf(layer);
      if (i >= 0) openLayers.splice(i, 1);
      if (prev && document.contains(prev)) prev.focus();
    };
  }, []);

  const run = (c: Command | undefined) => {
    if (!c) return;
    props.onClose();
    // only after closing (focus returns), so the action can open its own dialog
    setTimeout(c.run, 0);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      props.onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(results.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(results[active]?.cmd);
    } else if (e.key === 'Tab') {
      // next (Shift = previous) group
      e.preventDefault();
      const cur = results[active]?.cmd.group;
      const groups = GROUPS.filter((g) => results.some((r) => r.cmd.group === g));
      const gi = groups.indexOf(cur ?? groups[0]!);
      const next = groups[(gi + (e.shiftKey ? groups.length - 1 : 1)) % groups.length];
      const idx = results.findIndex((r) => r.cmd.group === next);
      if (idx >= 0) setActive(idx);
    }
  };

  let lastGroup: string | null = null;
  return createPortal(
    <div className="ui-scrim ui-palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="ui-palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKey}>
        <div className="ui-palette-search">
          <Search size={18} strokeWidth={1.8} aria-hidden />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search for a page, action or setting…"
            aria-label="Search commands"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          <Kbd>Esc</Kbd>
        </div>
        <div ref={listRef} className="ui-palette-list" id={listId} role="listbox" aria-label="Results">
          {results.length === 0 && <div className="ui-palette-group">Nothing found. Try another word.</div>}
          {results.map((r, i) => {
            const head = r.cmd.group !== lastGroup ? r.cmd.group : null;
            lastGroup = r.cmd.group;
            return (
              <div key={r.cmd.id} role="presentation">
                {head && <div className="ui-palette-group" role="presentation">{head}</div>}
                <button
                  type="button"
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className="ui-palette-item"
                  data-active={i === active}
                  tabIndex={-1}
                  onMouseMove={() => setActive(i)}
                  onClick={() => run(r.cmd)}
                >
                  {r.cmd.icon}
                  <span className="lbl">{highlight(r.cmd.label, r.hit)}</span>
                  {r.cmd.hint && <span className="hint">{r.cmd.hint}</span>}
                  {r.cmd.shortcut && <Kbd>{r.cmd.shortcut}</Kbd>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="ui-palette-foot" aria-hidden>
          <span><Kbd>↑↓</Kbd> select</span>
          <span><Kbd><CornerDownLeft size={11} strokeWidth={2} /></Kbd> run</span>
          <span><Kbd>Tab</Kbd> next group</span>
          <span><Kbd>&gt;</Kbd> commands only</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function highlight(label: string, hit: [number, number] | null) {
  // positions from the normalized text match the original (NFD removes only the diacritics of composed characters)
  if (!hit) return label;
  const chars = [...label];
  if (hit[1] > chars.length) return label;
  return (
    <>
      {chars.slice(0, hit[0]).join('')}
      <mark>{chars.slice(hit[0], hit[1]).join('')}</mark>
      {chars.slice(hit[1]).join('')}
    </>
  );
}
