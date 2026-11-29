import type { CSSProperties } from 'react';

/**
 * Display frame. Content = PNG from the server (`image-rendering: pixelated`).
 * Sizes: hero (padding 18), card (5 px frame), thumb (3 px).
 */
export function DeviceFrame(props: { src: string | null; alt: string; size?: 'hero' | 'card' | 'thumb'; portrait?: boolean; style?: CSSProperties; className?: string }) {
  const size = props.size ?? 'card';
  return (
    <div className={['ui-frame', size === 'card' ? '' : size, props.portrait ? 'portrait' : '', props.className ?? ''].filter(Boolean).join(' ')} style={props.style}>
      <div className="ui-frame-screen">{props.src && <img src={props.src} alt={props.alt} loading="lazy" decoding="async" />}</div>
    </div>
  );
}

export type PreviewPalette = 'perceived' | 'ideal';

/** The "As on the panel / Ideal colors" toggle is remembered for the whole app. */
export function readPalette(): PreviewPalette {
  try {
    return localStorage.getItem('inkhub-palette') === 'ideal' ? 'ideal' : 'perceived';
  } catch {
    return 'perceived';
  }
}

export function savePalette(p: PreviewPalette) {
  try {
    localStorage.setItem('inkhub-palette', p);
  } catch {
    /* private window */
  }
}
