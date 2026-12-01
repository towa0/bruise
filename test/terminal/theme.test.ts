import { describe, expect, it } from 'vitest';
import { stripAnsi } from '../../src/terminal/color.js';
import { ansi256, PALETTE, PLAIN, THEMED, themeFor, type Theme } from '../../src/terminal/theme.js';

const ESC = '\u001b[';

describe('palette', () => {
  it('holds the colours of the landing-site terminal panel', () => {
    expect(PALETTE).toEqual({
      brand: '#B49FFD',
      blue: '#60A5FA',
      yellow: '#FACC15',
      green: '#84CC16',
      red: '#F87171',
      grey: '#9CA3AF',
    });
  });

  it('approximates each colour by the nearest of the 6x6x6 cube and the grayscale ramp', () => {
    expect(ansi256(PALETTE.brand)).toBe(147);
    expect(ansi256(PALETTE.blue)).toBe(75);
    expect(ansi256(PALETTE.yellow)).toBe(220);
    expect(ansi256(PALETTE.green)).toBe(112);
    expect(ansi256(PALETTE.red)).toBe(203);
    expect(ansi256(PALETTE.grey)).toBe(248);
  });

  it('maps the corners and the grays of the 256 colours to themselves', () => {
    expect(ansi256('#000000')).toBe(16);
    expect(ansi256('#FFFFFF')).toBe(231);
    expect(ansi256('#5F87AF')).toBe(67);
    expect(ansi256('#080808')).toBe(232);
    expect(ansi256('#808080')).toBe(244);
    expect(ansi256('#EEEEEE')).toBe(255);
  });
});

type Role = (theme: Theme) => (text: string) => string;

const ROLES: Record<string, Role> = {
  title: (t) => t.title,
  brand: (t) => t.brand,
  high: (t) => t.severity.high,
  medium: (t) => t.severity.medium,
  low: (t) => t.severity.low,
  good: (t) => t.good,
  warning: (t) => t.warning,
  error: (t) => t.error,
  dim: (t) => t.dim,
  spinner: (t) => t.spinner,
  barFill: (t) => t.barFill,
  barTrack: (t) => t.barTrack,
  bold: (t) => t.bold,
};

const EXPECTED: Record<4 | 8 | 24, Record<string, string>> = {
  4: {
    title: `${ESC}1m${ESC}35mx${ESC}39m${ESC}22m`,
    brand: `${ESC}35mx${ESC}39m`,
    high: `${ESC}1m${ESC}35mx${ESC}39m${ESC}22m`,
    medium: `${ESC}34mx${ESC}39m`,
    low: `${ESC}33mx${ESC}39m`,
    good: `${ESC}32mx${ESC}39m`,
    warning: `${ESC}33mx${ESC}39m`,
    error: `${ESC}31mx${ESC}39m`,
    dim: `${ESC}2mx${ESC}22m`,
    spinner: `${ESC}35mx${ESC}39m`,
    barFill: `${ESC}35mx${ESC}39m`,
    barTrack: `${ESC}2mx${ESC}22m`,
    bold: `${ESC}1mx${ESC}22m`,
  },
  8: {
    title: `${ESC}1m${ESC}38;5;147mx${ESC}39m${ESC}22m`,
    brand: `${ESC}38;5;147mx${ESC}39m`,
    high: `${ESC}1m${ESC}38;5;147mx${ESC}39m${ESC}22m`,
    medium: `${ESC}38;5;75mx${ESC}39m`,
    low: `${ESC}38;5;220mx${ESC}39m`,
    good: `${ESC}38;5;112mx${ESC}39m`,
    warning: `${ESC}38;5;220mx${ESC}39m`,
    error: `${ESC}38;5;203mx${ESC}39m`,
    dim: `${ESC}38;5;248mx${ESC}39m`,
    spinner: `${ESC}38;5;147mx${ESC}39m`,
    barFill: `${ESC}38;5;147mx${ESC}39m`,
    barTrack: `${ESC}38;5;248mx${ESC}39m`,
    bold: `${ESC}1mx${ESC}22m`,
  },
  24: {
    title: `${ESC}1m${ESC}38;2;180;159;253mx${ESC}39m${ESC}22m`,
    brand: `${ESC}38;2;180;159;253mx${ESC}39m`,
    high: `${ESC}1m${ESC}38;2;180;159;253mx${ESC}39m${ESC}22m`,
    medium: `${ESC}38;2;96;165;250mx${ESC}39m`,
    low: `${ESC}38;2;250;204;21mx${ESC}39m`,
    good: `${ESC}38;2;132;204;22mx${ESC}39m`,
    warning: `${ESC}38;2;250;204;21mx${ESC}39m`,
    error: `${ESC}38;2;248;113;113mx${ESC}39m`,
    dim: `${ESC}38;2;156;163;175mx${ESC}39m`,
    spinner: `${ESC}38;2;180;159;253mx${ESC}39m`,
    barFill: `${ESC}38;2;180;159;253mx${ESC}39m`,
    barTrack: `${ESC}38;2;156;163;175mx${ESC}39m`,
    bold: `${ESC}1mx${ESC}22m`,
  },
};

describe('theme per depth', () => {
  for (const depth of [4, 8, 24] as const) {
    it(`paints every role with its exact escape sequence at depth ${depth}`, () => {
      const theme = themeFor(depth);
      expect(theme.enabled).toBe(true);
      for (const [name, role] of Object.entries(ROLES)) {
        expect([name, role(theme)('x')]).toEqual([name, EXPECTED[depth][name]]);
      }
    });

    it(`leaves empty text alone and adds only ASCII escape sequences at depth ${depth}`, () => {
      const theme = themeFor(depth);
      for (const role of Object.values(ROLES)) {
        expect(role(theme)('')).toBe('');
        const painted = role(theme)('[high 85] killed 41');
        expect(stripAnsi(painted)).toBe('[high 85] killed 41');
        expect(painted).toMatch(/^[\x1b\x20-\x7e]*$/);
      }
    });
  }

  it('keeps the 16-colour theme exactly the one the CLI had', () => {
    expect(themeFor(4)).toBe(THEMED);
  });

  it('colours nothing at depth 1', () => {
    const theme = themeFor(1);
    expect(theme).toBe(PLAIN);
    expect(theme.enabled).toBe(false);
    for (const role of Object.values(ROLES)) expect(role(theme)('[high 85]')).toBe('[high 85]');
  });
});
