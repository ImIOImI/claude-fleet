// Two minute fields: how long a workspace GitHub token lives, and the longest an
// agent may ask for without the user approving it (CLAUDE_FLEET_GH_TOKEN_MINUTES).
// Empty inherits: the placeholders show the value that applies.
import type { GithubTokenLifetime } from '../../../preload';
import { MAX_GITHUB_TOKEN_MINUTES, MIN_GITHUB_TOKEN_MINUTES } from '../../../preload/githubTokenTypes';
import type { LifetimeDraft } from '../githubTokenLifetimeView';

interface Props {
  idPrefix: string;
  draft: LifetimeDraft;
  onDraft: (d: LifetimeDraft) => void;
  /** What an empty field means (the global setting, or the defaults). */
  inherited: GithubTokenLifetime;
  /** e.g. "global" or "default". */
  inheritedLabel: string;
  disabled?: boolean;
}

export function GithubTokenLifetimeFields({ idPrefix, draft, onDraft, inherited, inheritedLabel, disabled }: Props) {
  const input = (key: keyof LifetimeDraft, label: string, fallback: number) => (
    <label className="gh-lifetime-field" htmlFor={`${idPrefix}-${key}`}>
      <span className="gh-req-lbl">{label}</span>
      <span className="gh-lifetime-input">
        <input
          id={`${idPrefix}-${key}`}
          type="number"
          min={MIN_GITHUB_TOKEN_MINUTES}
          max={MAX_GITHUB_TOKEN_MINUTES}
          step={1}
          value={draft[key]}
          placeholder={`${fallback} (${inheritedLabel})`}
          disabled={disabled}
          onChange={(e) => onDraft({ ...draft, [key]: e.target.value })}
        />
        <span className="form-hint">min</span>
      </span>
    </label>
  );
  return (
    <div className="gh-lifetime">
      {input('minutes', 'Token lifetime', inherited.minutes)}
      {input('agentMaxMinutes', 'Agents may ask for up to', inherited.agentMaxMinutes)}
    </div>
  );
}
