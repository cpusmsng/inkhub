import {
  ArrowLeftRight,
  Barcode,
  CalendarClock,
  CalendarDays,
  ChartLine,
  Circle,
  Clock,
  CloudSun,
  Footprints,
  PiggyBank,
  Gauge,
  Hourglass,
  Image as ImageIcon,
  Images,
  List,
  QrCode,
  Slash,
  Square,
  StickyNote,
  Table,
  Triangle,
  TriangleAlert,
  Type,
  type LucideIcon,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { fold } from '../ui/commands';
import { SearchField } from '../ui/Field';
import { useHotkeys } from '../ui/keyboard';
import { ELEMENT_LABEL, type ElementType } from './model';
import { MyWidgetsButton } from './MyWidgets';

/** Element type icon (lucide; never emoji). */
export const ELEMENT_ICON: Record<ElementType, LucideIcon> = {
  text: Type,
  rect: Square,
  ellipse: Circle,
  polygon: Triangle,
  line: Slash,
  image: ImageIcon,
  datetime: CalendarClock,
  countdown: Hourglass,
  clock: Clock,
  weather: CloudSun,
  warnings: TriangleAlert,
  calendar: CalendarDays,
  chart: ChartLine,
  gauge: Gauge,
  table: Table,
  list: List,
  board: StickyNote,
  steps: Footprints,
  savings: PiggyBank,
  album: Images,
  buttons: ArrowLeftRight,
  qr: QrCode,
  barcode: Barcode,
} as Record<ElementType, LucideIcon>;

const CATEGORIES: { name: string; types: ElementType[] }[] = [
  { name: 'Basic', types: ['text', 'rect', 'ellipse', 'polygon', 'line', 'image'] },
  { name: 'Time', types: ['datetime', 'clock', 'countdown'] },
  { name: 'Data', types: ['weather', 'warnings', 'calendar', 'chart', 'gauge', 'table', 'list'] },
  { name: 'Household', types: ['board', 'steps', 'savings', 'album', 'buttons'] },
  { name: 'Codes', types: ['qr', 'barcode'] },
];

/** MIME type for dragging an element onto the canvas. */
export const DRAG_TYPE = 'application/x-inkhub-element';

export function ElementsPanel(props: { onAdd: (t: ElementType) => void; busyImage: boolean }) {
  const [q, setQ] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useHotkeys({ '/': () => ref.current?.focus() });
  const match = (t: ElementType) => !q.trim() || fold(ELEMENT_LABEL[t]).includes(fold(q.trim()));
  return (
    <div className="ed-elements">
      <SearchField ref={ref} label="Search elements" kbd="/" value={q} onChange={(e) => setQ(e.target.value)} />
      {CATEGORIES.map((c) => {
        const types = c.types.filter((t) => t in ELEMENT_LABEL && match(t));
        if (!types.length) return null;
        return (
          <section key={c.name} className="ed-cat" aria-label={c.name}>
            <h3 className="overline">{c.name}</h3>
            <div className="ed-tiles">
              {types.map((t) => {
                const Icon = ELEMENT_ICON[t] ?? Square;
                return (
                  <button
                    key={t}
                    type="button"
                    className="ed-tile"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(DRAG_TYPE, t);
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    onClick={() => props.onAdd(t)}
                    disabled={t === 'image' && props.busyImage}
                    title={`Add: ${ELEMENT_LABEL[t]} (click = to the center, drag = to a spot)`}
                  >
                    <Icon size={20} strokeWidth={1.8} aria-hidden />
                    <span>{ELEMENT_LABEL[t]}</span>
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
      <section className="ed-cat" aria-label="My widgets">
        <h3 className="overline">My widgets</h3>
        <MyWidgetsButton />
      </section>
    </div>
  );
}
