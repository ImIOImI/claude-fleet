import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GITHUB_AGENT_MAX_MINUTES,
  DEFAULT_GITHUB_TOKEN_MINUTES,
  MAX_GITHUB_TOKEN_MINUTES,
  parseRequestedTokenMinutes,
  resolveGithubTokenLifetime,
  sanitizeGithubTokenLifetime,
  validateGithubTokenLifetime
} from './githubTokenTypes';

describe('workspace token lifetime', () => {
  it('defaults to 15 minutes with a 120-minute agent maximum', () => {
    expect(resolveGithubTokenLifetime(undefined, undefined)).toEqual({ minutes: DEFAULT_GITHUB_TOKEN_MINUTES, agentMaxMinutes: DEFAULT_GITHUB_AGENT_MAX_MINUTES });
    expect(DEFAULT_GITHUB_TOKEN_MINUTES).toBe(15);
    expect(DEFAULT_GITHUB_AGENT_MAX_MINUTES).toBe(120);
  });

  it('takes each value from the workspace, else the global setting, else the default', () => {
    expect(resolveGithubTokenLifetime({ minutes: 5 }, { agentMaxMinutes: 60 })).toEqual({ minutes: 5, agentMaxMinutes: 60 });
    expect(resolveGithubTokenLifetime({ minutes: 5, agentMaxMinutes: 30 }, { minutes: 20 })).toEqual({ minutes: 20, agentMaxMinutes: 30 });
  });

  it('never resolves a maximum below the lifetime', () => {
    expect(resolveGithubTokenLifetime({ agentMaxMinutes: 30 }, { minutes: 90 })).toEqual({ minutes: 90, agentMaxMinutes: 90 });
  });

  it('validates whole minutes from 1 to 480 and a maximum not below the lifetime', () => {
    expect(validateGithubTokenLifetime({ minutes: 1, agentMaxMinutes: 480 })).toEqual({ minutes: 1, agentMaxMinutes: 480 });
    expect(validateGithubTokenLifetime({ minutes: 30 })).toEqual({ minutes: 30 });
    expect(validateGithubTokenLifetime({})).toEqual({});
    expect(() => validateGithubTokenLifetime({ minutes: 0 })).toThrow(/1.480/);
    expect(() => validateGithubTokenLifetime({ minutes: MAX_GITHUB_TOKEN_MINUTES + 1 })).toThrow(/1.480/);
    expect(() => validateGithubTokenLifetime({ minutes: 1.5 })).toThrow(/whole/);
    expect(() => validateGithubTokenLifetime({ minutes: 60, agentMaxMinutes: 30 })).toThrow(/maximum/i);
    expect(() => validateGithubTokenLifetime('15')).toThrow();
  });

  it('reads anything invalid on disk as no override', () => {
    expect(sanitizeGithubTokenLifetime({ minutes: 10 })).toEqual({ minutes: 10 });
    expect(sanitizeGithubTokenLifetime({ minutes: -1 })).toBeUndefined();
    expect(sanitizeGithubTokenLifetime({})).toBeUndefined();
    expect(sanitizeGithubTokenLifetime(null)).toBeUndefined();
  });

  it('parses an agent request from CLAUDE_FLEET_GH_TOKEN_MINUTES', () => {
    expect(parseRequestedTokenMinutes(45)).toBe(45);
    expect(parseRequestedTokenMinutes('45')).toBe(45);
    expect(parseRequestedTokenMinutes(' 90 ')).toBe(90);
    expect(parseRequestedTokenMinutes('0')).toBeNull();
    expect(parseRequestedTokenMinutes('481')).toBe(MAX_GITHUB_TOKEN_MINUTES);
    expect(parseRequestedTokenMinutes('1h')).toBeNull();
    expect(parseRequestedTokenMinutes(undefined)).toBeNull();
    expect(parseRequestedTokenMinutes('')).toBeNull();
  });
});
