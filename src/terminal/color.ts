export type Env = Readonly<Record<string, string | undefined>>;

export interface ColorDecision {
  /** --color is true, --no-color is false; undefined without either flag. */
  readonly flag: boolean | undefined;
  readonly env: Env;
  readonly isTTY: boolean;
}

/** Flags first, then FORCE_COLOR, then NO_COLOR and a dumb terminal; otherwise colour only on a TTY. */
export function colorEnabled({ flag, env, isTTY }: ColorDecision): boolean {
  if (flag !== undefined) return flag;
  const force = env.FORCE_COLOR;
  if (force !== undefined && force !== '') return force !== '0' && force !== 'false';
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  return isTTY;
}

/** 1: no colour; 4: the 16 ANSI colours; 8: 256 colours; 24: truecolor. The values Node's getColorDepth returns. */
export type ColorDepth = 1 | 4 | 8 | 24;

export interface DepthDecision extends ColorDecision {
  /** What the stream reports, as from tty.WriteStream.getColorDepth; 1 for a stream that is not a TTY. */
  readonly streamDepth: number;
}

const FORCE_LEVELS: Readonly<Record<string, ColorDepth>> = { '1': 4, '2': 8, '3': 24 };

function normalized(depth: number): ColorDepth {
  if (depth >= 24) return 24;
  if (depth >= 8) return 8;
  return 4;
}

/**
 * Whether there is colour is colorEnabled's decision alone. Its depth is the FORCE_COLOR level when one is named,
 * otherwise the stream's own on a TTY, never below the 16 colours; BRUISE_COLOR=16 caps it there for light backgrounds.
 */
export function colorDepth(decision: DepthDecision): ColorDepth {
  if (!colorEnabled(decision)) return 1;
  const { env, isTTY, streamDepth } = decision;
  const forced = FORCE_LEVELS[env.FORCE_COLOR ?? ''];
  const depth = forced ?? (isTTY ? normalized(streamDepth) : 4);
  return env.BRUISE_COLOR === '16' ? 4 : depth;
}

const SGR = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** The text as it shows on screen: escape sequences take no columns. */
export function visibleLength(text: string): number {
  return text.replace(SGR, '').length;
}

export function stripAnsi(text: string): string {
  return text.replace(SGR, '');
}
