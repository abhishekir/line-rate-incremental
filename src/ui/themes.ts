/**
 * Colour theme per generation. Only the surfaces and the accent change: the
 * status colours (green training, amber/red congestion, purple serving) mean
 * the same thing in every generation.
 */
export interface Theme {
  bg: string;
  panel: string;
  panel2: string;
  line: string;
  line2: string;
  accent: string;
  accentDim: string;
  accentBg: string;
  accentBg2: string;
  header: string;
  glow: string;
  well: string;
}

const t = (
  bg: string,
  panel: string,
  panel2: string,
  line: string,
  line2: string,
  accent: string,
  accentDim: string,
  accentBg: string,
  accentBg2: string,
  header: string,
  glow: string,
  well: string,
): Theme => ({ bg, panel, panel2, line, line2, accent, accentDim, accentBg, accentBg2, header, glow, well });

/** Indexed like GENERATION_NAMES. */
export const THEMES: Theme[] = [
  // Aquamarine
  t('#0a0e13', '#10161d', '#141c25', '#1f2a36', '#2a3745', '#3ad1ff', '#2d6b8a', '#173447', '#11293a', '#0d131a', '#0f1822', '#0c1117'),
  // Cobalt
  t('#080b17', '#0e1222', '#12182d', '#1c2340', '#283156', '#6e8bff', '#34479a', '#18214a', '#121a3a', '#0b0f20', '#111a3a', '#0a0e1c'),
  // Rhodolite
  t('#110910', '#190e17', '#21131f', '#321c2d', '#47273f', '#ff6fb0', '#8a3363', '#3d1530', '#2e1024', '#160b14', '#2a1022', '#120a10'),
  // Topaz
  t('#110d07', '#19130b', '#21190f', '#33271a', '#483725', '#ffb44d', '#8a5f22', '#3b2810', '#2c1e0c', '#16110a', '#2a1c0a', '#120e08'),
  // Opal
  t('#0e0c13', '#15121c', '#1c1825', '#2a2537', '#3b344c', '#d9c8ff', '#6b5a99', '#2a2342', '#201b33', '#13101a', '#221c33', '#0f0d15'),
  // Peridot
  t('#0a0f08', '#10170c', '#151e10', '#212d19', '#2e3e23', '#b4ec4f', '#5a7a22', '#22330f', '#1a270b', '#0e140a', '#172410', '#0b1008'),
  // Obsidian
  t('#060607', '#0d0d0f', '#131316', '#212125', '#303036', '#e6ebf2', '#6a6f78', '#24262b', '#1b1c20', '#0b0b0d', '#18181c', '#09090a'),
];

export function themeFor(gen: number): Theme {
  return THEMES[(Math.max(1, gen) - 1) % THEMES.length];
}

export function applyTheme(th: Theme): void {
  const r = document.documentElement.style;
  r.setProperty('--bg', th.bg);
  r.setProperty('--panel', th.panel);
  r.setProperty('--panel-2', th.panel2);
  r.setProperty('--line', th.line);
  r.setProperty('--line-2', th.line2);
  r.setProperty('--accent', th.accent);
  r.setProperty('--accent-dim', th.accentDim);
  r.setProperty('--accent-bg', th.accentBg);
  r.setProperty('--accent-bg-2', th.accentBg2);
  r.setProperty('--header', th.header);
  r.setProperty('--glow', th.glow);
  r.setProperty('--well', th.well);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', th.bg);
}

/** `#rrggbb` + alpha → rgba(). */
export function alpha(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
