"use client";

import { useState } from "react";
import clsx from "clsx";
import type { CustomTheme } from "../custom-theme";
import { useTheme, type Theme, type ThemeVariant } from "../theme-context";
import { ThemeEditor } from "./ThemeEditor";

const THEME_OPTIONS: { value: Theme; label: string; hackerLabel: string }[] = [
  { value: "minimal", label: "Minimal", hackerLabel: "MIN" },
  { value: "hacker", label: "Hacker", hackerLabel: "HACK" },
];

export const VARIANT_META: Record<ThemeVariant, { label: string; color: string }> = {
  light: { label: "Light", color: "#ffffff" },
  dark: { label: "Dark", color: "#18181b" },
  sepia: { label: "Sepia", color: "#8a5a1a" },
  magenta: { label: "Magenta", color: "#ff2bd6" },
  matrix: { label: "Matrix", color: "#00ff9c" },
  cyan: { label: "Cyan", color: "#00f0ff" },
  amber: { label: "Amber", color: "#ffb627" },
};

interface Props {
  /** Compact form shows abbreviated labels — useful in tight topbars. */
  compact?: boolean;
  /** Hide the variant swatches (e.g. on cramped surfaces). */
  hideVariants?: boolean;
}

export function ThemeSwitcher({ compact, hideVariants }: Props) {
  const {
    theme,
    setTheme,
    variant,
    variantsForTheme,
    setVariant,
    customThemes,
    customTheme,
    selectCustomTheme,
  } = useTheme();
  const [editing, setEditing] = useState<CustomTheme | null>(null);
  const isCustom = customTheme !== null;

  // Starts as an exact copy of what's on screen: the preset, nothing changed.
  const createTheme = () =>
    setEditing({
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      name: customThemes.length ? `Mi tema ${customThemes.length + 1}` : "Mi tema",
      theme,
      variant,
      colors: {},
      fonts: {},
    });

  return (
    <div className="dv-theme-switcher-row">
      <div
        className="dv-theme-switcher"
        role="radiogroup"
        aria-label="Tema de la interfaz"
      >
        {THEME_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={!isCustom && theme === opt.value}
            className={clsx(!isCustom && theme === opt.value && "is-active")}
            disabled={editing !== null}
            onClick={() => setTheme(opt.value)}
            title={`Cambiar a tema ${opt.label}`}
          >
            {compact ? opt.hackerLabel : opt.label}
          </button>
        ))}
        <button
          type="button"
          role="radio"
          aria-checked={isCustom}
          className={clsx(isCustom && "is-active")}
          disabled={editing !== null}
          onClick={() => (customThemes.length ? selectCustomTheme() : createTheme())}
          title={customThemes.length ? "Usar un tema propio" : "Crear un tema propio"}
        >
          {compact ? "CUST" : "Custom"}
        </button>
      </div>
      {!hideVariants && isCustom && (
        <div className="dv-theme-variants" aria-label="Temas propios" role="group">
          {customThemes.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-pressed={customTheme.id === t.id}
              aria-label={t.name}
              title={t.name}
              disabled={editing !== null}
              className={clsx("dv-theme-variant", customTheme.id === t.id && "is-active")}
              style={{
                ["--variant-color" as string]:
                  t.colors.accent ?? VARIANT_META[t.variant].color,
              }}
              onClick={() => selectCustomTheme(t.id)}
            />
          ))}
          <button
            type="button"
            className="dv-theme-action"
            title={`Editar "${customTheme.name}"`}
            aria-label="Editar tema"
            disabled={editing !== null}
            onClick={() => setEditing(customTheme)}
          >
            ✎
          </button>
          <button
            type="button"
            className="dv-theme-action"
            title="Crear otro tema"
            aria-label="Crear otro tema"
            disabled={editing !== null}
            onClick={createTheme}
          >
            +
          </button>
        </div>
      )}
      {editing && (
        <ThemeEditor
          key={editing.id}
          initial={editing}
          isNew={!customThemes.some((t) => t.id === editing.id)}
          onClose={() => setEditing(null)}
        />
      )}
      {!hideVariants && !isCustom && variantsForTheme.length > 1 && (
        <div
          className="dv-theme-variants"
          role="radiogroup"
          aria-label="Variante de color"
        >
          {variantsForTheme.map((v) => {
            const meta = VARIANT_META[v];
            return (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={variant === v}
                aria-label={meta.label}
                title={meta.label}
                className={clsx("dv-theme-variant", variant === v && "is-active")}
                style={{ ["--variant-color" as string]: meta.color }}
                onClick={() => setVariant(v)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
