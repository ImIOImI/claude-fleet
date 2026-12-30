// The "Cascade" app mark, full-detail variant, drawn from the same 64-unit
// geometry as scripts/icons/build-icons-html.mjs so the in-app tile matches the
// window/taskbar icon. Keep the two in sync.
const TILE = '#0f2224', EDGE = '#215a5e', TEAL = '#45cfc4';

export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <svg className="brand-mark" viewBox="0 0 64 64" width={size} height={size} aria-hidden="true">
      <rect x=".5" y=".5" width="63" height="63" rx="14.5" fill={TILE} stroke={EDGE} />
      <rect x="22" y="11" width="31" height="24" rx="5" fill={TEAL} opacity=".45" />
      <rect x="16" y="19" width="31" height="24" rx="5" fill={TEAL} opacity=".7" />
      <rect x="10" y="27" width="33" height="26" rx="5" fill={TEAL} />
      <path d="M16 35L22 40L16 45" fill="none" stroke={TILE} strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="25" y="43" width="11" height="3.2" rx="1.6" fill={TILE} />
    </svg>
  );
}
