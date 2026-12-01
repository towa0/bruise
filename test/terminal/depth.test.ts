import { describe, expect, it } from 'vitest';
import { colorDepth, colorEnabled, type ColorDecision } from '../../src/terminal/color.js';

const decide = (overrides: Partial<ColorDecision> & { streamDepth?: number } = {}) =>
  colorDepth({ flag: undefined, env: {}, isTTY: true, streamDepth: 24, ...overrides });

describe('colour depth', () => {
  it('takes the depth of a TTY stream: truecolor, 256 colours or the 16 colours', () => {
    expect(decide({ streamDepth: 24 })).toBe(24);
    expect(decide({ streamDepth: 8 })).toBe(8);
    expect(decide({ streamDepth: 4 })).toBe(4);
  });

  it('gives a TTY that reports less than 16 colours the 16-colour theme, as colour was on for every TTY before', () => {
    expect(decide({ streamDepth: 1 })).toBe(4);
  });

  it('is 1, no colour, whenever the colour decision says no', () => {
    expect(decide({ isTTY: false, streamDepth: 1 })).toBe(1);
    expect(decide({ flag: false })).toBe(1);
    expect(decide({ env: { NO_COLOR: '1' } })).toBe(1);
    expect(decide({ env: { TERM: 'dumb' } })).toBe(1);
    expect(decide({ env: { FORCE_COLOR: '0' } })).toBe(1);
    expect(decide({ env: { FORCE_COLOR: 'false' } })).toBe(1);
  });

  it('honours the FORCE_COLOR levels, on a TTY and off one', () => {
    for (const isTTY of [true, false]) {
      expect(decide({ isTTY, streamDepth: 24, env: { FORCE_COLOR: '1' } })).toBe(4);
      expect(decide({ isTTY, streamDepth: 1, env: { FORCE_COLOR: '2' } })).toBe(8);
      expect(decide({ isTTY, streamDepth: 1, env: { FORCE_COLOR: '3' } })).toBe(24);
    }
  });

  it('takes the stream depth, at least the 16 colours, for a FORCE_COLOR without a level', () => {
    expect(decide({ env: { FORCE_COLOR: 'true' }, streamDepth: 24 })).toBe(24);
    expect(decide({ env: { FORCE_COLOR: 'true' }, isTTY: false, streamDepth: 1 })).toBe(4);
  });

  it('gives --color on a pipe the 16 colours unless FORCE_COLOR names a level', () => {
    expect(decide({ flag: true, isTTY: false, streamDepth: 1 })).toBe(4);
    expect(decide({ flag: true, isTTY: false, streamDepth: 1, env: { FORCE_COLOR: '3' } })).toBe(24);
  });

  it('lets --no-color win over a FORCE_COLOR level', () => {
    expect(decide({ flag: false, env: { FORCE_COLOR: '3' } })).toBe(1);
  });

  it('keeps FORCE_COLOR ahead of NO_COLOR, as the colour decision does', () => {
    expect(decide({ env: { FORCE_COLOR: '2', NO_COLOR: '1' } })).toBe(8);
  });

  it('caps the depth at the 16 colours under BRUISE_COLOR=16, for light backgrounds, without turning colour on', () => {
    expect(decide({ env: { BRUISE_COLOR: '16' } })).toBe(4);
    expect(decide({ env: { BRUISE_COLOR: '16', FORCE_COLOR: '3' } })).toBe(4);
    expect(decide({ env: { BRUISE_COLOR: '16' }, streamDepth: 8 })).toBe(4);
    expect(decide({ env: { BRUISE_COLOR: '16' }, isTTY: false, streamDepth: 1 })).toBe(1);
    expect(decide({ env: { BRUISE_COLOR: '16', NO_COLOR: '1' } })).toBe(1);
  });

  it('agrees with the colour decision on whether there is colour at all', () => {
    const envs = [{}, { NO_COLOR: '1' }, { TERM: 'dumb' }, { FORCE_COLOR: '0' }, { FORCE_COLOR: '1' }, { FORCE_COLOR: '3', NO_COLOR: '1' }, { NO_COLOR: '' }];
    for (const env of envs) {
      for (const flag of [undefined, true, false]) {
        for (const isTTY of [true, false]) {
          for (const streamDepth of [1, 4, 8, 24]) {
            expect(colorDepth({ flag, env, isTTY, streamDepth }) > 1).toBe(colorEnabled({ flag, env, isTTY }));
          }
        }
      }
    }
  });
});
