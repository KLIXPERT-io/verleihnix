// FR-026. `build --watch` stays resident and rebuilds the file that changed, nothing else.
// The rule the whole module is built around: nothing that happens during a rebuild may kill the
// watcher. An author saving a half-finished JSON file is the normal case, not an exception.

import fs from "node:fs";
import path from "node:path";

import { EXIT } from "../core/errors.mjs";
import { sortDiagnostics } from "../core/diagnostics.mjs";
import { buildMagnets } from "./index.mjs";
import { formatMs } from "./report.mjs";

const DEBOUNCE_MS = 200;

const PLAIN = new Proxy({}, { get: () => (s) => String(s) });

const slugOf = (file) => path.basename(file).replace(/\.json$/i, "");

const isDataFile = (name) => name.endsWith(".json") && !name.endsWith(".report.json");

function clock(colour) {
  return colour.dim(new Date().toTimeString().slice(0, 8));
}

/**
 * @param {{ files: string[], all?: boolean, contentDir: string,
 *           template?: { name: string, version: string }, options: object }} args
 * @returns {Promise<{ exitCode: number, payload: object, diagnostics: object[] }>}
 */
export async function watchBuild({ files, all = false, contentDir, template = null, options }) {
  const reporter = options.reporter;
  const colour = reporter?.colour ?? PLAIN;
  const selected = new Set(files.map((file) => path.resolve(file)));

  let builds = 0;
  let lastDiagnostics = [];

  const runBuild = async (batch, { label }) => {
    const started = Date.now();
    builds += 1;
    try {
      const outcome = await buildMagnets(batch, options);
      lastDiagnostics = outcome.diagnostics;
      if (outcome.diagnostics.length > 0) reporter.diagnostics(sortDiagnostics(outcome.diagnostics));
      const pages = outcome.reports.reduce((sum, report) => sum + report.total, 0);
      reporter.info(
        `${clock(colour)} ${label} ${outcome.exitCode === EXIT.OK ? colour.green("ok") : colour.red("failed")}`
        + `  ${pages} pages  ${formatMs(Date.now() - started)}`,
      );
    } catch (error) {
      // A throw here is one bad save, not the end of the session.
      reporter.error(`${slugOf(batch[0] ?? "")}: ${error.message}`);
      if (error.hint) reporter.info(colour.dim(`       hint: ${error.hint}`));
    }
  };

  await runBuild([...selected], { label: "initial build" });

  return new Promise((resolve) => {
    const pending = new Set();
    let timer = null;
    let running = false;
    let watcher = null;
    let finished = false;

    const drain = async () => {
      if (running || pending.size === 0) return;
      running = true;
      const batch = [...pending];
      pending.clear();
      try {
        await runBuild(batch, { label: batch.map(slugOf).join(", ") });
      } finally {
        running = false;
        // A save that arrived while the child was rendering gets its own pass.
        if (pending.size > 0) schedule();
      }
    };

    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void drain();
      }, DEBOUNCE_MS);
    };

    const onChange = (_event, filename) => {
      if (!filename) return;
      const name = path.basename(String(filename));
      if (!isDataFile(name)) return;
      const file = path.resolve(contentDir, String(filename));
      if (!all && !selected.has(file)) return;
      if (!fs.existsSync(file)) return;
      if (all) selected.add(file);
      pending.add(file);
      schedule();
    };

    const stop = (code) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigint);
      try {
        watcher?.close();
      } catch {
        // the watcher is going away either way
      }
      reporter.info("");
      reporter.info(colour.dim(`watch stopped after ${builds} ${builds === 1 ? "build" : "builds"}`));
      resolve({
        exitCode: code,
        diagnostics: [],
        payload: {
          watching: contentDir,
          template,
          builds,
          diagnostics: lastDiagnostics.length,
          humanSummary: () => {},
        },
      });
    };

    const onSigint = () => stop(EXIT.OK);

    try {
      watcher = fs.watch(contentDir, { recursive: true }, onChange);
    } catch (error) {
      reporter.warn(`cannot watch ${contentDir} (${error.message}); rebuilding on demand is not available`);
      stop(EXIT.OK);
      return;
    }
    watcher.on("error", (error) => {
      reporter.warn(`the watcher stopped: ${error.message}`);
      stop(EXIT.OK);
    });

    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigint);
    reporter.info(colour.dim(`watching ${contentDir}${all ? "" : ` (${[...selected].map(slugOf).join(", ")})`} — Ctrl-C to stop`));
  });
}
