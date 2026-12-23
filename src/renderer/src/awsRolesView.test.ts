import { describe, expect, it } from 'vitest';
import { arnParts, draftFromRole, formatDuration, parseDuration, roleFromDraft, usedByLabel } from './awsRolesView';

describe('durations', () => {
  it('formats', () => {
    expect(formatDuration(3600)).toBe('1h');
    expect(formatDuration(2700)).toBe('45m');
    expect(formatDuration(900)).toBe('15m');
  });
  it.each([
    ['1h', 3600],
    ['45m', 2700],
    ['45 min', 2700],
    ['30', 1800],
    ['1h 0m', 3600],
    [' 1H ', 3600]
  ])('parses %s', (raw, sec) => {
    expect(parseDuration(raw)).toBe(sec);
  });
  it.each(['', 'h', 'soon', '1.5h'])('rejects %s', (raw) => {
    expect(parseDuration(raw)).toBeNull();
  });
});

it('round-trips a role through a draft', () => {
  const role = { name: 'ro', roleArn: 'arn:aws:iam::123456789012:role/x', region: 'us-east-1', durationSec: 2700 };
  expect(roleFromDraft(draftFromRole(role))).toEqual({ role });
  expect(roleFromDraft({ ...draftFromRole(role), duration: 'later' })).toEqual({ error: 'Enter a duration like 1h or 45m.' });
});

it('labels usage', () => {
  expect(usedByLabel(0)).toBe('unused');
  expect(usedByLabel(1)).toBe('1 workspace');
  expect(usedByLabel(3)).toBe('3 workspaces');
});

it('splits the account out of an ARN', () => {
  expect(arnParts('arn:aws:iam::123456789012:role/fleet-ws-x')).toEqual({ before: 'arn:aws:iam::', account: '123456789012', after: ':role/fleet-ws-x' });
  expect(arnParts('odd')).toEqual({ before: 'odd', account: '', after: '' });
});
