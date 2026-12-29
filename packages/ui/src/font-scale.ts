/** Font size for inline styles that follows the theme's text scale, like the
 * `calc(Npx * var(--dv-font-scale))` used throughout styles.css. */
export function fs(px: number): string {
  return `calc(${px}px * var(--dv-font-scale))`;
}
