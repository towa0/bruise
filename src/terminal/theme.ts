import type { SeverityLevel } from '../severity/index.js';
import type { ColorDepth } from './color.js';

export type Paint = (text: string) => string;

/** Semantic colour roles for terminal output: the site palette where the terminal has it, the 16 ANSI colours otherwise. */
export interface Theme {
  readonly enabled: boolean;
  readonly bold: Paint;
  /** Secondary text, borders and reasons. */
  readonly dim: Paint;
  /** The name, findings and surviving mutants. */
  readonly brand: Paint;
  /** The header and section titles. */
  readonly title: Paint;
  /** Killed, handled, completed. */
  readonly good: Paint;
  /** Partial, not tested, excluded, inconclusive. */
  readonly warning: Paint;
  /** Exit 2, a tool error or a failed phase. */
  readonly error: Paint;
  readonly severity: Readonly<Record<SeverityLevel, Paint>>;
  readonly barFill: Paint;
  readonly barTrack: Paint;
  readonly spinner: Paint;
}

const ESC = '\u001b[';

function sgr(open: number, close: number): Paint {
  return (text) => (text === '' ? text : `${ESC}${open}m${text}${ESC}${close}m`);
}

function both(outer: Paint, inner: Paint): Paint {
  return (text) => outer(inner(text));
}

const BOLD = sgr(1, 22);
const DIM = sgr(2, 22);
const RED = sgr(31, 39);
const GREEN = sgr(32, 39);
const YELLOW = sgr(33, 39);
const BLUE = sgr(34, 39);
const MAGENTA = sgr(35, 39);

export const THEMED: Theme = {
  enabled: true,
  bold: BOLD,
  dim: DIM,
  brand: MAGENTA,
  title: both(BOLD, MAGENTA),
  good: GREEN,
  warning: YELLOW,
  error: RED,
  severity: { high: both(BOLD, MAGENTA), medium: BLUE, low: YELLOW },
  barFill: MAGENTA,
  barTrack: DIM,
  spinner: MAGENTA,
};

/** The colours of the landing-site terminal panel, one per role. */
export const PALETTE = {
  brand: '#B49FFD',
  blue: '#60A5FA',
  yellow: '#FACC15',
  green: '#84CC16',
  red: '#F87171',
  grey: '#9CA3AF',
} as const;

type Rgb = readonly [number, number, number];

function rgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

function distance(a: Rgb, b: Rgb): number {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

function nearestLevel(channel: number): number {
  let best = 0;
  for (let i = 1; i < CUBE_LEVELS.length; i++) {
    if (Math.abs((CUBE_LEVELS[i] ?? 0) - channel) < Math.abs((CUBE_LEVELS[best] ?? 0) - channel)) best = i;
  }
  return best;
}

/** The nearest xterm 256-colour index: the closest of the 6x6x6 cube (16-231) and the grayscale ramp (232-255). */
export function ansi256(hex: string): number {
  const color = rgb(hex);
  const [r, g, b] = color.map(nearestLevel) as [number, number, number];
  const cube: Rgb = [CUBE_LEVELS[r] ?? 0, CUBE_LEVELS[g] ?? 0, CUBE_LEVELS[b] ?? 0];
  const mean = (color[0] + color[1] + color[2]) / 3;
  const step = Math.max(0, Math.min(23, Math.round((mean - 8) / 10)));
  const gray = 8 + 10 * step;
  return distance(color, [gray, gray, gray]) < distance(color, cube) ? 232 + step : 16 + 36 * r + 6 * g + b;
}

function deep(depth: 8 | 24): Theme {
  const paint = (hex: string): Paint => {
    const code = depth === 24 ? `38;2;${rgb(hex).join(';')}` : `38;5;${ansi256(hex)}`;
    return (text) => (text === '' ? text : `${ESC}${code}m${text}${ESC}39m`);
  };
  const brand = paint(PALETTE.brand);
  const grey = paint(PALETTE.grey);
  const yellow = paint(PALETTE.yellow);
  return {
    enabled: true,
    bold: BOLD,
    dim: grey,
    brand,
    title: both(BOLD, brand),
    good: paint(PALETTE.green),
    warning: yellow,
    error: paint(PALETTE.red),
    severity: { high: both(BOLD, brand), medium: paint(PALETTE.blue), low: yellow },
    barFill: brand,
    barTrack: grey,
    spinner: brand,
  };
}

const ANSI256 = deep(8);
const TRUECOLOR = deep(24);

const none: Paint = (text) => text;

export const PLAIN: Theme = {
  enabled: false,
  bold: none,
  dim: none,
  brand: none,
  title: none,
  good: none,
  warning: none,
  error: none,
  severity: { high: none, medium: none, low: none },
  barFill: none,
  barTrack: none,
  spinner: none,
};

export function themeFor(depth: ColorDepth): Theme {
  if (depth === 24) return TRUECOLOR;
  if (depth === 8) return ANSI256;
  return depth === 4 ? THEMED : PLAIN;
}
