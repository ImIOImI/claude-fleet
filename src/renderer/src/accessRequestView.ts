// Pure helpers both access-request popups (GitHub, network) and their grant
// lists share (D260).
import { durationLabel, type AccessGrantDuration } from '../../preload/accessRequests';

export { ACCESS_GRANT_DURATIONS, clockLeft, expiresLabel } from '../../preload/accessRequests';

/** How long Allow and Deny stay disabled after a request (or its content) appears. */
export const ANSWER_ARM_MS = 800;

export function allowLabel(d: AccessGrantDuration): string {
  return d === 'forever' ? 'Allow forever' : `Allow for ${durationLabel(d)}`;
}

/** An IPC rejection as the user should read it. */
export function answerError(e: unknown): string {
  return String(e).replace(/^Error: (?:Error invoking remote method '[^']+': )?(?:Error: )?/, '');
}
