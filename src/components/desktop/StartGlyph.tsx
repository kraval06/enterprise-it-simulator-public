/**
 * The simulator's own Start button mark, shared by the main taskbar and every Remote Desktop session's taskbar: a
 * four-pointed star on a rounded tile. It is deliberately not a vendor logo. Decorative only: the buttons that show it
 * carry their own accessible names.
 */
export function StartGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" aria-hidden focusable="false" data-icon="start">
      <rect x="0.5" y="0.5" width="17" height="17" rx="4.5" fill="#0EA5E9" />
      <path d="M9 3.2l1.35 4.45L14.8 9l-4.45 1.35L9 14.8l-1.35-4.45L3.2 9l4.45-1.35z" fill="#fff" />
      <circle cx="13.6" cy="4.4" r="1.15" fill="#E0F2FE" />
    </svg>
  );
}
