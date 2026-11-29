import { useState } from 'react';
import { ELEMENT_LABEL } from './model';
import { ops, useEditor } from './store';

/** Layers panel: reorder by dragging, lock, hide, rename, select (multiple via checkboxes). Top = in front. */
export function Layers() {
  const ed = useEditor();
  const { page, selected } = ed.state;
  const [dragId, setDragId] = useState<string | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const top = [...page.elements].reverse();

  const drop = (targetTopIdx: number) => {
    if (!dragId) return;
    // index in bottom-up order
    const index = page.elements.length - 1 - targetTopIdx;
    ed.change(ops.moveTo(page, dragId, index));
    setDragId(null);
    setOverIdx(null);
  };

  return (
    <div className="layers">
      <div className="row">
        <h3 className="grow">Layers</h3>
        {top.length > 1 && (
          <button
            type="button"
            className="btn small"
            onClick={() => ed.dispatch({ type: 'select', ids: selected.length ? [] : page.elements.filter((x) => !x.hidden && !x.locked).map((x) => x.id) })}
          >
            {selected.length ? 'Deselect' : 'Select all'}
          </button>
        )}
      </div>
      {top.length === 0 && <p className="small muted">Empty page.</p>}
      {top.length > 1 && <p className="small muted">Tick the boxes or Ctrl/Shift+click to select several layers.</p>}
      <ul>
        {top.map((el, i) => (
          <li
            key={el.id}
            draggable
            onDragStart={() => setDragId(el.id)}
            onDragOver={(e) => {
              e.preventDefault();
              setOverIdx(i);
            }}
            onDragLeave={() => setOverIdx(null)}
            onDrop={() => drop(i)}
            className={`layer${selected.includes(el.id) ? ' on' : ''}${overIdx === i ? ' over' : ''}${el.hidden ? ' hidden' : ''}`}
            onClick={(e) => ed.dispatch({ type: 'select', ids: [el.id], additive: e.shiftKey || e.ctrlKey || e.metaKey || ed.multi.active })}
            onDoubleClick={() => setEditing(el.id)}
          >
            <input
              type="checkbox"
              className="layer-check"
              checked={selected.includes(el.id)}
              aria-label="Add to selection"
              title="Add to / remove from selection"
              onClick={(e) => e.stopPropagation()}
              onChange={() => ed.dispatch({ type: 'select', ids: [el.id], additive: true })}
            />
            {el.groupId && <span className="layer-group" title="in a group" />}
            {editing === el.id ? (
              <input
                className="input layer-name"
                autoFocus
                defaultValue={el.name}
                onBlur={(e) => {
                  setEditing(null);
                  ed.change(ops.update(page, [el.id], (x) => ({ ...x, name: e.target.value.slice(0, 120) })));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur();
                }}
              />
            ) : (
              <span className="layer-name ellipsis">{el.name || (el.type === 'text' ? el.props.text.slice(0, 30) || 'Text' : ELEMENT_LABEL[el.type])}</span>
            )}
            <button
              type="button"
              className="icon-btn"
              title={el.hidden ? 'Show' : 'Hide'}
              onClick={(e) => {
                e.stopPropagation();
                ed.change(ops.update(page, [el.id], (x) => ({ ...x, hidden: !x.hidden })));
              }}
            >
              {el.hidden ? '◌' : '●'}
            </button>
            <button
              type="button"
              className="icon-btn"
              title={el.locked ? 'Unlock' : 'Lock'}
              onClick={(e) => {
                e.stopPropagation();
                ed.change(ops.update(page, [el.id], (x) => ({ ...x, locked: !x.locked })));
              }}
            >
              {el.locked ? '🔒' : '🔓'}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
