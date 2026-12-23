// pdfjs-dist, imported quietly. Its Node build looks for the optional @napi-rs/canvas while it is
// being imported and, when the package is absent — an install without optional dependencies, or
// the single binary, which leaves it out — says so with four `console.log` warnings: on stdout,
// before any `verbosity` option can reach it. Under --json stdout belongs to exactly one document,
// and the engine needs the canvas for one thing only, `--renderer pdfjs`, where it reports a
// missing one itself (LM-X001). So those warnings are dropped, and anything else pdfjs prints
// while it loads goes to stderr.

const SPECIFIER = "pdfjs-dist/legacy/build/pdf.mjs";
const CANVAS_WARNING = /^Warning: Cannot (?:load "@napi-rs\/canvas"|polyfill `)/;

let pending = null;

/** The legacy build of pdfjs-dist, imported once; a failed import may be tried again. */
export function importPdfjs() {
  pending ??= quietly(() => import(SPECIFIER)).catch((error) => {
    pending = null;
    throw error;
  });
  return pending;
}

async function quietly(load) {
  const log = console.log;
  console.log = (...args) => {
    if (typeof args[0] === "string" && CANVAS_WARNING.test(args[0])) return;
    console.error(...args);
  };
  try {
    return await load();
  } finally {
    console.log = log;
  }
}
