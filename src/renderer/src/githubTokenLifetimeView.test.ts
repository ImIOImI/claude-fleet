import { describe, expect, it } from 'vitest';
import { draftFromLifetime, lifetimeFromDraft, minutesLabel, sameLifetime } from './githubTokenLifetimeView';

describe('token lifetime form', () => {
  it('reads empty fields as "use the inherited value"', () => {
    expect(lifetimeFromDraft({ minutes: '', agentMaxMinutes: ' ' })).toEqual({ ok: true, value: {} });
    expect(lifetimeFromDraft({ minutes: '30', agentMaxMinutes: '' })).toEqual({ ok: true, value: { minutes: 30 } });
    expect(lifetimeFromDraft({ minutes: ' 5 ', agentMaxMinutes: '240' })).toEqual({ ok: true, value: { minutes: 5, agentMaxMinutes: 240 } });
  });

  it('explains what is wrong', () => {
    expect(lifetimeFromDraft({ minutes: 'abc', agentMaxMinutes: '' })).toEqual({ ok: false, error: 'Token lifetimes are whole minutes' });
    expect(lifetimeFromDraft({ minutes: '1.5', agentMaxMinutes: '' })).toEqual({ ok: false, error: 'Token lifetimes are whole minutes' });
    expect(lifetimeFromDraft({ minutes: '0', agentMaxMinutes: '' })).toEqual({ ok: false, error: 'Token lifetimes are 1–480 minutes' });
    expect(lifetimeFromDraft({ minutes: '60', agentMaxMinutes: '30' })).toEqual({ ok: false, error: "The agent maximum can't be shorter than the token lifetime" });
  });

  it('round-trips a stored override and compares overrides', () => {
    expect(draftFromLifetime(undefined)).toEqual({ minutes: '', agentMaxMinutes: '' });
    expect(draftFromLifetime({ agentMaxMinutes: 90 })).toEqual({ minutes: '', agentMaxMinutes: '90' });
    expect(sameLifetime(undefined, {})).toBe(true);
    expect(sameLifetime({ minutes: 5 }, { minutes: 5 })).toBe(true);
    expect(sameLifetime({ minutes: 5 }, { minutes: 5, agentMaxMinutes: 30 })).toBe(false);
  });

  it('labels minutes the way the popup and hints show them', () => {
    expect(minutesLabel(15)).toBe('15 min');
    expect(minutesLabel(60)).toBe('1 h');
    expect(minutesLabel(90)).toBe('1 h 30 min');
    expect(minutesLabel(480)).toBe('8 h');
  });
});
