"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  COLOR_GROUPS,
  COLOR_KEYS,
  contrast,
  customThemeVars,
  flattenColor,
  normalizeHex,
  NUMBER_RANGES,
  type ColorKey,
  type CustomTheme,
  type FontKey,
} from "../custom-theme";
import {
  readPresetVars,
  THEME_VARIANTS,
  useTheme,
  type Theme,
  type ThemeVariant,
} from "../theme-context";
import { VARIANT_META } from "./ThemeSwitcher";

const FONT_FIELDS: { key: FontKey; label: string; options: [string, string][] }[] = [
  {
    key: "ui",
    label: "Interfaz",
    options: [
      ["Inter", "Inter"],
      ["system-ui", "La del sistema"],
      ["JetBrains Mono", "JetBrains Mono"],
      ["Georgia", "Georgia"],
      ["Verdana", "Verdana"],
    ],
  },
  {
    key: "display",
    label: "Títulos",
    options: [
      ["Instrument Serif", "Instrument Serif"],
      ["Inter", "Inter"],
      ["system-ui", "La del sistema"],
      ["Georgia", "Georgia"],
      ["JetBrains Mono", "JetBrains Mono"],
    ],
  },
  {
    key: "code",
    label: "SQL y datos",
    options: [
      ["JetBrains Mono", "JetBrains Mono"],
      ["ui-monospace", "Monoespaciada del sistema"],
      ["Consolas", "Consolas"],
      ["Courier New", "Courier New"],
    ],
  },
];

const NUMBER_FIELDS = [
  { key: "fontScale", label: "Tamaño de la interfaz", unit: "%", step: 5 },
  { key: "codeScale", label: "Tamaño de SQL y datos", unit: "%", step: 5 },
  { key: "radius", label: "Redondeo de bordes", unit: "px", step: 1 },
] as const;

const PRESET_VAR_NAMES = [...COLOR_KEYS.map((k) => `--dv-${k}`), "--dv-radius"];

interface Props {
  initial: CustomTheme;
  isNew: boolean;
  onClose: () => void;
}

/** Side panel to create/edit a custom theme. There is no backdrop: the app
 * itself is the live preview, and nothing is stored until "Guardar". */
export function ThemeEditor({ initial, isNew, onClose }: Props) {
  const { saveCustomTheme, deleteCustomTheme, previewCustomTheme } = useTheme();
  const [draft, setDraft] = useState(initial);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => () => previewCustomTheme(null), [previewCustomTheme]);
  useEffect(() => previewCustomTheme(draft), [draft, previewCustomTheme]);

  const preset = useMemo(
    () => readPresetVars(draft.theme, draft.variant, PRESET_VAR_NAMES),
    [draft.theme, draft.variant],
  );
  const colors = useMemo(() => {
    const vars = { ...preset, ...customThemeVars(draft) };
    // Presets define some colors from the accent; follow the edited one.
    if (draft.theme === "hacker" || draft.variant === "sepia") {
      const rgb = vars["--dv-accent-rgb"];
      if (rgb) {
        const border = draft.theme === "hacker" ? 0.4 : 0.32;
        if (!draft.colors["tone-accent-bg"]) vars["--dv-tone-accent-bg"] = `rgba(${rgb}, 0.1)`;
        if (!draft.colors["tone-accent-fg"]) vars["--dv-tone-accent-fg"] = vars["--dv-accent"]!;
        if (!draft.colors["tone-accent-bd"]) vars["--dv-tone-accent-bd"] = `rgba(${rgb}, ${border})`;
      }
    }
    const panel = flattenColor(vars["--dv-panel"] ?? "", "#ffffff");
    return Object.fromEntries(
      COLOR_KEYS.map((k) => [k, flattenColor(vars[`--dv-${k}`] ?? "", panel)]),
    ) as Record<ColorKey, string>;
  }, [draft, preset]);

  const setColor = (key: ColorKey, value: string | undefined) =>
    setDraft((d) => ({ ...d, colors: { ...d.colors, [key]: value } }));
  const setFont = (key: FontKey, value: string | undefined) =>
    setDraft((d) => ({ ...d, fonts: { ...d.fonts, [key]: value } }));

  const lowContrast = [
    contrast(colors.text, colors.bg) < 4.5 && "el texto sobre el fondo",
    contrast(colors.text, colors.panel) < 4.5 && "el texto sobre los paneles",
    contrast(colors["accent-fg"], colors.accent) < 3 && "el texto sobre el acento",
  ].filter(Boolean);

  const presetNumber = {
    fontScale: 100,
    codeScale: 100,
    radius: Number.parseFloat(preset["--dv-radius"] ?? "") || 0,
  };

  return createPortal(
    <aside className="dv-theme-editor" role="dialog" aria-label="Editor de tema">
      <header className="dv-theme-editor-header">
        <strong>{isNew ? "Nuevo tema" : "Editar tema"}</strong>
        <button type="button" className="dv-icon-button" aria-label="Cancelar" title="Cancelar" onClick={onClose}>
          ×
        </button>
      </header>

      <div className="dv-theme-editor-body">
        <label className="dv-theme-field is-stacked">
          <span>Nombre</span>
          <input
            className="dv-input"
            value={draft.name}
            maxLength={40}
            onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
          />
        </label>
        <label className="dv-theme-field is-stacked">
          <span>Basado en</span>
          <select
            className="dv-select"
            value={`${draft.theme}/${draft.variant}`}
            onChange={(e) => {
              const [theme, variant] = e.target.value.split("/") as [Theme, ThemeVariant];
              setDraft((d) => ({ ...d, theme, variant }));
            }}
          >
            {(["minimal", "hacker"] as const).map((t) => (
              <optgroup key={t} label={t === "minimal" ? "Minimal" : "Hacker"}>
                {THEME_VARIANTS[t].map((v) => (
                  <option key={v} value={`${t}/${v}`}>
                    {VARIANT_META[v].label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <small>Lo que no cambies queda como en este tema.</small>
        </label>

        <fieldset>
          <legend>Tipografía</legend>
          {FONT_FIELDS.map((f) => (
            <FontField
              key={f.key}
              label={f.label}
              options={f.options}
              value={draft.fonts[f.key]}
              onChange={(v) => setFont(f.key, v)}
            />
          ))}
        </fieldset>

        <fieldset>
          <legend>Tamaños</legend>
          {NUMBER_FIELDS.map((f) => {
            const value = draft[f.key] ?? presetNumber[f.key];
            return (
              <div key={f.key} className="dv-theme-field is-stacked">
                <span className="dv-theme-range-label">
                  <label htmlFor={`dv-theme-${f.key}`}>{f.label}</label>
                  <span>
                    {value}
                    {f.unit}
                    <ResetButton
                      label={f.label}
                      visible={draft[f.key] !== undefined}
                      onClick={() => setDraft((d) => ({ ...d, [f.key]: undefined }))}
                    />
                  </span>
                </span>
                <input
                  id={`dv-theme-${f.key}`}
                  type="range"
                  {...NUMBER_RANGES[f.key]}
                  step={f.step}
                  value={value}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    setDraft((d) => ({ ...d, [f.key]: n }));
                  }}
                />
              </div>
            );
          })}
        </fieldset>

        {COLOR_GROUPS.map((g) => (
          <fieldset key={g.title}>
            <legend>{g.title}</legend>
            {g.fields.map(([key, label]) => (
              <ColorField
                key={key}
                label={label}
                value={colors[key]}
                changed={draft.colors[key] !== undefined}
                onChange={(v) => setColor(key, v)}
              />
            ))}
          </fieldset>
        ))}
      </div>

      {lowContrast.length > 0 && (
        <div className="dv-theme-editor-warning" role="status">
          Poco contraste: {lowContrast.join(", ")}.
        </div>
      )}

      <footer className="dv-theme-editor-footer">
        {!isNew && (
          <button
            type="button"
            className="dv-button is-sm is-danger"
            onBlur={() => setConfirmDelete(false)}
            onClick={() => {
              if (!confirmDelete) {
                setConfirmDelete(true);
                return;
              }
              deleteCustomTheme(draft.id);
              onClose();
            }}
          >
            {confirmDelete ? "¿Eliminar?" : "Eliminar"}
          </button>
        )}
        <span style={{ flex: 1 }} />
        <button type="button" className="dv-button is-sm" onClick={onClose}>
          Cancelar
        </button>
        <button
          type="button"
          className="dv-button is-sm is-primary"
          onClick={() => {
            saveCustomTheme({ ...draft, name: draft.name.trim() || "Mi tema" });
            onClose();
          }}
        >
          Guardar
        </button>
      </footer>
    </aside>,
    document.body,
  );
}

function ResetButton({
  label,
  visible,
  onClick,
}: {
  label: string;
  visible: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="dv-theme-action"
      style={{ visibility: visible ? "visible" : "hidden" }}
      title="Volver al valor del tema base"
      aria-label={`Restablecer ${label}`}
      onClick={onClick}
    >
      ↺
    </button>
  );
}

function ColorField({
  label,
  value,
  changed,
  onChange,
}: {
  label: string;
  value: string;
  changed: boolean;
  onChange: (value: string | undefined) => void;
}) {
  // Text being typed; null when the field just mirrors the current color.
  const [text, setText] = useState<string | null>(null);
  return (
    <div className="dv-theme-field">
      <span>{label}</span>
      <ResetButton label={label} visible={changed} onClick={() => onChange(undefined)} />
      <input
        className="dv-input dv-theme-hex"
        aria-label={`${label} (hexadecimal)`}
        aria-invalid={text !== null && normalizeHex(text) === null}
        spellCheck={false}
        value={text ?? value}
        onChange={(e) => {
          setText(e.target.value);
          const hex = normalizeHex(e.target.value);
          if (hex) onChange(hex);
        }}
        onBlur={() => setText(null)}
      />
      <input
        type="color"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function FontField({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: [string, string][];
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const [other, setOther] = useState(
    value !== undefined && !options.some(([v]) => v === value),
  );
  return (
    <div className="dv-theme-field is-stacked">
      <span>{label}</span>
      <select
        className="dv-select"
        aria-label={`Tipografía: ${label}`}
        value={other ? "other" : (value ?? "")}
        onChange={(e) => {
          const v = e.target.value;
          setOther(v === "other");
          if (v !== "other") onChange(v || undefined);
        }}
      >
        <option value="">La del tema base</option>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
        <option value="other">Otra…</option>
      </select>
      {other && (
        <input
          className="dv-input"
          aria-label={`Nombre de la fuente: ${label}`}
          placeholder="Nombre de una fuente instalada"
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      )}
    </div>
  );
}
