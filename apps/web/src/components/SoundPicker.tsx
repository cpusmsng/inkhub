import { JINGLE_IDS, JINGLES, type JingleId } from '@inkhub/protocol';
import { Play } from 'lucide-react';
import { useId } from 'react';
import { IconButton } from '../ui/Button';

/**
 * Sound picker for new content + a preview in the browser (WebAudio from the same tones the
 * device buzzer gets; a square wave sounds similar to a piezo).
 */

export type SoundValue = JingleId | 'none' | 'default';

let ctx: AudioContext | null = null;

export function playJingle(id: JingleId): void {
  ctx ??= new AudioContext();
  const ac = ctx;
  void ac.resume();
  let t = ac.currentTime + 0.02;
  for (const [hz, ms] of JINGLES[id].notes) {
    const dur = ms / 1000;
    if (hz > 0) {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'square';
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0.06, t);
      gain.gain.setValueAtTime(0.06, t + dur - 0.01);
      gain.gain.linearRampToValueAtTime(0, t + dur);
      osc.connect(gain).connect(ac.destination);
      osc.start(t);
      osc.stop(t + dur);
    }
    t += dur;
  }
}

export function SoundPicker({
  value,
  onChange,
  label = 'Sound when shown',
  allowDefault = true,
}: {
  value: SoundValue;
  onChange: (v: SoundValue) => void;
  label?: string;
  allowDefault?: boolean;
}) {
  const id = useId();
  return (
    <div className="ui-field">
      <label className="ui-label" htmlFor={id}>
        {label}
      </label>
      <span style={{ display: 'flex', gap: 6 }}>
        <select id={id} className="ui-input" style={{ height: 36 }} value={value} onChange={(e) => onChange(e.target.value as SoundValue)}>
          {allowDefault && <option value="default">Device default</option>}
          <option value="none">No sound</option>
          {JINGLE_IDS.map((j) => (
            <option key={j} value={j}>
              {JINGLES[j].label}
            </option>
          ))}
        </select>
        <IconButton
          outline
          aria-label="Play preview"
          disabled={value === 'none' || value === 'default'}
          onClick={() => value !== 'none' && value !== 'default' && playJingle(value)}
        >
          <Play size={16} strokeWidth={1.8} />
        </IconButton>
      </span>
    </div>
  );
}
