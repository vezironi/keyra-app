/**
 * Keyra mark: a padlock with two eyes. Same geometry as the app icon
 * (app-icon.svg), drawn in currentColor; the eyes are cut out of the body.
 */
export function LogoMark({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="5 5.75 90 90" fill="none" className={className} aria-hidden="true">
      <path d="M32,46 V31 A18,18 0 0 1 68,31 V46" stroke="currentColor" strokeWidth="11" />
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M36,40 H64 A20,20 0 0 1 84,60 V74 A20,20 0 0 1 64,94 H36 A20,20 0 0 1 16,74 V60 A20,20 0 0 1 36,40 Z M35,66 a5.5,9 0 1 0 11,0 a5.5,9 0 1 0 -11,0 Z M54,66 a5.5,9 0 1 0 11,0 a5.5,9 0 1 0 -11,0 Z"
      />
    </svg>
  );
}
