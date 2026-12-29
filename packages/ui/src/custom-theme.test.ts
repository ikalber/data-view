import { describe, expect, it } from "vitest";
import {
  contrast,
  customThemeVars,
  flattenColor,
  MANAGED_PROPERTIES,
  normalizeHex,
  parseCustomTheme,
  COLOR_KEYS,
  type CustomTheme,
} from "./custom-theme";
import { THEME_VARIANTS } from "./theme-context";

const base: CustomTheme = {
  id: "a",
  name: "A",
  theme: "minimal",
  variant: "light",
  colors: {},
  fonts: {},
};

describe("customThemeVars", () => {
  it("returns nothing when nothing was changed", () => {
    expect(customThemeVars(base)).toEqual({});
  });

  it("derives companions of a changed color, but explicit choices win", () => {
    const vars = customThemeVars({
      ...base,
      colors: { accent: "#ffee00", danger: "#ff0000", "tone-danger-fg": "#123456", bg: "#101010" },
    });
    expect(vars["--dv-accent-rgb"]).toBe("255, 238, 0");
    expect(vars["--dv-accent-fg"]).toBe("#000000");
    expect(vars["--dv-tone-danger-bg"]).toBe("rgba(255, 0, 0, 0.12)");
    expect(vars["--dv-tone-danger-fg"]).toBe("#123456");
    expect(vars["color-scheme"]).toBe("dark");
  });

  it("only sets properties that get cleared when leaving the theme", () => {
    const vars = customThemeVars({
      ...base,
      colors: Object.fromEntries(COLOR_KEYS.map((k) => [k, "#abcdef"])),
      fonts: { ui: "Inter", display: "Georgia", code: "Fira Code" },
      fontScale: 110,
      codeScale: 120,
      radius: 0,
    });
    expect(Object.keys(vars).filter((k) => !MANAGED_PROPERTIES.includes(k))).toEqual([]);
    expect(vars["--dv-mono"]).toMatch(/^"Fira Code", /);
    expect(vars["--dv-font-scale"]).toBe("1.1");
    expect(vars["--dv-radius-pill"]).toBe("0px");
  });
});

describe("colors", () => {
  it("normalizes hex", () => {
    expect(normalizeHex("FA0")).toBe("#ffaa00");
    expect(normalizeHex(" #A1B2C3 ")).toBe("#a1b2c3");
    expect(normalizeHex("#12")).toBeNull();
  });
  it("flattens alpha over a background", () => {
    expect(flattenColor("rgba(255, 0, 0, 0.5)", "#000000")).toBe("#800000");
    expect(flattenColor("nope", "#010203")).toBe("#010203");
  });
  it("computes contrast", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21);
  });
});

describe("parseCustomTheme", () => {
  it("drops invalid values and clamps numbers", () => {
    const t = parseCustomTheme(
      { id: "x", theme: "hacker", variant: "sepia", colors: { bg: "red", text: "#ffffff" }, fonts: { ui: 3 }, fontScale: 900 },
      THEME_VARIANTS,
    );
    expect(t).toEqual({
      id: "x", name: "Mi tema", theme: "hacker", variant: "magenta",
      colors: { text: "#ffffff" }, fonts: {}, fontScale: 140,
    });
    expect(parseCustomTheme({ id: "x", theme: "other" }, THEME_VARIANTS)).toBeNull();
    expect(parseCustomTheme(null, THEME_VARIANTS)).toBeNull();
  });
});
