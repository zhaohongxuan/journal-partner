// Resolve timestamp capsule colors against the terminal's real background.

type RGB = [number, number, number];

function parseHex(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex(c: RGB): string {
  return '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
}

/** `ratio` of `over` blended on top of `base`. */
export function mixHex(base: RGB, over: string, ratio: number): string {
  const o = parseHex(over);
  if (!o) return toHex(base);
  return toHex(base.map((v, i) => v * (1 - ratio) + o[i] * ratio) as RGB);
}

/** Parse an OSC 11 reply such as `rgb:1e1e/1e1e/1e1e` (1-4 hex digits per channel). */
export function parseOsc11(reply: string): RGB | null {
  const m = /rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(reply);
  if (!m) return null;
  return [m[1], m[2], m[3]].map(h => (parseInt(h, 16) / (16 ** h.length - 1)) * 255) as RGB;
}

/** Ask the terminal for its background color; resolves null when unsupported. */
export function queryTerminalBackground(timeoutMs = 150): Promise<RGB | null> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== 'function') return Promise.resolve(null);
  return new Promise(resolve => {
    let buf = '';
    const wasRaw = stdin.isRaw;
    const finish = (rgb: RGB | null) => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      resolve(rgb);
    };
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const rgb = parseOsc11(buf);
      if (rgb) finish(rgb);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
    stdout.write('\x1b]11;?\x07');
  });
}

export interface StampColors { fg: string; bg: string }
/** `fg` is the timestamp text, `sel` the selected row tint; `bg` is unused by the TUI. */
export interface RowColors { fg: string; bg: string; sel: string; bar: string }

/** Text keeps the accent color; the capsule is the accent tinted into the terminal background. */
export function resolveStamp(
  termBg: RGB | null,
  light: StampColors,
  dark: StampColors,
): RowColors {
  const bgGuess: RGB = termBg ?? (isLightFromEnv() ? [255, 255, 255] : [30, 30, 30]);
  const isLight = (0.299 * bgGuess[0] + 0.587 * bgGuess[1] + 0.114 * bgGuess[2]) > 140;
  const fg = (isLight ? light : dark).fg;
  return {
    fg,
    bg: mixHex(bgGuess, fg, isLight ? 0.12 : 0.16),
    sel: mixHex(bgGuess, fg, isLight ? 0.05 : 0.07),
    // The status bar: a slightly lifted (dark terminal) or slightly dimmed (light terminal) strip of the background.
    bar: isLight ? mixHex(bgGuess, '#000000', 0.07) : mixHex(bgGuess, '#ffffff', 0.10),
  };
}

function isLightFromEnv(): boolean {
  const bg = Number((process.env.COLORFGBG ?? '').split(';').pop());
  return bg === 7 || bg === 15;
}
