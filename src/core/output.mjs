// One reporter per process. Under --json stdout carries exactly one JSON document
// and nothing else; everything a human reads goes to stderr (FR-022).

import path from "node:path";

import { sortDiagnostics } from "./diagnostics.mjs";

const SGR = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

const SEVERITY_COLOUR = { error: "red", warning: "yellow", env: "cyan" };

function wantsColour({ noColor, stream, env }) {
  if (noColor) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0") return true;
  if (env.TERM === "dumb") return false;
  return Boolean(stream && stream.isTTY);
}

/** Writes exactly one JSON document, newline-terminated. */
export function writeJsonDocument(stream, obj) {
  stream.write(JSON.stringify(obj, null, 2) + "\n");
}

/**
 * How a path is shown to a human. Relativising to the cwd unconditionally is how you get
 * `../../../tmp/unp` — longer than the absolute path and harder to read. The cwd-relative form
 * only wins when it stays inside the cwd and is actually shorter; otherwise the absolute path
 * is the one that pastes back into the shell it was printed in.
 *
 * A relative input that already escapes the cwd is re-resolved, so a caller that relativised
 * too eagerly can be repaired by passing its own output back through here.
 *
 * @param {string} p
 * @param {string} [cwd]
 * @returns {string}
 */
export function displayPath(p, cwd = process.cwd()) {
  if (typeof p !== "string" || p === "") return p;
  const absolute = path.isAbsolute(p) ? p : p.startsWith("..") ? path.resolve(cwd, p) : null;
  if (absolute === null) return p;
  const rel = path.relative(cwd, absolute);
  if (rel === "") return ".";
  if (rel.startsWith("..")) return absolute;
  return rel.length < absolute.length ? rel : absolute;
}

const PLAIN = new Proxy({}, { get: () => (s) => String(s) });

function paintersFor(enabled) {
  if (!enabled) return PLAIN;
  const out = {};
  for (const [name, code] of Object.entries(SGR)) {
    if (name === "reset") continue;
    out[name] = (s) => `${code}${s}${SGR.reset}`;
  }
  return out;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Payload keys whose string value is a place, not a fact, and so reads better as a path.
const PLACE_KEYS = new Set(["root", "dir", "file", "out", "outDir", "outdir", "path", "target", "config", "workspace"]);

/**
 * The last-resort human line for a command that printed nothing and supplied no `humanSummary`.
 * One line, derived from the payload — never the payload itself, which is what `--json` is for.
 */
function fallbackSummary(commandName, rest, ok, toPath) {
  const counts = [];
  let where = null;
  for (const [key, value] of Object.entries(rest)) {
    if (Array.isArray(value)) counts.push(`${value.length} ${key}`);
    else if (typeof value === "number" && Number.isFinite(value)) counts.push(`${value} ${key}`);
    else if (typeof value === "string" && value !== "" && where === null && PLACE_KEYS.has(key)) where = value;
  }
  const head = commandName ? `vx ${commandName}` : "done";
  const body = counts.length > 0 ? counts.slice(0, 3).join(", ") : ok ? "ok" : "failed";
  const place = where === null ? null : toPath(where);
  return place && place !== "." ? `${head}: ${body} — ${place}` : `${head}: ${body}`;
}

/**
 * @param {{ json?: boolean, verbose?: boolean, quiet?: boolean, noColor?: boolean,
 *           command?: string|null, cwd?: string, stdout?: NodeJS.WritableStream,
 *           stderr?: NodeJS.WritableStream, env?: object }} [options]
 */
export function createReporter({
  json = false,
  verbose = false,
  quiet = false,
  noColor = false,
  command = null,
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
} = {}) {
  const colour = paintersFor(wantsColour({ noColor, stream: stderr, env }));
  const collected = [];
  let commandName = command;
  let resultWritten = false;
  let printed = false;

  const line = (text) => {
    printed = true;
    stderr.write(`${text}\n`);
  };

  const reporter = {
    isJson: json,
    get isVerbose() {
      return verbose;
    },
    get isQuiet() {
      return quiet;
    },
    get command() {
      return commandName;
    },
    colour,

    /** True once anything at all has gone to stderr this run. */
    get hasPrinted() {
      return printed;
    },

    /** The paste-able rendering of a path, relative to this run's cwd. */
    path(p) {
      return displayPath(p, cwd);
    },

    setCommand(name) {
      commandName = name;
      return reporter;
    },

    step(message) {
      if (verbose && !quiet) line(colour.dim(`  ${message}`));
    },

    /**
     * A line that belongs to someone else — a template's `console.error` relayed from the build
     * child. Always on stderr, dimmed, prefixed by the caller; hidden only by --quiet, never by
     * --json, because the only debugging tool inside a sandboxed template is printing.
     */
    forward(message) {
      if (!quiet) line(colour.dim(String(message)));
    },

    info(message) {
      if (!quiet) line(String(message));
    },

    warn(message) {
      line(`${colour.yellow("warning")} ${message}`);
    },

    error(message) {
      line(`${colour.red("error")}  ${message}`);
    },

    table(rows, columns) {
      if (quiet || !rows || rows.length === 0) return;
      const cols = (columns ?? Object.keys(rows[0])).map((c) =>
        typeof c === "string" ? { key: c, label: c } : { label: c.key, ...c },
      );
      const cell = (row, col) => {
        const v = typeof col.value === "function" ? col.value(row) : row[col.key];
        return v === undefined || v === null ? "" : String(v);
      };
      const widths = cols.map((col) => Math.max(String(col.label).length, ...rows.map((r) => cell(r, col).length)));
      const fmt = (values) =>
        values
          .map((v, i) => (cols[i].align === "right" ? v.padStart(widths[i]) : v.padEnd(widths[i])))
          .join("  ")
          .trimEnd();
      line(colour.dim(fmt(cols.map((c) => String(c.label)))));
      for (const row of rows) line(fmt(cols.map((c) => cell(row, c))));
    },

    /** Human: the grep-friendly two-line form. JSON: buffered for the envelope. */
    diagnostics(list) {
      if (!list || list.length === 0) return;
      collected.push(...list);
      if (json) return;
      const sorted = sortDiagnostics(list);
      const sevWidth = Math.max(...sorted.map((d) => d.severity.length));
      const codeWidth = Math.max(...sorted.map((d) => String(d.code).length));
      // A diagnostic `path` is either a JSON pointer or a file path, and the two are not
      // distinguishable once both start with "/". Only the eagerly-relativised form is safe to
      // re-render as a path: no JSON pointer ever begins with "..".
      const shown = (d) => (typeof d.path === "string" && d.path.startsWith("..") ? reporter.path(d.path) : String(d.path ?? ""));
      const pathWidth = Math.max(14, ...sorted.map((d) => shown(d).length));
      const indent = " ".repeat(sevWidth + 2 + codeWidth + 2);
      for (const d of sorted) {
        const paint = colour[SEVERITY_COLOUR[d.severity] ?? "dim"] ?? ((s) => s);
        const severity = paint(d.severity.padEnd(sevWidth));
        const code = colour.bold(String(d.code).padEnd(codeWidth));
        const where = shown(d).padEnd(pathWidth);
        line(`${severity}  ${code}  ${where}  ${d.message}`);
        if (d.hint) line(colour.dim(`${indent}hint: ${d.hint}`));
      }
      if (quiet) return;
      const counts = new Map();
      for (const d of sorted) counts.set(d.severity, (counts.get(d.severity) ?? 0) + 1);
      const parts = [];
      for (const [sev, n] of counts) parts.push(sev === "env" ? `${n} environment` : plural(n, sev));
      line(colour.dim(parts.join(", ")));
    },

    /** The one JSON document, or a human summary. Called once, by main.mjs. */
    result(payload = {}) {
      if (resultWritten) return;
      resultWritten = true;
      const { command: cmd, ok, exitCode, diagnostics, humanSummary, ...rest } = payload;
      const diags = diagnostics ?? collected;
      const code = exitCode ?? (diags.some((d) => d.severity === "error") ? 1 : 0);
      if (json) {
        writeJsonDocument(stdout, {
          schemaVersion: 1,
          command: cmd ?? commandName,
          ok: ok ?? code === 0,
          exitCode: code,
          ...rest,
          diagnostics: sortDiagnostics(diags),
        });
        return;
      }
      if (quiet) return;
      if (typeof humanSummary === "function") {
        humanSummary(reporter);
        return;
      }
      if (typeof humanSummary === "string") {
        if (humanSummary !== "") line(humanSummary);
        return;
      }
      // Commands print their own human output — a page map, a checklist, a block reference — and
      // it is good. Repeating the payload underneath it is noise, so the fallback stays silent
      // unless this run has said nothing at all.
      if (printed) return;
      line(fallbackSummary(cmd ?? commandName, rest, ok ?? code === 0, reporter.path));
    },
  };

  return reporter;
}
