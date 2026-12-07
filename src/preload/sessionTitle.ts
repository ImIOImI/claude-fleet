export function sessionDisplayTitle(s: {
  userSetName: string | null;
  aiTitle: string | null;
  firstUserMessage: string | null;
}): string | null {
  return s.userSetName || s.aiTitle || s.firstUserMessage || null;
}
