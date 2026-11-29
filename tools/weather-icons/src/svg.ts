/**
 * Minimal SVG tree: parsing via fast-xml-parser (preserveOrder) and our own
 * serialization. Meteocons are a Figma export – only elements and attributes, no text.
 */
import { XMLParser } from 'fast-xml-parser';

export interface SvgNode {
  name: string;
  attrs: Record<string, string>;
  children: SvgNode[];
}

type RawNode = Record<string, unknown> & { ':@'?: Record<string, string> };

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
});

function convert(raw: RawNode): SvgNode | null {
  const name = Object.keys(raw).find((k) => k !== ':@');
  if (!name) return null;
  if (name === '#text') {
    const text = String((raw[name] as unknown) ?? '').trim();
    if (text) throw new Error(`SVG: unexpected text "${text.slice(0, 40)}"`);
    return null;
  }
  if (name.startsWith('?') || name === '#comment') return null;
  const children = (raw[name] as RawNode[]).map(convert).filter((n): n is SvgNode => n !== null);
  return { name, attrs: { ...(raw[':@'] ?? {}) }, children };
}

export function parseSvg(text: string): SvgNode {
  const roots = (parser.parse(text) as RawNode[]).map(convert).filter((n): n is SvgNode => n !== null);
  const svg = roots.find((n) => n.name === 'svg');
  if (!svg || roots.length !== 1) throw new Error('SVG: expected a single root <svg>');
  return svg;
}

const esc = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

export function serializeSvg(node: SvgNode, depth = 0): string {
  const attrs = Object.entries(node.attrs)
    .map(([k, v]) => ` ${k}="${esc(v)}"`)
    .join('');
  if (node.children.length === 0) return `<${node.name}${attrs}/>`;
  const inner = node.children.map((c) => serializeSvg(c, depth + 1)).join('\n');
  return `<${node.name}${attrs}>\n${inner}\n</${node.name}>`;
}

/** Walks the tree; `chain` = ids of the ancestors and the node itself (outside in), `ctx` = mask/clipPath/defs. */
export function walk(
  node: SvgNode,
  fn: (node: SvgNode, chain: string[], inside: Set<string>) => void,
  chain: string[] = [],
  inside: Set<string> = new Set(),
): void {
  const ownChain = node.attrs.id !== undefined ? [...chain, node.attrs.id] : chain;
  fn(node, ownChain, inside);
  const nextInside = ['mask', 'clipPath', 'defs'].includes(node.name) ? new Set([...inside, node.name]) : inside;
  for (const c of node.children) walk(c, fn, ownChain, nextInside);
}

/** Removes children for which `drop` returns true (recursively). */
export function prune(node: SvgNode, drop: (n: SvgNode) => boolean): void {
  node.children = node.children.filter((c) => !drop(c));
  for (const c of node.children) prune(c, drop);
}
