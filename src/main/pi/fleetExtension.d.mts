export const PROVIDER: string;
export function providerFromEnv(env: Record<string, string | undefined>): {
  baseUrl: string;
  api: string;
  apiKey: string;
  authHeader: boolean;
  models: { id: string; contextWindow: number; maxTokens: number }[];
} | null;
export function toTranscriptRecord(entry: unknown, ctx: { sessionId: string; cwd: string }): Record<string, unknown> | null;
export class TranscriptWriter {
  constructor(dir: string, sessionId: string, cwd: string);
  file: string;
  sync(entries: unknown[]): void;
}
export default function fleetExtension(pi: unknown): void;
