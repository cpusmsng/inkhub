import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, type GeneralSettings } from '../api';
import { useAppState } from '../app-state';
import { Button } from '../ui/Button';
import { Field } from '../ui/Field';
import { useToast } from '../ui/Toast';

/** Shared query + save for the admin's general settings (speech-to-text language, MeteoAlarm country). */
function useGeneralSettings() {
  const { isAdmin } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['general-settings'], queryFn: api.generalSettings, enabled: isAdmin });
  const save = useMutation({
    mutationFn: api.saveGeneralSettings,
    onSuccess: (data: GeneralSettings) => {
      qc.setQueryData(['general-settings'], data);
      toast({ text: 'Saved' });
    },
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  return { isAdmin, q, save };
}

const countryLabel = (c: string) => c.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

/** Speech-to-text language for voice notes (green button) and savings voice commands. */
export function VoiceLanguageSetting() {
  const { isAdmin, q, save } = useGeneralSettings();
  if (!isAdmin || !q.data) return null;
  const d = q.data;
  const known = d.voiceLanguages.some((l) => l.code === d.voiceLanguage);
  return (
    <div className="stack-sm">
      <Field label="Speech language">
        {(id) => (
          <select id={id} className="ui-input" value={d.voiceLanguage} disabled={save.isPending} onChange={(e) => save.mutate({ voiceLanguage: e.target.value === d.voiceLanguageDefault ? null : e.target.value })}>
            {!known && <option value={d.voiceLanguage}>{d.voiceLanguage}</option>}
            {d.voiceLanguages.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name}
                {l.code === d.voiceLanguageDefault ? ' (server default)' : ''}
              </option>
            ))}
          </select>
        )}
      </Field>
      <p className="meta">
        The language the server expects when it transcribes a voice note (applies to all voice notes, not only savings). The savings voice commands understand
        English phrases; in another language voice notes still go to the board as text.
      </p>
    </div>
  );
}

/** MeteoAlarm country feed for the Weather warnings widget; empty = off (Europe only). */
export function WarningsCountrySetting() {
  const { isAdmin, q, save } = useGeneralSettings();
  const [value, setValue] = useState('');
  useEffect(() => setValue(q.data?.warningsCountry ?? ''), [q.data?.warningsCountry]);
  if (!isAdmin || !q.data) return null;
  const d = q.data;
  const dirty = value.trim().toLowerCase() !== d.warningsCountry;
  return (
    <div className="stack-sm">
      <form
        className="src-inline"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) save.mutate({ warningsCountry: value.trim().toLowerCase() });
        }}
      >
        <Field label="MeteoAlarm country" className="grow">
          {(id) => (
            <>
              <input id={id} className="ui-input" list={`${id}-list`} value={value} onChange={(e) => setValue(e.target.value)} placeholder="off – e.g. germany" maxLength={40} />
              <datalist id={`${id}-list`}>
                {d.warningsCountries.map((c) => (
                  <option key={c} value={c}>
                    {countryLabel(c)}
                  </option>
                ))}
              </datalist>
            </>
          )}
        </Field>
        <Button type="submit" disabled={!dirty || save.isPending}>
          Save
        </Button>
        {d.warningsCountry && (
          <Button type="button" disabled={save.isPending} onClick={() => save.mutate({ warningsCountry: '' })}>
            Turn off
          </Button>
        )}
      </form>
      <p className="meta">
        {d.warningsCountry ? `Warnings come from MeteoAlarm for ${countryLabel(d.warningsCountry)}.` : 'Weather warnings are off.'} MeteoAlarm covers European countries only
        (the feed name as in feeds.meteoalarm.org, e.g. germany, united-kingdom); elsewhere leave it off.
      </p>
    </div>
  );
}
