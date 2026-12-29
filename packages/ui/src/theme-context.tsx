"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  customThemeVars,
  isDarkColor,
  MANAGED_PROPERTIES,
  parseCustomTheme,
  type CustomTheme,
} from "./custom-theme";
import { useIsomorphicLayoutEffect } from "./use-isomorphic-layout-effect";

export type Theme = "minimal" | "hacker";

export type MinimalVariant = "light" | "dark" | "sepia";
export type HackerVariant = "magenta" | "matrix" | "cyan" | "amber";
export type ThemeVariant = MinimalVariant | HackerVariant;

export const THEME_VARIANTS: Record<Theme, readonly ThemeVariant[]> = {
  minimal: ["light", "dark", "sepia"] as const,
  hacker: ["magenta", "matrix", "cyan", "amber"] as const,
};

export const DEFAULT_VARIANT: Record<Theme, ThemeVariant> = {
  minimal: "light",
  hacker: "magenta",
};

const STORAGE_KEY = "dbview.theme";
const VARIANT_KEY_PREFIX = "dbview.themeVariant.";
/** Custom themes: `{ active, last, items }`. */
const CUSTOM_KEY = "dbview.customThemes";
/** The active custom theme already resolved to CSS properties, so the script
 * that runs before React can apply it without knowing how they're derived. */
const CUSTOM_APPLIED_KEY = "dbview.customTheme.applied";

const LIGHT_VARIANTS: readonly ThemeVariant[] = ["light", "sepia"];

interface ThemeCtx {
  /** Preset in use. With a custom theme, the preset it is based on. */
  theme: Theme;
  variant: ThemeVariant;
  variantsForTheme: readonly ThemeVariant[];
  /** Whether the resulting background is dark. */
  isDark: boolean;
  /** Picks a preset (leaves the custom theme, if any). */
  setTheme: (t: Theme) => void;
  setVariant: (v: ThemeVariant) => void;
  toggleTheme: () => void;
  customThemes: CustomTheme[];
  /** Selected custom theme, or null when using a preset. */
  customTheme: CustomTheme | null;
  /** Selects a custom theme; without id, the last one used. */
  selectCustomTheme: (id?: string) => void;
  /** Creates or replaces a custom theme and selects it. */
  saveCustomTheme: (t: CustomTheme) => void;
  deleteCustomTheme: (id: string) => void;
  /** Shows a theme without saving it (null ends the preview). */
  previewCustomTheme: (t: CustomTheme | null) => void;
}

const Ctx = createContext<ThemeCtx | null>(null);

function isVariantFor(theme: Theme, value: string): value is ThemeVariant {
  return (THEME_VARIANTS[theme] as readonly string[]).includes(value);
}

function readInitialTheme(): Theme {
  if (typeof window === "undefined") return "minimal";
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "minimal" || stored === "hacker") return stored;
  } catch {
    /* localStorage may be unavailable (private mode, SSR, etc) */
  }
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "hacker";
  }
  return "minimal";
}

function readInitialVariant(theme: Theme): ThemeVariant {
  if (typeof window === "undefined") return DEFAULT_VARIANT[theme];
  try {
    const stored = window.localStorage.getItem(VARIANT_KEY_PREFIX + theme);
    if (stored && isVariantFor(theme, stored)) return stored;
  } catch {
    /* ignore */
  }
  return DEFAULT_VARIANT[theme];
}

interface CustomState {
  active: string | null;
  last: string | null;
  items: CustomTheme[];
}

const NO_CUSTOM: CustomState = { active: null, last: null, items: [] };

function readCustomThemes(): CustomState {
  try {
    const raw = JSON.parse(window.localStorage.getItem(CUSTOM_KEY) ?? "null");
    if (!raw || !Array.isArray(raw.items)) return NO_CUSTOM;
    const items = (raw.items as unknown[])
      .map((t) => parseCustomTheme(t, THEME_VARIANTS))
      .filter((t): t is CustomTheme => t !== null);
    const known = (id: unknown) => items.find((t) => t.id === id)?.id ?? null;
    return { active: known(raw.active), last: known(raw.last), items };
  } catch {
    return NO_CUSTOM;
  }
}

function applyToDocument(
  theme: Theme,
  variant: ThemeVariant,
  vars: Record<string, string> | null,
) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.themeVariant = variant;
  if (vars) root.dataset.customTheme = "";
  else delete root.dataset.customTheme;
  for (const p of MANAGED_PROPERTIES) {
    const v = vars?.[p];
    if (v === undefined) root.style.removeProperty(p);
    else root.style.setProperty(p, v);
  }
}

/** Reads the values a preset gives to the `--dv-*` variables from the
 * stylesheet, so the palettes live only there. Swaps the theme on <html> and
 * puts it back synchronously: nothing is painted in between. */
export function readPresetVars(
  theme: Theme,
  variant: ThemeVariant,
  names: readonly string[],
): Record<string, string> {
  const root = document.documentElement;
  const prev = {
    theme: root.dataset.theme,
    variant: root.dataset.themeVariant,
    inline: MANAGED_PROPERTIES.map((p) => [p, root.style.getPropertyValue(p)] as const),
  };
  for (const p of MANAGED_PROPERTIES) root.style.removeProperty(p);
  root.dataset.theme = theme;
  root.dataset.themeVariant = variant;
  const computed = getComputedStyle(root);
  const out: Record<string, string> = {};
  for (const n of names) out[n] = computed.getPropertyValue(n).trim();
  if (prev.theme) root.dataset.theme = prev.theme;
  if (prev.variant) root.dataset.themeVariant = prev.variant;
  for (const [p, v] of prev.inline) if (v) root.style.setProperty(p, v);
  return out;
}

export function ThemeProvider({
  children,
  defaultTheme,
}: {
  children: ReactNode;
  defaultTheme?: Theme;
}) {
  // The first render uses fixed defaults so the web's server HTML and the
  // client's hydration render match (reading localStorage here produced
  // hydration errors and a stale active swatch in ThemeSwitcher). The
  // persisted choice is applied right after mount, before paint; the inline
  // themeInitScript has already set the right [data-theme] on <html>.
  const [state, setState] = useState<{
    theme: Theme;
    variant: ThemeVariant;
    /** False until the persisted preference has been read. */
    loaded: boolean;
  }>(() => {
    const theme = defaultTheme ?? "minimal";
    return { theme, variant: DEFAULT_VARIANT[theme], loaded: false };
  });
  const [custom, setCustom] = useState<CustomState>(NO_CUSTOM);
  const [preview, setPreview] = useState<CustomTheme | null>(null);

  const customTheme = custom.items.find((t) => t.id === custom.active) ?? null;
  const shown = preview ?? customTheme;
  const theme = shown?.theme ?? state.theme;
  const variant = shown?.variant ?? state.variant;
  const vars = useMemo(() => (shown ? customThemeVars(shown) : null), [shown]);

  useIsomorphicLayoutEffect(() => {
    const t = defaultTheme ?? readInitialTheme();
    setState({ theme: t, variant: readInitialVariant(t), loaded: true });
    setCustom(readCustomThemes());
    // Mount-only: later changes go through setTheme/setVariant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useIsomorphicLayoutEffect(() => {
    // Don't apply/persist the placeholder defaults of the first render.
    if (!state.loaded) return;
    applyToDocument(theme, variant, vars);
  }, [state.loaded, theme, variant, vars]);

  useIsomorphicLayoutEffect(() => {
    if (!state.loaded) return;
    try {
      const ls = window.localStorage;
      ls.setItem(STORAGE_KEY, state.theme);
      ls.setItem(VARIANT_KEY_PREFIX + state.theme, state.variant);
      ls.setItem(CUSTOM_KEY, JSON.stringify(custom));
      if (customTheme) {
        ls.setItem(
          CUSTOM_APPLIED_KEY,
          JSON.stringify({
            theme: customTheme.theme,
            variant: customTheme.variant,
            vars: customThemeVars(customTheme),
          }),
        );
      } else {
        ls.removeItem(CUSTOM_APPLIED_KEY);
      }
    } catch {
      /* ignore */
    }
  }, [state, custom, customTheme]);

  const leaveCustom = () => setCustom((c) => (c.active ? { ...c, active: null } : c));

  const setTheme = (next: Theme) => {
    setState({ theme: next, variant: readInitialVariant(next), loaded: true });
    leaveCustom();
  };

  const setVariant = (next: ThemeVariant) => {
    setState((s) =>
      isVariantFor(s.theme, next) ? { ...s, variant: next, loaded: true } : s,
    );
    leaveCustom();
  };

  const selectCustomTheme = (id?: string) =>
    setCustom((c) => {
      const target = c.items.find((t) => t.id === (id ?? c.last)) ?? c.items[0];
      return target ? { ...c, active: target.id, last: target.id } : c;
    });

  const saveCustomTheme = (t: CustomTheme) => {
    setCustom((c) => ({
      active: t.id,
      last: t.id,
      items: c.items.some((x) => x.id === t.id)
        ? c.items.map((x) => (x.id === t.id ? t : x))
        : [...c.items, t],
    }));
    setPreview(null);
  };

  const deleteCustomTheme = (id: string) => {
    setCustom((c) => ({
      active: c.active === id ? null : c.active,
      last: c.last === id ? null : c.last,
      items: c.items.filter((t) => t.id !== id),
    }));
    setPreview(null);
  };

  const previewCustomTheme = useCallback((t: CustomTheme | null) => setPreview(t), []);

  const value: ThemeCtx = {
    theme,
    variant,
    variantsForTheme: THEME_VARIANTS[theme],
    isDark: shown?.colors.bg
      ? isDarkColor(shown.colors.bg)
      : !LIGHT_VARIANTS.includes(variant),
    setTheme,
    setVariant,
    toggleTheme: () => setTheme(theme === "hacker" ? "minimal" : "hacker"),
    customThemes: custom.items,
    customTheme,
    selectCustomTheme,
    saveCustomTheme,
    deleteCustomTheme,
    previewCustomTheme,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTheme(): ThemeCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useTheme must be used inside <ThemeProvider>");
  return v;
}

/** Inline script that runs before React mounts to set [data-theme] and
 * [data-theme-variant] on <html>, avoiding a flash of the wrong theme.
 * Mirrors readInitialTheme/readInitialVariant so the two stay in sync. */
export const themeInitScript = `
(function(){try{var k='${STORAGE_KEY}';var s=localStorage.getItem(k);
var t=(s==='minimal'||s==='hacker')?s:(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'hacker':'minimal');
document.documentElement.dataset.theme=t;
var vs={minimal:['light','dark','sepia'],hacker:['magenta','matrix','cyan','amber']};
var dv={minimal:'light',hacker:'magenta'};
var vk='${VARIANT_KEY_PREFIX}'+t;var v=localStorage.getItem(vk);
if(!v||vs[t].indexOf(v)===-1)v=dv[t];
document.documentElement.dataset.themeVariant=v;
var c=JSON.parse(localStorage.getItem('${CUSTOM_APPLIED_KEY}')||'null');
if(c&&vs[c.theme]&&c.vars){var r=document.documentElement;r.dataset.theme=c.theme;r.dataset.themeVariant=c.variant;r.dataset.customTheme='';
for(var p in c.vars)r.style.setProperty(p,c.vars[p]);}}catch(_){document.documentElement.dataset.theme='minimal';document.documentElement.dataset.themeVariant='light';}})();
`.trim();
