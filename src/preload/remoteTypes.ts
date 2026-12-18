// remote:* IPC payloads (add a remote workspace). No token ever appears here.

export type RemoteTier = 'read' | 'steer' | 'session';

/** The host closed a live remote socket (4401 `unauthorized`, 4403 `forbidden`), restarted its session (`restarted`), or the socket dropped without a host verdict (`dropped`). */
export type PtyEndReason = 'unauthorized' | 'forbidden' | 'restarted' | 'dropped';

/** Payload of `pty:end:<id>`. */
export interface PtyEndInfo {
  reason?: PtyEndReason;
}

export interface RemoteProbeOk {
  ok: true;
  /** Canonical URL the bookmark will store. */
  url: string;
  workspace: { id: string; name: string; description: string | null; color: { hue: number } | null };
  user: { login: string; name: string | null; avatarUrl: string | null };
  tier: RemoteTier;
  /** Plain-http warning for a non-loopback host, else null. */
  warning: string | null;
  /** A bookmark for this workspace id already exists. */
  existing: boolean;
  /** The existing bookmark's URL when it differs from `url`; adding then needs `sameHostNewAddress`. */
  existingUrl: string | null;
}

export type RemoteProbeErrorKind =
  | 'invalid-url'
  | 'not-signed-in'
  | 'unreachable'
  | 'unauthorized'
  | 'forbidden'
  | 'sso'
  | 'standby'
  | 'protocol'
  /** The host's id is already a workspace on this computer that is not a remote bookmark. */
  | 'clash'
  /** The host's id is bookmarked at another URL and `sameHostNewAddress` was not set. */
  | 'moved'
  /** The user declined main's confirm (sending the token, or moving a bookmark). */
  | 'declined';

export interface RemoteProbeErr {
  ok: false;
  kind: RemoteProbeErrorKind;
  message: string;
  /** kind 'sso': GitHub's authorise URL when known. */
  ssoUrl?: string | null;
  /** kind 'moved': the URL the bookmark has now. */
  existingUrl?: string;
}

export type RemoteProbe = RemoteProbeOk | RemoteProbeErr;

export interface RemoteAddOptions {
  /** Confirmed: the bookmarked workspace moved to this URL. */
  sameHostNewAddress?: boolean;
}

export interface RemoteLiveSession {
  id: string;
  alive: boolean;
  /** The viewer created it (host-reported; the host still decides CLOSE). */
  mine: boolean;
}

export interface RemoteRestartOptions {
  /** Start a new conversation under the same broker id instead of resuming the host-known one. */
  fresh?: boolean;
}

/** An attach after a host restart found no session: the restart's CREATE failed. Main throws it; the tab shows its ended card. */
export const RESTART_NOT_RUNNING = "The restart didn't start claude on the host. Resume the conversation or start a new session.";

export type RemoteRestartErrorKind = 'no-conversation' | 'draining' | 'forbidden' | 'gone' | 'failed';

export interface RemoteRestartErr {
  ok: false;
  kind: RemoteRestartErrorKind;
  /** Host text, redacted, one line. */
  message: string;
}

export type RemoteRestartResult = { ok: true; replayed: boolean; fresh: boolean } | RemoteRestartErr;

/** A remote host's view of its workspace pod (`broker:drain`, D152). Times are epoch ms. */
export interface RemoteDrain {
  phase: 'serving' | 'draining' | 'unknown';
  softAt: number | null;
  hardAt: number | null;
  instance: string | null;
}
