import type { PageInput } from '@inkhub/protocol';

/**
 * Static test pages for F1 (first start with an empty DB). They check the whole chain
 * server → frame → device and switching pages with the buttons.
 */
export const SEED_PAGES: PageInput[] = [
  {
    id: 'test-colors',
    name: 'Test 1: colors',
    elements: [
      { id: 'h', type: 'text', x: 24, y: 16, w: 752, h: 56, props: { text: 'inkhub · test 1/3 · colors', size: 36, bold: true } },
      { id: 'c0', type: 'rect', x: 24, y: 88, w: 116, h: 200, style: { fill: 'black' } },
      { id: 'c1', type: 'rect', x: 148, y: 88, w: 116, h: 200, style: { fill: 'white', stroke: 'black', strokeWidth: 2 } },
      { id: 'c2', type: 'rect', x: 272, y: 88, w: 116, h: 200, style: { fill: 'yellow' } },
      { id: 'c3', type: 'rect', x: 396, y: 88, w: 116, h: 200, style: { fill: 'red' } },
      { id: 'c4', type: 'rect', x: 520, y: 88, w: 116, h: 200, style: { fill: 'blue' } },
      { id: 'c5', type: 'rect', x: 644, y: 88, w: 132, h: 200, style: { fill: 'green' } },
      {
        id: 'k', type: 'text', x: 24, y: 312, w: 752, h: 140,
        props: { text: 'Right green button: next page\nLeft button: previous page\nMiddle button: refresh', size: 28, lineHeight: 1.4 },
      },
    ],
  },
  {
    id: 'test-text',
    name: 'Test 2: text',
    elements: [
      { id: 'h', type: 'rect', x: 0, y: 0, w: 800, h: 64, style: { fill: 'black' } },
      { id: 'ht', type: 'text', x: 24, y: 0, w: 752, h: 64, props: { text: 'inkhub · test 2/3 · text', size: 32, bold: true, color: 'white', valign: 'middle' } },
      {
        id: 'b', type: 'text', x: 24, y: 88, w: 752, h: 360,
        props: { text: 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs: 0123456789 € °C.', size: 88, minSize: 18, autoscale: true, valign: 'middle' },
      },
    ],
  },
  {
    id: 'test-patterns',
    name: 'Test 3: patterns',
    elements: [
      { id: 'h', type: 'text', x: 24, y: 16, w: 752, h: 56, props: { text: 'inkhub · test 3/3 · patterns and shapes', size: 36, bold: true, color: 'blue' } },
      { id: 'p1', type: 'rect', x: 24, y: 96, w: 176, h: 176, style: { pattern: { kind: 'checker50', fg: 'black', bg: 'white' }, radius: 16 } },
      { id: 'p2', type: 'ellipse', x: 216, y: 96, w: 176, h: 176, style: { pattern: { kind: 'checker50', fg: 'red', bg: 'yellow' } } },
      { id: 'p3', type: 'rect', x: 408, y: 96, w: 176, h: 176, style: { pattern: { kind: 'hatch', fg: 'blue', bg: 'white' }, stroke: 'blue', strokeWidth: 3 } },
      { id: 'p4', type: 'ellipse', x: 600, y: 96, w: 176, h: 176, style: { fill: 'green', stroke: 'black', strokeWidth: 4 } },
      { id: 'l', type: 'line', x: 24, y: 320, w: 752, h: 0, props: { x2: 752, y2: 0 }, style: { stroke: 'red', strokeWidth: 6, dash: [24, 12] } },
      { id: 't', type: 'text', x: 24, y: 350, w: 752, h: 100, props: { text: 'Gray = black/white checkerboard, orange = red/yellow.', size: 30 } },
    ],
  },
];

/** Page shown when the device has nothing to display. */
export function placeholderPage(deviceName: string): PageInput {
  return {
    id: '__placeholder',
    name: 'No page',
    elements: [
      { id: 't', type: 'text', x: 40, y: 140, w: 720, h: 80, props: { text: 'No published page', size: 44, bold: true, align: 'center' } },
      { id: 's', type: 'text', x: 40, y: 230, w: 720, h: 60, props: { text: `${deviceName} · inkhub`, size: 26, align: 'center' } },
    ],
  };
}
