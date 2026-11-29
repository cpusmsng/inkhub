import { describe, expect, it } from 'vitest';
import { href, legacyRedirect, parseRoute } from './router';
import { fold, matchCommand } from './ui/commands';

describe('routing', () => {
  it('new paths', () => {
    expect(parseRoute('#/')).toMatchObject({ name: 'home', id: null });
    expect(parseRoute('')).toMatchObject({ name: 'home' });
    expect(parseRoute('#/pages')).toMatchObject({ name: 'pages', id: null });
    expect(parseRoute('#/pages/test%20x')).toMatchObject({ name: 'editor', id: 'test x' });
    expect(parseRoute('#/schedule').name).toBe('schedule');
    expect(parseRoute('#/device').name).toBe('device');
    expect(parseRoute('#/sources/abc')).toMatchObject({ name: 'sources', id: 'abc' });
    expect(parseRoute('#/?send=1&shared=1').query.get('send')).toBe('1');
    expect(href('editor', 'a b')).toBe('#/pages/a%20b');
    expect(href('home', null, { send: '1' })).toBe('#/?send=1');
  });

  it('old hashes redirect', () => {
    expect(legacyRedirect('#send?shared=1')).toBe('#/?send=1&shared=1');
    expect(legacyRedirect('#send')).toBe('#/?send=1');
    expect(legacyRedirect('#board')).toBe('#/');
    expect(legacyRedirect('#devices')).toBe('#/device');
    expect(legacyRedirect('#pages/kitchen')).toBe('#/pages/kitchen');
    expect(legacyRedirect('#pages')).toBe('#/pages');
    expect(legacyRedirect('#settings/calendar')).toBe('#/sources/calendars');
    expect(legacyRedirect('#settings/sources')).toBe('#/sources/custom');
    expect(legacyRedirect('#settings')).toBe('#/sources');
    expect(legacyRedirect('#calendar/google-ok/abc')).toBe('#/sources/calendars');
    expect(legacyRedirect('#/pages')).toBeNull();
    expect(legacyRedirect('#/?shared=1')).toBeNull();
  });
});

describe('command palette', () => {
  const cmd = (label: string, keywords?: string) => ({ id: label, group: 'Actions' as const, label, keywords, run: () => {} });
  it('searches without diacritics and highlights the match', () => {
    expect(fold('Naïve Façade')).toBe('naive facade');
    expect(matchCommand(cmd('Weather'), 'wea')).toMatchObject({ hit: [0, 3] });
    expect(matchCommand(cmd('Show page Façade'), 'FAC')).toMatchObject({ hit: [10, 13] });
    expect(matchCommand(cmd('New page'), 'weather')).toBeNull();
    // several words: all must match (keywords too)
    expect(matchCommand(cmd('Quiet hours', 'turn on turn off'), 'quiet off')).not.toBeNull();
  });
});
