import type { Theme, ThemeVariant } from "./theme-context";

/** Every color a custom theme can change, as `--dv-<key>` in styles.css. */
export const COLOR_GROUPS = [
  {
    title: "Fondos y bordes",
    fields: [
      ["bg", "Fondo"],
      ["bg-soft", "Fondo suave"],
      ["panel", "Panel"],
      ["panel-2", "Panel secundario / hover"],
      ["border", "Borde"],
      ["border-strong", "Borde fuerte"],
    ],
  },
  {
    title: "Texto",
    fields: [
      ["text", "Texto"],
      ["text-dim", "Texto secundario"],
      ["text-mute", "Texto apagado"],
    ],
  },
  {
    title: "Acento y estados",
    fields: [
      ["accent", "Acento"],
      ["accent-fg", "Texto sobre acento"],
      ["accent-2", "Acento secundario"],
      ["ok", "Éxito"],
      ["warn", "Advertencia"],
      ["danger", "Peligro"],
    ],
  },
  {
    title: "Etiquetas y avisos",
    fields: [
      ["tone-neutral-bg", "Neutro · fondo"],
      ["tone-neutral-fg", "Neutro · texto"],
      ["tone-neutral-bd", "Neutro · borde"],
      ["tone-success-bg", "Éxito · fondo"],
      ["tone-success-fg", "Éxito · texto"],
      ["tone-success-bd", "Éxito · borde"],
      ["tone-warn-bg", "Advertencia · fondo"],
      ["tone-warn-fg", "Advertencia · texto"],
      ["tone-warn-bd", "Advertencia · borde"],
      ["tone-danger-bg", "Peligro · fondo"],
      ["tone-danger-fg", "Peligro · texto"],
      ["tone-danger-bd", "Peligro · borde"],
      ["tone-info-bg", "Info · fondo"],
      ["tone-info-fg", "Info · texto"],
      ["tone-info-bd", "Info · borde"],
      ["tone-accent-bg", "Acento · fondo"],
      ["tone-accent-fg", "Acento · texto"],
      ["tone-accent-bd", "Acento · borde"],
    ],
  },
] as const;

export type ColorKey = (typeof COLOR_GROUPS)[number]["fields"][number][0];

export const COLOR_KEYS: ColorKey[] = COLOR_GROUPS.flatMap((g) =>
  g.fields.map((f) => f[0]),
);

export type FontKey = "ui" | "display" | "code";

/** Numeric settings and their accepted range. Scales are percentages. */
export const NUMBER_RANGES = {
  fontScale: { min: 80, max: 140 },
  codeScale: { min: 80, max: 180 },
  radius: { min: 0, max: 20 },
} as const;

/** A user-made theme: a built-in preset plus the values changed on top of it.
 * Anything not set keeps following the preset. */
export interface CustomTheme {
  id: string;
  name: string;
  theme: Theme;
  variant: ThemeVariant;
  /** `#rrggbb` by color key. */
  colors: Partial<Record<ColorKey, string>>;
  /** Font family names (a single family, without fallbacks). */
  fonts: Partial<Record<FontKey, string>>;
  fontScale?: number;
  codeScale?: number;
  radius?: number;
}

/** Names of the CSS properties customThemeVars may return: what has to be
 * cleared from <html> when going back to a preset. */
export const MANAGED_PROPERTIES: string[] = [
  ...COLOR_KEYS.map((k) => `--dv-${k}`),
  "--dv-accent-rgb",
  "--dv-glow-2-rgb",
  "--dv-sans",
  "--dv-serif",
  "--dv-mono",
  "--dv-font-ui",
  "--dv-font-display",
  "--dv-font-code",
  "--dv-font-scale",
  "--dv-code-scale",
  "--dv-radius",
  "--dv-radius-card",
  "--dv-radius-pill",
  "color-scheme",
];

const HEX = /^#[0-9a-f]{6}$/i;

/** Accepts `#rgb` / `#rrggbb`, with or without `#`. Null when invalid. */
export function normalizeHex(input: string): string | null {
  let h = input.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{3}$/.test(h)) h = [...h].map((c) => c + c).join("");
  return /^[0-9a-f]{6}$/.test(h) ? `#${h}` : null;
}

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio (1–21). */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function isDarkColor(hex: string): boolean {
  return contrast(hex, "#ffffff") > contrast(hex, "#000000");
}

/** Turns a CSS color (`#hex`, `rgb()`, `rgba()`) into the opaque `#rrggbb` it
 * looks like over `over` — <input type="color"> has no alpha. */
export function flattenColor(css: string, over: string): string {
  const hex = normalizeHex(css);
  if (hex) return hex;
  const parts = css.match(/^\s*rgba?\(([^)]+)\)\s*$/)?.[1]?.split(/[\s,/]+/).filter(Boolean).map(Number);
  if (!parts || parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return over;
  const alpha = parts[3] ?? 1;
  const back = hexToRgb(over);
  return `#${back
    .map((b, i) => Math.round(parts[i]! * alpha + b * (1 - alpha)).toString(16).padStart(2, "0"))
    .join("")}`;
}

const FONT_FALLBACK: Record<FontKey, string> = {
  ui: "system-ui, sans-serif",
  display: "system-ui, sans-serif",
  code: "ui-monospace, Menlo, Consolas, monospace",
};
const GENERIC_FONTS = new Set(["system-ui", "ui-monospace", "serif", "sans-serif", "monospace"]);

function cleanFont(name: string): string {
  return name.replace(/["'\\;{}<>,]/g, "").trim().slice(0, 80);
}

function fontStack(kind: FontKey, name: string): string {
  const clean = cleanFont(name);
  return `${GENERIC_FONTS.has(clean) ? clean : `"${clean}"`}, ${FONT_FALLBACK[kind]}`;
}

/** CSS properties to set on <html>, on top of the preset's own rules. */
export function customThemeVars(t: CustomTheme): Record<string, string> {
  const vars: Record<string, string> = {};
  const c = t.colors;

  // Colors that go together follow the one that was changed; an explicit
  // choice below wins.
  if (c.accent) {
    vars["--dv-accent-rgb"] = hexToRgb(c.accent).join(", ");
    vars["--dv-accent-fg"] = isDarkColor(c.accent) ? "#ffffff" : "#000000";
  }
  if (c["accent-2"]) vars["--dv-glow-2-rgb"] = hexToRgb(c["accent-2"]).join(", ");
  for (const [state, tone] of [["ok", "success"], ["warn", "warn"], ["danger", "danger"]] as const) {
    const color = c[state];
    if (!color) continue;
    const rgb = hexToRgb(color).join(", ");
    vars[`--dv-tone-${tone}-bg`] = `rgba(${rgb}, 0.12)`;
    vars[`--dv-tone-${tone}-fg`] = color;
    vars[`--dv-tone-${tone}-bd`] = `rgba(${rgb}, 0.35)`;
  }
  if (c.bg) vars["color-scheme"] = isDarkColor(c.bg) ? "dark" : "light";
  for (const k of COLOR_KEYS) {
    const color = c[k];
    if (color) vars[`--dv-${k}`] = color;
  }

  // styles.css uses both the family (--dv-mono) and the role (--dv-font-code).
  for (const [kind, family] of [["ui", "sans"], ["display", "serif"], ["code", "mono"]] as const) {
    const name = t.fonts[kind];
    if (!name || !cleanFont(name)) continue;
    vars[`--dv-${family}`] = vars[`--dv-font-${kind}`] = fontStack(kind, name);
  }

  if (t.fontScale !== undefined) vars["--dv-font-scale"] = String(t.fontScale / 100);
  if (t.codeScale !== undefined) vars["--dv-code-scale"] = String(t.codeScale / 100);
  if (t.radius !== undefined) {
    vars["--dv-radius"] = `${t.radius}px`;
    vars["--dv-radius-card"] = t.radius === 0 ? "0px" : `${t.radius + 2}px`;
    vars["--dv-radius-pill"] = t.radius === 0 ? "0px" : "999px";
  }
  return vars;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validates a theme read from storage, dropping whatever isn't usable. */
export function parseCustomTheme(
  raw: unknown,
  presets: Record<Theme, readonly ThemeVariant[]>,
): CustomTheme | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null;
  if (raw.theme !== "minimal" && raw.theme !== "hacker") return null;
  const variants = presets[raw.theme];
  const out: CustomTheme = {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : "Mi tema",
    theme: raw.theme,
    variant: variants.find((v) => v === raw.variant) ?? variants[0]!,
    colors: {},
    fonts: {},
  };
  if (isRecord(raw.colors)) {
    for (const k of COLOR_KEYS) {
      const v = raw.colors[k];
      if (typeof v === "string" && HEX.test(v)) out.colors[k] = v;
    }
  }
  if (isRecord(raw.fonts)) {
    for (const k of ["ui", "display", "code"] as const) {
      const v = raw.fonts[k];
      if (typeof v === "string" && cleanFont(v)) out.fonts[k] = v;
    }
  }
  for (const k of ["fontScale", "codeScale", "radius"] as const) {
    const v = raw[k];
    const { min, max } = NUMBER_RANGES[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.min(max, Math.max(min, v));
  }
  return out;
}
