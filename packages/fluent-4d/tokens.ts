/**
 * Samp Fluent 4D — design tokens.
 * Palette comes from the SampMail master prompt. Themes are applied by setting
 * `data-sm-theme` on <html>; every theme is a set of CSS variables in styles.css.
 */

export const palette = {
  midnightObsidian: "#080C18",
  deepSpaceNavy: "#10182C",
  royalSapphire: "#315CF5",
  electricCyan: "#00CFE8",
  auroraViolet: "#875CFF",
  emeraldMint: "#00CFA6",
  sunsetCoral: "#FF7185",
  champagneGold: "#E7C58B",
  frostedSilver: "#DCE5F2",
  pearlWhite: "#F8FAFF",
} as const;

export type ThemeId =
  | "aurora"
  | "obsidian"
  | "pearl"
  | "sapphire"
  | "emerald"
  | "violet"
  | "champagne"
  | "adaptive"
  | "contrast"
  | "performance";

export interface ThemeMeta {
  id: ThemeId;
  name: string;
  description: string;
  /** Swatches used for the theme preview chip. */
  swatch: [string, string, string];
}

export const themes: ThemeMeta[] = [
  { id: "aurora", name: "Aurora Glass", description: "Colourful futuristic glass", swatch: ["#10182C", "#875CFF", "#00CFE8"] },
  { id: "obsidian", name: "Obsidian Luxury", description: "Premium dark theme", swatch: ["#080C18", "#315CF5", "#DCE5F2"] },
  { id: "pearl", name: "Pearl Fluent", description: "Elegant light theme", swatch: ["#F8FAFF", "#315CF5", "#00CFE8"] },
  { id: "sapphire", name: "Sapphire Enterprise", description: "Professional blue theme", swatch: ["#0C1630", "#315CF5", "#00CFE8"] },
  { id: "emerald", name: "Emerald Intelligence", description: "Sophisticated green theme", swatch: ["#07161A", "#00CFA6", "#00CFE8"] },
  { id: "violet", name: "Royal Violet", description: "Creative intelligence theme", swatch: ["#130E2A", "#875CFF", "#FF7185"] },
  { id: "champagne", name: "Champagne Executive", description: "Luxury gold-accented theme", swatch: ["#0E0F16", "#E7C58B", "#DCE5F2"] },
  { id: "adaptive", name: "Adaptive", description: "Follows your system light or dark setting", swatch: ["#F8FAFF", "#080C18", "#315CF5"] },
  { id: "contrast", name: "High Contrast", description: "Accessibility-first theme", swatch: ["#000000", "#FFFFFF", "#FFD400"] },
  { id: "performance", name: "Performance Mode", description: "Lightweight, no blur or animation", swatch: ["#10182C", "#315CF5", "#DCE5F2"] },
];

export const typography = {
  display: '"Plus Jakarta Sans", Inter, system-ui, sans-serif',
  body: 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif',
  mono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
  scale: { xs: 12, sm: 13, base: 15, md: 17, lg: 21, xl: 28, display: 40 },
} as const;

export const radii = { sm: 10, md: 14, lg: 20, xl: 28, pill: 999 } as const;
