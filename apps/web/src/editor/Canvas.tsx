import { TextProps, type Element, type Page } from '@inkhub/protocol';
import { countdownText, evalCondition, formatDateTimeEl, layoutText, resolveTemplate, usesBindings, type Ctx2D } from '@inkhub/render-core';
import type Konva from 'konva';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Circle, Group, Layer, Line, Rect, Shape, Stage, Transformer } from 'react-konva';
import { applyFormat, boxOf, colorHex, expandGroups, formatOf, intersects, patternTile, rotatedBox, unionBox, type Box } from './model';
import { snapMove, snapResize, type Guide } from './snap';
import { ops, useEditor } from './store';

/**
 * Editor canvas (Konva). Draws approximately (ideal colors, text with the same layout as
 * render-core); the exact result is shown by the server preview. Rotation is around the element
 * center as in render-core, so groups have offset = half the size.
 */

type KEvent = Konva.KonvaEventObject<MouseEvent>;

// ── images and server snapshots (board, steps) ────────────────────────────
const imgCache = new Map<string, HTMLImageElement>();
function useImage(url: string | null): HTMLImageElement | null {
  const [, force] = useState(0);
  let img: HTMLImageElement | undefined;
  if (url) {
    img = imgCache.get(url);
    if (!img) {
      img = new window.Image();
      img.src = url;
      imgCache.set(url, img);
    }
  }
  // hook always (even without url): a conditional useEffect crashed the whole canvas when a snapshot arrived
  useEffect(() => {
    if (img && !img.complete) {
      const h = () => force((n) => n + 1);
      img.addEventListener('load', h);
      return () => img.removeEventListener('load', h);
    }
  }, [img]);
  return img && img.complete && img.naturalWidth ? img : null;
}

/** The server renders the widget itself (board, steps) - only the server has the data. */
const SNAPSHOT_TYPES = new Set(['board', 'steps', 'savings', 'weather', 'icon', 'warnings', 'calendar', 'clock', 'qr', 'barcode', 'chart', 'table', 'list', 'gauge', 'album', 'buttons']);
/** F6 components with bindings: the snapshot needs the page sources (the server computes vars) */
const BOUND_TYPES = new Set(['qr', 'barcode', 'chart', 'table', 'list', 'gauge', 'icon']);
function useServerSnapshot(el: Element, sources: Page['sources']): HTMLImageElement | null {
  const [url, setUrl] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  // data changes even without an element change (linked calendar, weather): again once a minute
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!SNAPSHOT_TYPES.has(el.type)) return;
    const i = setInterval(() => setTick((n) => n + 1), 60_000);
    const onFocus = () => setTick((n) => n + 1);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(i);
      window.removeEventListener('focus', onFocus);
    };
  }, [el.type]);
  // only elements that really have bindings (a QR without {{ }} does not wait for data)
  const bound = BOUND_TYPES.has(el.type) && usesBindings(el);
  const key = JSON.stringify({ t: el.type, w: el.w, h: el.h, p: el.props, s: el.style, r: el.render, src: bound ? sources : null, retry, tick });
  useEffect(() => {
    if (!SNAPSHOT_TYPES.has(el.type)) return;
    // weather: the server fetches data in the background the first time - ask again shortly
    if ((el.type === 'weather' || el.type === 'warnings' || el.type === 'calendar') && retry < 2) {
      const r = setTimeout(() => setRetry((n) => n + 1), 2500);
      return () => clearTimeout(r);
    }
    let alive = true;
    const t = setTimeout(() => {
      fetch('/api/render/preview.png?palette=ideal', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'snap',
          name: 'snap',
          // the inverse icon (white) is for dark backgrounds; on white it would be invisible in the editor
          ...(el.type === 'icon' && el.props.set === 'inverse' ? { background: 'black' } : {}),
          elements: [{ ...el, id: 'w', x: 0, y: 0, rotation: 0, groupId: null }],
          ...(bound ? { sources } : {}),
        }),
      })
        .then((r) => (r.ok ? r.blob() : null))
        .then((b) => alive && b && setUrl(URL.createObjectURL(b)))
        .catch(() => {});
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key]);
  useEffect(() => {
    if (el.type === 'weather') setRetry(0);
  }, [el.type === 'weather' ? JSON.stringify(el.props.location) : '']);
  return useImage(url);
}

// ── drawing elements ─────────────────────────────────────────────────────────
function textOf(el: Element, vars: Record<string, unknown>): { text: string; props: TextProps } | null {
  if (el.type === 'text') {
    // bindings are shown with the current values from the server
    const text = el.props.text.includes('{{') ? resolveTemplate(el.props.text, vars) : el.props.text;
    return { text, props: text === el.props.text ? el.props : { ...el.props, text } };
  }
  const now = new Date();
  if (el.type === 'datetime' || el.type === 'countdown') {
    const text = el.type === 'datetime' ? formatDateTimeEl(now, el.props) : countdownText(now, el.props);
    return { text, props: TextProps.parse({ ...el.props, text, wrap: false, ellipsis: true }) };
  }
  return null;
}

function drawText(c: CanvasRenderingContext2D, el: Element, t: { text: string; props: TextProps }) {
  const p = t.props;
  const pad = p.padding;
  const innerW = Math.max(1, el.w - 2 * pad);
  const innerH = Math.max(1, el.h - 2 * pad);
  const layout = layoutText(c as unknown as Ctx2D, p, innerW, innerH);
  c.save();
  c.beginPath();
  c.rect(0, 0, el.w, el.h);
  c.clip();
  c.fillStyle = colorHex(p.color, 'ideal');
  c.textBaseline = 'alphabetic';
  c.textAlign = 'left';
  const m = c.measureText('Hgl');
  const asc = m.fontBoundingBoxAscent ?? layout.size * 0.93;
  const desc = m.fontBoundingBoxDescent ?? layout.size * 0.24;
  const blockH = layout.lines.length * layout.lineHeight;
  let top = pad;
  if (p.valign === 'middle') top += Math.floor((innerH - blockH) / 2);
  else if (p.valign === 'bottom') top += innerH - blockH;
  layout.lines.forEach((line, i) => {
    const lw = c.measureText(line).width;
    let x = pad;
    if (p.align === 'center') x += (innerW - lw) / 2;
    else if (p.align === 'right') x += innerW - lw;
    c.fillText(line, Math.round(x), Math.round(top + i * layout.lineHeight + (layout.lineHeight - (asc + desc)) / 2 + asc));
  });
  c.restore();
}

function fillOf(el: Element, c: CanvasRenderingContext2D): string | CanvasPattern | null {
  if (el.style.pattern) return c.createPattern(patternTile(el.style.pattern), 'repeat');
  return el.style.fill ? colorHex(el.style.fill, 'ideal') : null;
}

function shapePath(c: CanvasRenderingContext2D, el: Element) {
  c.beginPath();
  if (el.type === 'ellipse') c.ellipse(el.w / 2, el.h / 2, el.w / 2, el.h / 2, 0, 0, Math.PI * 2);
  else if (el.type === 'polygon') {
    el.props.points.forEach(([px, py], i) => (i ? c.lineTo(px * el.w, py * el.h) : c.moveTo(px * el.w, py * el.h)));
    c.closePath();
  } else if (el.style.radius > 0) c.roundRect(0, 0, el.w, el.h, Math.min(el.style.radius, el.w / 2, el.h / 2));
  else c.rect(0, 0, el.w, el.h);
}

function ElementShape({ el, image, vars }: { el: Element; image: HTMLImageElement | null; vars: Record<string, unknown> }) {
  return (
    <Shape
      width={el.w}
      height={el.h}
      // fill/stroke only for the hit region (Konva does not draw it without them); sceneFunc draws
      fill="#000"
      stroke="#000"
      hitStrokeWidth={Math.max(12, el.style.strokeWidth)}
      sceneFunc={(ctx) => {
        const c = (ctx as unknown as { _context: CanvasRenderingContext2D })._context;
        if (el.type === 'line') {
          c.strokeStyle = colorHex(el.style.stroke ?? 'black', 'ideal');
          c.lineWidth = el.style.strokeWidth || 1;
          c.setLineDash(el.style.dash ?? []);
          c.beginPath();
          c.moveTo(el.props.x1, el.props.y1);
          c.lineTo(el.props.x2, el.props.y2);
          c.stroke();
          c.setLineDash([]);
          return;
        }
        if (el.type === 'image' || SNAPSHOT_TYPES.has(el.type)) {
          if (image) {
            if (el.type === 'image') {
              const ia = image.naturalWidth / image.naturalHeight, ba = el.w / el.h;
              c.fillStyle = colorHex(el.props.background, 'ideal');
              c.fillRect(0, 0, el.w, el.h);
              if (el.props.fit === 'cover') {
                const sw = ia > ba ? image.naturalHeight * ba : image.naturalWidth;
                const sh = ia > ba ? image.naturalHeight : image.naturalWidth / ba;
                c.drawImage(image, (image.naturalWidth - sw) / 2, (image.naturalHeight - sh) / 2, sw, sh, 0, 0, el.w, el.h);
              } else {
                const w = ia > ba ? el.w : el.h * ia, h = ia > ba ? el.w / ia : el.h;
                c.drawImage(image, (el.w - w) / 2, (el.h - h) / 2, w, h);
              }
            } else c.drawImage(image, 0, 0, el.w, el.h, 0, 0, el.w, el.h);
          } else {
            c.fillStyle = '#ececec';
            c.fillRect(0, 0, el.w, el.h);
            c.strokeStyle = '#999';
            c.setLineDash([6, 4]);
            c.strokeRect(0.5, 0.5, el.w - 1, el.h - 1);
            c.setLineDash([]);
            c.fillStyle = '#666';
            c.font = '14px "DejaVu Sans"';
            c.fillText(el.type === 'image' ? 'Image - upload it in the inspector' : 'Loading from the server…', 10, 22);
          }
          return;
        }
        const fill = fillOf(el, c);
        if (fill) {
          shapePath(c, el);
          c.fillStyle = fill;
          c.fill();
        }
        const t = textOf(el, vars);
        if (t) drawText(c, el, t);
        if (el.style.stroke && el.style.strokeWidth > 0) {
          shapePath(c, el);
          c.strokeStyle = colorHex(el.style.stroke, 'ideal');
          c.lineWidth = el.style.strokeWidth;
          c.setLineDash(el.style.dash ?? []);
          c.stroke();
          c.setLineDash([]);
        }
      }}
      hitFunc={(ctx, shape) => {
        ctx.beginPath();
        if (el.type === 'line') {
          ctx.moveTo(el.props.x1, el.props.y1);
          ctx.lineTo(el.props.x2, el.props.y2);
          ctx.strokeShape(shape);
          return;
        }
        ctx.rect(0, 0, el.w, el.h);
        ctx.fillStrokeShape(shape);
      }}
    />
  );
}

function ElementNode(props: {
  el: Element;
  selected: boolean;
  onDown: (e: KEvent, el: Element) => void;
  onDbl: (el: Element) => void;
  onDragStart: (e: Konva.KonvaEventObject<DragEvent>, el: Element) => void;
  onDragMove: (e: Konva.KonvaEventObject<DragEvent>, el: Element) => void;
  onDragEnd: (e: Konva.KonvaEventObject<DragEvent>, el: Element) => void;
  vars: Record<string, unknown>;
  /** page sources (snapshot of components with bindings) */
  sources: Page['sources'];
  /** the visibleIf condition is currently false (the element will not show on the display) */
  dimmed?: boolean;
}) {
  const { el } = props;
  const url = el.type === 'image' && el.props.imageId !== 'img_none' ? `/api/images/${el.props.imageId}.png` : null;
  const img = useImage(url);
  const snap = useServerSnapshot(el, props.sources);
  return (
    <Group
      id={el.id}
      name="element"
      x={el.x + el.w / 2}
      y={el.y + el.h / 2}
      offsetX={el.w / 2}
      offsetY={el.h / 2}
      width={el.w}
      height={el.h}
      rotation={el.rotation}
      opacity={props.dimmed ? 0.35 : 1}
      draggable={!el.locked}
      onMouseDown={(e) => props.onDown(e, el)}
      onTouchStart={(e) => props.onDown(e as unknown as KEvent, el)}
      onDblClick={() => props.onDbl(el)}
      onDragStart={(e) => props.onDragStart(e, el)}
      onDragMove={(e) => props.onDragMove(e, el)}
      onDragEnd={(e) => props.onDragEnd(e, el)}
    >
      <ElementShape el={el} image={el.type === 'image' ? img : snap} vars={props.vars} />
    </Group>
  );
}

// ── canvas ───────────────────────────────────────────────────────────────────
export interface CanvasProps {
  width: number;
  height: number;
  zoom: number;
  pan: { x: number; y: number };
  setView: (zoom: number, pan: { x: number; y: number }) => void;
  onContextMenu: (clientX: number, clientY: number) => void;
}

/** Selection and guide colors from UI tokens (--sel, --guide); Konva needs a value, not var(). */
function readTokens() {
  const cs = getComputedStyle(document.documentElement);
  const sel = cs.getPropertyValue('--sel').trim() || '#2f6bea';
  return { sel, guide: cs.getPropertyValue('--guide').trim() || '#e5484d', selSoft: /^#[0-9a-f]{6}$/i.test(sel) ? `${sel}14` : 'rgba(47,107,234,0.08)' };
}

export function EditorCanvas({ width, height, zoom, pan, setView, onContextMenu }: CanvasProps) {
  const ed = useEditor();
  const tokens = readTokens();
  const { page, selected } = ed.state;
  const W = page.orientation === 'portrait' ? 480 : 800;
  const H = page.orientation === 'portrait' ? 800 : 480;
  const stageRef = useRef<Konva.Stage>(null);
  const trRef = useRef<Konva.Transformer>(null);
  const [guides, setGuides] = useState<Guide[]>([]);
  const [band, setBand] = useState<Box | null>(null);
  const bandStart = useRef<{ x: number; y: number; additive: boolean } | null>(null);
  const keys = useRef({ space: false, shift: false, alt: false });
  const [spaceDown, setSpaceDown] = useState(false);
  const [shiftDown, setShiftDown] = useState(false);
  const drag = useRef<{ start: Map<string, { x: number; y: number }>; anchor: Element; cloned: boolean } | null>(null);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      keys.current.shift = e.shiftKey;
      setShiftDown(e.shiftKey);
      keys.current.alt = e.altKey;
      const typing = (e.target as HTMLElement)?.closest?.('input, textarea, select, [contenteditable]');
      if (e.code === 'Space' && !typing) {
        keys.current.space = true;
        setSpaceDown(true);
        e.preventDefault();
      }
    };
    const up = (e: KeyboardEvent) => {
      keys.current.shift = e.shiftKey;
      setShiftDown(e.shiftKey);
      keys.current.alt = e.altKey;
      if (e.code === 'Space') {
        keys.current.space = false;
        setSpaceDown(false);
      }
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  /** page coordinates from a screen position */
  const toPage = (p: { x: number; y: number }) => ({ x: (p.x - pan.x) / zoom, y: (p.y - pan.y) / zoom });

  // transformer on the selection (except lines, they have their own handles)
  const transformable = useMemo(
    () => page.elements.filter((e) => selected.includes(e.id) && e.type !== 'line' && !e.locked && !e.hidden).map((e) => e.id),
    [page.elements, selected],
  );
  useEffect(() => {
    const tr = trRef.current;
    const stage = stageRef.current;
    if (!tr || !stage) return;
    tr.nodes(transformable.map((id) => stage.findOne(`#${id}`)).filter((n): n is Konva.Node => !!n));
    tr.getLayer()?.batchDraw();
  }, [transformable, page]);

  const others = (ids: string[]) => page.elements.filter((e) => !ids.includes(e.id) && !e.hidden).map(rotatedBox);
  const snapOpts = { canvas: { w: W, h: H }, grid: { size: page.grid.size, snap: page.grid.snap }, threshold: 6 / zoom };

  // ── selection and format painter ─────────────────────────────────────────────────
  const onDown = (e: KEvent, el: Element) => {
    if (keys.current.space || e.evt.button === 1) return;
    e.cancelBubble = true;
    if (ed.formatPainter.active) {
      const src = ed.selectedEls[0];
      if (src && src.id !== el.id) {
        ed.change(ops.update(page, [el.id], (x) => applyFormat(x, formatOf(src))));
      }
      ed.formatPainter.toggle();
      return;
    }
    if (e.evt.button === 2) {
      if (!selected.includes(el.id)) ed.dispatch({ type: 'select', ids: [el.id] });
      return;
    }
    // Shift (or "Multi-select" on touch) adds/removes an element from the selection
    if (e.evt.shiftKey || ed.multi.active) ed.dispatch({ type: 'select', ids: [el.id], additive: true });
    else if (!selected.includes(el.id)) ed.dispatch({ type: 'select', ids: [el.id] });
  };

  // ── editing text right on the canvas (double-click or Enter) ─────────────────
  const [editing, setEditing] = useState<string | null>(null);
  const onDbl = (el: Element) => {
    if (el.groupId && ed.state.enteredGroup !== el.groupId) {
      ed.dispatch({ type: 'enterGroup', groupId: el.groupId });
      ed.dispatch({ type: 'select', ids: [el.id] });
      return;
    }
    if (el.type === 'text' && !el.locked) {
      ed.dispatch({ type: 'select', ids: [el.id] });
      setEditing(el.id);
    }
  };
  useEffect(() => {
    const onEnter = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || editing) return;
      if ((e.target as HTMLElement)?.closest?.('input, textarea, select, button, [contenteditable]')) return;
      const sel = ed.state.selected;
      const el = sel.length === 1 ? ed.state.page.elements.find((x) => x.id === sel[0]) : undefined;
      if (el?.type === 'text' && !el.locked) {
        e.preventDefault();
        setEditing(el.id);
      }
    };
    window.addEventListener('keydown', onEnter);
    return () => window.removeEventListener('keydown', onEnter);
  });
  const editEl = editing ? page.elements.find((x) => x.id === editing && x.type === 'text') : undefined;

  // ── move (several at once, snapping, Alt = copy without snapping) ──
  const onDragStart = (e: Konva.KonvaEventObject<DragEvent>, el: Element) => {
    // dragging an unselected element selects it (with its group) and drags right away
    const cur = ed.state.selected;
    const ids = cur.includes(el.id) ? cur : expandGroups(page, [el.id], ed.state.enteredGroup);
    const start = new Map(page.elements.filter((x) => ids.includes(x.id)).map((x) => [x.id, { x: x.x, y: x.y }]));
    let cloned = false;
    if (e.evt.altKey) {
      // copies stay in place, we drag the originals
      const copies = ops.clone(page.elements.filter((x) => ids.includes(x.id)), 0);
      const idx = Math.min(...ids.map((id) => page.elements.findIndex((x) => x.id === id)));
      const els = [...page.elements];
      els.splice(idx, 0, ...copies);
      ed.change({ ...page, elements: els });
      cloned = true;
    }
    drag.current = { start, anchor: el, cloned };
  };

  const onDragMove = (e: Konva.KonvaEventObject<DragEvent>, el: Element) => {
    const d = drag.current;
    if (!d) return;
    const node = e.target;
    const s0 = d.start.get(el.id)!;
    let dx = node.x() - el.w / 2 - s0.x;
    let dy = node.y() - el.h / 2 - s0.y;
    const ids = [...d.start.keys()];
    if (!e.evt.altKey) {
      const boxes = page.elements.filter((x) => ids.includes(x.id)).map((x) => {
        const b = rotatedBox(x);
        const st = d.start.get(x.id)!;
        return { ...b, x: b.x - x.x + st.x + dx, y: b.y - x.y + st.y + dy };
      });
      const u = unionBox(boxes)!;
      const r = snapMove(u, others(ids), snapOpts);
      dx += r.dx;
      dy += r.dy;
      setGuides(r.guides);
    } else setGuides([]);
    node.position({ x: s0.x + dx + el.w / 2, y: s0.y + dy + el.h / 2 });
    const stage = stageRef.current!;
    for (const id of ids) {
      if (id === el.id) continue;
      const other = page.elements.find((x) => x.id === id);
      const st = d.start.get(id)!;
      if (other) stage.findOne(`#${id}`)?.position({ x: st.x + dx + other.w / 2, y: st.y + dy + other.h / 2 });
    }
  };

  const onDragEnd = (e: Konva.KonvaEventObject<DragEvent>, el: Element) => {
    const d = drag.current;
    drag.current = null;
    setGuides([]);
    if (!d) return;
    const s0 = d.start.get(el.id)!;
    const dx = Math.round(e.target.x() - el.w / 2 - s0.x);
    const dy = Math.round(e.target.y() - el.h / 2 - s0.y);
    // state after any cloning (page from the closure is before cloning)
    ed.change((latest) => ops.update(latest, [...d.start.keys()], (x) => ({ ...x, x: d.start.get(x.id)!.x + dx, y: d.start.get(x.id)!.y + dy })));
  };

  // ── resize and rotation ───────────────────────────────────────────────
  const onTransformEnd = () => {
    const stage = stageRef.current!;
    const updates = new Map<string, Element>();
    for (const id of transformable) {
      const node = stage.findOne(`#${id}`);
      const el = page.elements.find((x) => x.id === id);
      if (!node || !el) continue;
      const w = Math.max(1, el.w * node.scaleX());
      const h = Math.max(1, el.h * node.scaleY());
      node.scale({ x: 1, y: 1 });
      updates.set(id, { ...ops.setBox(el, { x: node.x() - w / 2, y: node.y() - h / 2, w, h }), rotation: Math.round(node.rotation() * 10) / 10 });
    }
    setGuides([]);
    ed.change(ops.update(page, [...updates.keys()], (x) => updates.get(x.id)!));
  };

  const boundBox = (oldB: { x: number; y: number; width: number; height: number; rotation: number }, newB: typeof oldB) => {
    if (keys.current.alt || Math.abs(newB.rotation) > 0.01 || transformable.length !== 1) return newB;
    const toP = (b: typeof oldB): Box => ({ x: (b.x - pan.x) / zoom, y: (b.y - pan.y) / zoom, w: b.width / zoom, h: b.height / zoom });
    const r = snapResize(toP(oldB), toP(newB), others(transformable), snapOpts);
    setGuides(r.guides);
    return { ...newB, x: r.box.x * zoom + pan.x, y: r.box.y * zoom + pan.y, width: r.box.w * zoom, height: r.box.h * zoom };
  };

  // ── line handles ───────────────────────────────────────────────────────────
  const lineSel = selected.length === 1 ? page.elements.find((e) => e.id === selected[0] && e.type === 'line' && !e.locked) : undefined;
  const moveLineEnd = (which: 1 | 2, pos: { x: number; y: number }, alt: boolean, commit: boolean) => {
    if (!lineSel || lineSel.type !== 'line') return;
    let { x, y } = pos;
    if (!alt && page.grid.snap) {
      x = Math.round(x / page.grid.size) * page.grid.size;
      y = Math.round(y / page.grid.size) * page.grid.size;
    }
    const p = lineSel.props;
    const next: Element = { ...lineSel, props: which === 1 ? { ...p, x1: x - lineSel.x, y1: y - lineSel.y } : { ...p, x2: x - lineSel.x, y2: y - lineSel.y } };
    const b = boxOf(next);
    ed.change(ops.update(page, [lineSel.id], () => ({ ...next, w: b.w, h: b.h })), { coalesce: commit ? undefined : `line-${lineSel.id}` });
  };

  // ── canvas: marquee selection, pan, zoom ──────────────────────────────────
  const onStageDown = (e: KEvent) => {
    if (keys.current.space || e.evt.button === 1) return;
    const onEmpty = e.target === e.target.getStage() || e.target.name() === 'page-bg';
    if (!onEmpty) return;
    if (ed.formatPainter.active) ed.formatPainter.toggle();
    if (e.evt.button === 2) return;
    const pos = toPage(stageRef.current!.getPointerPosition()!);
    bandStart.current = { ...pos, additive: e.evt.shiftKey || ed.multi.active };
    setBand({ x: pos.x, y: pos.y, w: 0, h: 0 });
    if (!e.evt.shiftKey && !ed.multi.active) {
      ed.dispatch({ type: 'select', ids: [] });
      ed.dispatch({ type: 'enterGroup', groupId: null });
    }
  };
  const onStageMove = () => {
    const s = bandStart.current;
    if (!s) return;
    const p = toPage(stageRef.current!.getPointerPosition()!);
    setBand({ x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), w: Math.abs(p.x - s.x), h: Math.abs(p.y - s.y) });
  };
  const onStageUp = () => {
    const s = bandStart.current;
    bandStart.current = null;
    if (!s || !band) return setBand(null);
    if (band.w > 3 || band.h > 3) {
      const ids = page.elements.filter((x) => !x.hidden && !x.locked && intersects(rotatedBox(x), band)).map((x) => x.id);
      ed.dispatch({ type: 'select', ids, additive: s.additive });
    }
    setBand(null);
  };

  const onWheel = (e: Konva.KonvaEventObject<WheelEvent>) => {
    e.evt.preventDefault();
    if (e.evt.ctrlKey || e.evt.metaKey) {
      // Ctrl+wheel and touchpad pinch: zoom to the pointer
      const p = stageRef.current!.getPointerPosition()!;
      const z = Math.min(4, Math.max(0.25, zoom * Math.exp(-e.evt.deltaY * 0.0025)));
      const at = toPage(p);
      setView(z, { x: p.x - at.x * z, y: p.y - at.y * z });
    } else {
      setView(zoom, { x: pan.x - e.evt.deltaX, y: pan.y - e.evt.deltaY });
    }
  };

  // grid
  const gridLines = useMemo(() => {
    if (!page.grid.show || page.grid.size * zoom < 4) return null;
    const s = page.grid.size;
    return (
      <Shape
        listening={false}
        sceneFunc={(ctx) => {
          const c = (ctx as unknown as { _context: CanvasRenderingContext2D })._context;
          c.strokeStyle = 'rgba(14,122,82,0.18)';
          c.lineWidth = 1 / zoom;
          c.beginPath();
          for (let x = s; x < W; x += s) {
            c.moveTo(x, 0);
            c.lineTo(x, H);
          }
          for (let y = s; y < H; y += s) {
            c.moveTo(0, y);
            c.lineTo(W, y);
          }
          c.stroke();
        }}
      />
    );
  }, [page.grid.show, page.grid.size, zoom, W, H]);

  const middlePan = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  return (
    <>
    <Stage
      ref={stageRef}
      width={width}
      height={height}
      style={{ cursor: spaceDown ? 'grab' : ed.formatPainter.active ? 'copy' : 'default' }}
      onMouseDown={(e) => {
        if (keys.current.space || e.evt.button === 1) {
          middlePan.current = { x: e.evt.clientX, y: e.evt.clientY, px: pan.x, py: pan.y };
          e.evt.preventDefault();
          return;
        }
        onStageDown(e);
      }}
      onMouseMove={(e) => {
        const m = middlePan.current;
        if (m) return setView(zoom, { x: m.px + e.evt.clientX - m.x, y: m.py + e.evt.clientY - m.y });
        onStageMove();
      }}
      onMouseUp={() => {
        middlePan.current = null;
        onStageUp();
      }}
      onWheel={onWheel}
      onContextMenu={(e) => {
        e.evt.preventDefault();
        onContextMenu(e.evt.clientX, e.evt.clientY);
      }}
    >
      <Layer x={pan.x} y={pan.y} scaleX={zoom} scaleY={zoom}>
        <Rect name="page-bg" x={0} y={0} width={W} height={H} fill={colorHex(page.background, 'ideal')} shadowColor="black" shadowBlur={18 / zoom} shadowOpacity={0.25} />
        {gridLines}
        {page.elements.map((el) =>
          el.hidden ? null : (
            <ElementNode
              key={el.id}
              el={el}
              selected={selected.includes(el.id)}
              onDown={onDown}
              onDbl={onDbl}
              onDragStart={onDragStart}
              onDragMove={onDragMove}
              onDragEnd={onDragEnd}
              vars={ed.vars}
              sources={page.sources}
              dimmed={!evalCondition(el.visibleIf, ed.vars)}
            />
          ),
        )}
        {/* outline of selected lines and locked elements */}
        {page.elements
          .filter((e) => selected.includes(e.id) && (e.type === 'line' || e.locked))
          .map((e) => {
            const b = rotatedBox(e);
            return <Rect key={`sel-${e.id}`} listening={false} x={b.x - 3} y={b.y - 3} width={b.w + 6} height={b.h + 6} stroke={tokens.sel} strokeWidth={1 / zoom} dash={[4 / zoom, 3 / zoom]} />;
          })}
        {lineSel?.type === 'line' &&
          ([1, 2] as const).map((which) => (
            <Circle
              key={which}
              x={lineSel.x + (which === 1 ? lineSel.props.x1 : lineSel.props.x2)}
              y={lineSel.y + (which === 1 ? lineSel.props.y1 : lineSel.props.y2)}
              radius={6 / zoom}
              fill="#fff"
              stroke={tokens.sel}
              strokeWidth={2 / zoom}
              draggable
              onMouseDown={(e) => (e.cancelBubble = true)}
              onDragMove={(e) => moveLineEnd(which, e.target.position(), e.evt.altKey, false)}
              onDragEnd={(e) => moveLineEnd(which, e.target.position(), e.evt.altKey, true)}
            />
          ))}
        {guides.map((g, i) =>
          g.orientation === 'v' ? (
            <Line key={i} listening={false} points={[g.pos, g.from - 8, g.pos, g.to + 8]} stroke={tokens.guide} strokeWidth={1 / zoom} dash={[4 / zoom, 3 / zoom]} />
          ) : (
            <Line key={i} listening={false} points={[g.from - 8, g.pos, g.to + 8, g.pos]} stroke={tokens.guide} strokeWidth={1 / zoom} dash={[4 / zoom, 3 / zoom]} />
          ),
        )}
        {band && <Rect listening={false} x={band.x} y={band.y} width={band.w} height={band.h} fill={tokens.selSoft} stroke={tokens.sel} strokeWidth={1 / zoom} />}
      </Layer>
      <Layer>
        <Transformer
          ref={trRef}
          rotationSnaps={shiftDown ? [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240, 255, 270, 285, 300, 315, 330, 345] : [0, 90, 180, 270]}
          rotationSnapTolerance={shiftDown ? 8 : 3}
          keepRatio={false}
          shiftBehavior="default"
          anchorSize={9}
          borderStroke={tokens.sel}
          anchorStroke={tokens.sel}
          rotateAnchorOffset={24}
          boundBoxFunc={boundBox}
          onTransformEnd={onTransformEnd}
        />
      </Layer>
    </Stage>
    {editEl?.type === 'text' && <TextEditor el={editEl} zoom={zoom} pan={pan} onDone={() => setEditing(null)} />}
    </>
  );
}

/**
 * Text field placed exactly over the element (same font, size and alignment, scaled
 * by zoom). Ctrl/⌘+Enter or click outside = save, Esc = discard changes.
 */
function TextEditor({ el, zoom, pan, onDone }: { el: Extract<Element, { type: 'text' }>; zoom: number; pan: { x: number; y: number }; onDone: () => void }) {
  const ed = useEditor();
  const ref = useRef<HTMLTextAreaElement>(null);
  const original = useRef(el.props.text);
  const cancelled = useRef(false);
  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.focus();
    t.select();
  }, []);
  const p = el.props;
  const set = (text: string) => ed.change((latest) => ops.update(latest, [el.id], (x) => (x.type === 'text' ? { ...x, props: { ...x.props, text } } : x)), { coalesce: `inline:${el.id}` });
  return (
    <textarea
      ref={ref}
      className="inline-text"
      value={p.text}
      spellCheck={false}
      onChange={(e) => set(e.target.value)}
      onBlur={() => {
        if (cancelled.current) set(original.current);
        onDone();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          cancelled.current = true;
          (e.target as HTMLTextAreaElement).blur();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          (e.target as HTMLTextAreaElement).blur();
        }
      }}
      style={{
        left: pan.x + el.x * zoom,
        top: pan.y + el.y * zoom,
        width: el.w * zoom,
        height: el.h * zoom,
        transform: el.rotation ? `rotate(${el.rotation}deg)` : undefined,
        fontFamily: `"${p.font}"`,
        fontSize: p.size * zoom,
        fontWeight: p.bold ? 700 : 400,
        fontStyle: p.italic ? 'italic' : 'normal',
        lineHeight: p.lineHeight,
        textAlign: p.align,
        padding: p.padding * zoom,
        color: colorHex(p.color, 'ideal'),
        background: colorHex(el.style.fill ?? ed.state.page.background, 'ideal'),
        whiteSpace: p.wrap ? 'pre-wrap' : 'pre',
      }}
    />
  );
}
