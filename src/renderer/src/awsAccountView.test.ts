import { describe, expect, it } from 'vitest';
import { EMPTY_AWS_DRAFT, canSaveDraft, draftSignsOut, sessionLine, signInPage, timeLeft } from './awsAccountView';

const SAVED = { startUrl: 'https://d-1.awsapps.com/start', ssoRegion: 'us-east-1', baseAccountId: '111122223333', basePermissionSet: 'Base' };

describe('awsAccountView', () => {
  it('timeLeft', () => {
    expect(timeLeft(7 * 3600_000 + 42 * 60_000 + 5000, 0)).toBe('7h 42m');
    expect(timeLeft(12 * 60_000, 0)).toBe('12m');
    expect(timeLeft(30_000, 0)).toBe('less than a minute');
  });

  it('sessionLine', () => {
    expect(sessionLine(null, 0)).toBe('session renews until Identity Center ends it');
    expect(sessionLine(3600_000, 0)).toBe('session ends in 1h 0m');
    expect(sessionLine(0, 1)).toBe('session ended');
  });

  it('canSaveDraft needs every field and a change', () => {
    expect(canSaveDraft(EMPTY_AWS_DRAFT, EMPTY_AWS_DRAFT)).toBe(false);
    expect(canSaveDraft({ ...SAVED, basePermissionSet: ' ' }, EMPTY_AWS_DRAFT)).toBe(false);
    expect(canSaveDraft(SAVED, EMPTY_AWS_DRAFT)).toBe(true);
    expect(canSaveDraft({ ...SAVED, startUrl: ` ${SAVED.startUrl} ` }, SAVED)).toBe(false);
    expect(canSaveDraft({ ...SAVED, baseAccountId: '999988887777' }, SAVED)).toBe(true);
  });

  it('draftSignsOut only for start URL or region', () => {
    expect(draftSignsOut({ ...SAVED, basePermissionSet: 'Other' }, SAVED)).toBe(false);
    expect(draftSignsOut({ ...SAVED, ssoRegion: 'eu-west-1' }, SAVED)).toBe(true);
  });

  it('signInPage prefers the pre-filled URL', () => {
    expect(signInPage({ verificationUri: 'https://a/', verificationUriComplete: 'https://a/?user_code=X' })).toBe('https://a/?user_code=X');
    expect(signInPage({ verificationUri: 'https://a/', verificationUriComplete: null })).toBe('https://a/');
  });
});
