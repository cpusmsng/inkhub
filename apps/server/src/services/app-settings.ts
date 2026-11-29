import type { Db } from '../db/index.js';
import type { Clock } from './display.js';
import { KvStore } from './kv.js';

/**
 * Server settings an admin can change in the web (Data sources), stored in `kv`. The env
 * values (`VOICE_LANGUAGE`, `WARNINGS_COUNTRY`) are only the defaults until someone saves a
 * value in the web.
 */

const VOICE_KEY = 'settings.voice_language';
const WARNINGS_KEY = 'settings.warnings_country';

/** Languages offered for speech-to-text (ISO 639-1); the API accepts more, these are common ones. */
export const VOICE_LANGUAGES: readonly { code: string; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'zh', name: 'Chinese' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'nl', name: 'Dutch' },
  { code: 'pl', name: 'Polish' },
  { code: 'cs', name: 'Czech' },
  { code: 'sk', name: 'Slovak' },
  { code: 'hu', name: 'Hungarian' },
  { code: 'sv', name: 'Swedish' },
  { code: 'da', name: 'Danish' },
  { code: 'fi', name: 'Finnish' },
  { code: 'no', name: 'Norwegian' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'uk', name: 'Ukrainian' },
];

/**
 * MeteoAlarm country feeds (`https://feeds.meteoalarm.org/api/v1/warnings/feeds-<name>`). Europe
 * only – outside Europe leave warnings off. Suggestions; any feed name can be typed.
 */
export const METEOALARM_COUNTRIES: readonly string[] = [
  'austria',
  'belgium',
  'croatia',
  'czechia',
  'denmark',
  'estonia',
  'finland',
  'france',
  'germany',
  'greece',
  'hungary',
  'ireland',
  'italy',
  'latvia',
  'lithuania',
  'luxembourg',
  'netherlands',
  'norway',
  'poland',
  'portugal',
  'romania',
  'slovakia',
  'slovenia',
  'spain',
  'sweden',
  'switzerland',
  'united-kingdom',
];

export const VOICE_LANGUAGE_RE = /^[a-z]{2}$/;
export const WARNINGS_COUNTRY_RE = /^([a-z-]{2,40})?$/;

export class AppSettings {
  private readonly kv: KvStore;

  constructor(
    db: Db,
    now: Clock,
    private readonly defaults: { voiceLanguage: string; warningsCountry: string },
  ) {
    this.kv = new KvStore(db, now);
  }

  /** Speech-to-text language (ISO 639-1). */
  voiceLanguage(): string {
    return this.kv.get(VOICE_KEY)?.value || this.defaults.voiceLanguage;
  }

  /** MeteoAlarm feed name; '' = weather warnings off. */
  warningsCountry(): string {
    const row = this.kv.get(WARNINGS_KEY);
    return row ? row.value : this.defaults.warningsCountry;
  }

  /** null = back to the env default */
  set(patch: { voiceLanguage?: string | null; warningsCountry?: string | null }): void {
    if (patch.voiceLanguage !== undefined) {
      if (patch.voiceLanguage === null) this.kv.delete(VOICE_KEY);
      else this.kv.set(VOICE_KEY, patch.voiceLanguage);
    }
    if (patch.warningsCountry !== undefined) {
      if (patch.warningsCountry === null) this.kv.delete(WARNINGS_KEY);
      else this.kv.set(WARNINGS_KEY, patch.warningsCountry);
    }
  }

  view() {
    return {
      voiceLanguage: this.voiceLanguage(),
      voiceLanguageDefault: this.defaults.voiceLanguage,
      voiceLanguages: VOICE_LANGUAGES,
      warningsCountry: this.warningsCountry(),
      warningsCountryDefault: this.defaults.warningsCountry,
      warningsCountries: METEOALARM_COUNTRIES,
    };
  }
}
