import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { lookupMock, logErrorMock } = vi.hoisted(() => ({ lookupMock: vi.fn(), logErrorMock: vi.fn() }));

vi.mock('./db.js', () => ({ lookupResumableBrokerSession: lookupMock }));
vi.mock('./errorLog.js', () => ({ logError: logErrorMock }));

import { _setResumeLookupTimeoutForTest, autoResumeOf } from './autoResume.js';

beforeEach(() => {
  lookupMock.mockReset();
  logErrorMock.mockReset();
});

afterEach(() => _setResumeLookupTimeoutForTest(3000));

describe('autoResumeOf', () => {
  it('resumes the tab’s mapped conversation when its process is gone', async () => {
    lookupMock.mockResolvedValue('mapped-uuid');
    expect(await autoResumeOf('ws', 'tab', undefined, false)).toBe('mapped-uuid');
    expect(lookupMock).toHaveBeenCalledWith('ws', 'tab');
  });

  it('an explicit target wins without a lookup', async () => {
    expect(await autoResumeOf('ws', 'tab', 'explicit', false)).toBe('explicit');
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('a live pty never resumes', async () => {
    expect(await autoResumeOf('ws', 'tab', undefined, true)).toBeUndefined();
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('no resumable mapping spawns fresh', async () => {
    lookupMock.mockResolvedValue(null);
    expect(await autoResumeOf('ws', 'tab', undefined, false)).toBeUndefined();
  });

  it('a failing lookup spawns fresh', async () => {
    lookupMock.mockRejectedValue(new Error('db dormant'));
    expect(await autoResumeOf('ws', 'tab', undefined, false)).toBeUndefined();
  });

  it('a slow lookup times out to a fresh spawn and logs once', async () => {
    _setResumeLookupTimeoutForTest(10);
    lookupMock.mockReturnValue(new Promise(() => {}));
    expect(await autoResumeOf('ws', 'tab', undefined, false)).toBeUndefined();
    expect(await autoResumeOf('ws', 'tab2', undefined, false)).toBeUndefined();
    expect(logErrorMock).toHaveBeenCalledTimes(1);
    expect(logErrorMock.mock.calls[0][0]).toMatchObject({ type: 'resume-lookup-timeout', workspaceId: 'ws' });
  });
});
