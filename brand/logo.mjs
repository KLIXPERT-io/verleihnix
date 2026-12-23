/**
 * The verleihnix identity, as data. Same idiom as Miraculix (../../miraculix/web/src/lib/logo.ts):
 * a block-and-shadow wordmark for terminals, and a pixel monogram (the wordmark's V,
 * solid cells only) for icons. Change these two constants and re-run generate-icons.mjs.
 */

/** The full wordmark: "ANSI Shadow" figlet font, six rows of 74 columns, monospace only. */
export const ASCII_LOGO = `██╗   ██╗███████╗██████╗ ██╗     ███████╗██╗██╗  ██╗███╗   ██╗██╗██╗  ██╗
██║   ██║██╔════╝██╔══██╗██║     ██╔════╝██║██║  ██║████╗  ██║██║╚██╗██╔╝
██║   ██║█████╗  ██████╔╝██║     █████╗  ██║███████║██╔██╗ ██║██║ ╚███╔╝
╚██╗ ██╔╝██╔══╝  ██╔══██╗██║     ██╔══╝  ██║██╔══██║██║╚██╗██║██║ ██╔██╗
 ╚████╔╝ ███████╗██║  ██║███████╗███████╗██║██║  ██║██║ ╚████║██║██╔╝ ██╗
  ╚═══╝  ╚══════╝╚═╝  ╚═╝╚══════╝╚══════╝╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚═╝╚═╝  ╚═╝`;

/** Tagline under the wordmark. */
export const TAGLINE = "Lead magnets, rendered.";

/**
 * The monogram as a pixel grid: `#` is ink, `.` is paper. Ten cells wide by seven
 * tall, like the Miraculix M, so the two marks sit at the same weight side by side.
 */
export const MARK_ROWS = [
  "##......##",
  "##......##",
  "##......##",
  "##......##",
  ".##....##.",
  "..##..##..",
  "...####...",
];

export const MARK_WIDTH = MARK_ROWS[0].length;
export const MARK_HEIGHT = MARK_ROWS.length;

/** The monogram as SVG path data, one subpath per run of adjacent ink cells. */
export function markPathData({ cell = 1, x = 0, y = 0 } = {}) {
  const parts = [];
  for (const [row, cells] of MARK_ROWS.entries()) {
    let start = -1;
    for (let column = 0; column <= MARK_WIDTH; column += 1) {
      const ink = cells[column] === "#";
      if (ink && start < 0) start = column;
      if (ink || start < 0) continue;
      const left = x + start * cell;
      const top = y + row * cell;
      const width = (column - start) * cell;
      parts.push(`M${left} ${top}h${width}v${cell}h${-width}z`);
      start = -1;
    }
  }
  return parts.join("");
}
