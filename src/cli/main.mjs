// The entry point. It resolves one command, builds its context, and turns whatever comes
// back - a result, a diagnostic list, a thrown VxError - into exactly one exit code and,
// under --json, exactly one JSON document on stdout.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { EXIT, EnvError, UsageError, isVxError } from "../core/errors.mjs";
import { createReporter, writeJsonDocument } from "../core/output.mjs";
import { closest, parseArgs } from "./args.mjs";
import { engineVersion, printHelp } from "./help.mjs";
import {
  FAMILIES,
  GLOBAL_FLAGS,
  commandPath,
  familyCommands,
  findFamily,
  resolveCommand,
} from "./registry.mjs";

const silenced = new WeakSet();

/** A CLI that is piped into `head` must die quietly, not with a stack trace. */
function silenceEpipe(stream) {
  if (!stream || silenced.has(stream)) return;
  silenced.add(stream);
  stream.on("error", (err) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") return;
    process.exitCode = EXIT.FAIL;
  });
}

/**
 * A permissive first look at the global flags, before the command is known: the reporter has
 * to exist before the strict parse, or a usage error could not be rendered as JSON.
 */
function prescanGlobals(argv) {
  const shorts = new Map(
    Object.entries(GLOBAL_FLAGS)
      .filter(([, spec]) => spec.short)
      .map(([name, spec]) => [spec.short, name]),
  );
  const found = { json: false, verbose: false, quiet: false, color: true, help: false, version: false, cwd: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") break;
    if (!token.startsWith("-") || token === "-") continue;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = token.slice(2, eq < 0 ? undefined : eq);
      const inline = eq < 0 ? null : token.slice(eq + 1);
      if (name === "no-color") found.color = false;
      else if (name === "cwd") found.cwd = inline ?? argv[++i] ?? null;
      else if (name in found && GLOBAL_FLAGS[name]?.type === "boolean") {
        found[name] = inline === null ? true : !/^(false|no|0|off)$/i.test(inline);
      }
      continue;
    }
    for (const char of token.slice(1)) {
      const name = shorts.get(char);
      if (name && GLOBAL_FLAGS[name].type === "boolean") found[name] = true;
    }
  }
  return found;
}

function renderError(err, { json, verbose, command, helpCommand, stdout, stderr, reporter }) {
  const known = isVxError(err);
  const exitCode = known ? err.exitCode ?? EXIT.FAIL : EXIT.FAIL;
  const code = known ? err.code ?? null : null;
  const message = known
    ? err.message
    : `internal error: ${err?.message ?? String(err)}`;
  const hint = known
    ? err.hint ?? null
    : "This is a bug in verleihnix. Re-run with --verbose for the stack trace.";

  if (json) {
    writeJsonDocument(stdout, {
      schemaVersion: 1,
      command,
      ok: false,
      exitCode,
      error: { code, message, hint, path: known ? err.path ?? null : null },
      diagnostics: [],
    });
    return exitCode;
  }

  const where = [code, known ? err.path : null].filter(Boolean).join("  ");
  const text = where ? `${where}  ${message}` : message;
  if (reporter) reporter.error(text);
  else stderr.write(`error  ${text}\n`);
  if (hint) stderr.write(`       hint: ${hint}\n`);
  const needsFooter = !(hint ?? "").includes("--help") && !(hint ?? "").includes("Usage:");
  if (exitCode === EXIT.USAGE && needsFooter) {
    stderr.write(`       hint: Run \`vx ${helpCommand ? `${helpCommand} ` : ""}--help\` for usage.\n`);
  }
  if (verbose && err?.stack) stderr.write(`${err.stack}\n`);
  if (verbose && err?.cause?.stack) stderr.write(`caused by: ${err.cause.stack}\n`);
  return exitCode;
}

function unknownFamily(name) {
  const families = FAMILIES.map((family) => family.name);
  const top = familyCommands(null).map((command) => command.name);
  // `vx skills` alone: the top-level command it starts is the one meant.
  const guess = top.find((command) => command.startsWith(`${name} `)) ?? closest(name, [...families, ...top]);
  return new UsageError(`unknown family "${name}"`, {
    hint: `${guess ? `Did you mean \`vx ${guess}\`? ` : ""}Families: ${families.join(", ")}. Commands: ${top.join(", ")}.`,
  });
}

function unknownCommand(family, name) {
  const names = familyCommands(family).map((command) => command.name);
  const guess = closest(name, names);
  return new UsageError(`unknown command "vx ${family} ${name}"`, {
    hint: `${guess ? `Did you mean \`vx ${family} ${guess}\`? ` : ""}Commands: ${names.join(", ")}.`,
  });
}

function resolveCwd(value) {
  const dir = path.resolve(process.cwd(), value ?? ".");
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new EnvError("--cwd points at a directory that does not exist", {
      path: dir,
      hint: "Point --cwd at an existing directory, or drop it and run from the workspace.",
    });
  }
  if (!stat.isDirectory()) {
    throw new EnvError("--cwd points at a file, not a directory", {
      path: dir,
      hint: "Point --cwd at the workspace directory, not at a file inside it.",
    });
  }
  return dir;
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} the exit code; main never calls process.exit itself.
 */
export async function main(argv = process.argv.slice(2)) {
  const stdout = process.stdout;
  const stderr = process.stderr;
  silenceEpipe(stdout);
  silenceEpipe(stderr);

  const pre = prescanGlobals(argv);
  let command = "vx";
  let helpCommand = "";
  let reporter = null;

  try {
    if (!pre.color) process.env.NO_COLOR = "1";

    if (pre.version) {
      if (pre.json) {
        writeJsonDocument(stdout, {
          schemaVersion: 1,
          command: "version",
          ok: true,
          exitCode: EXIT.OK,
          version: engineVersion(),
          diagnostics: [],
        });
      } else {
        stdout.write(`${engineVersion()}\n`);
      }
      return EXIT.OK;
    }

    const resolution = resolveCommand(argv);

    if (resolution.kind === "root") {
      return printHelp({ kind: "root" }, { json: pre.json, stdout });
    }
    if (resolution.kind === "family") {
      return printHelp({ kind: "family", family: findFamily(resolution.family) }, { json: pre.json, stdout });
    }
    if (resolution.kind === "unknown-family") {
      command = resolution.name;
      throw unknownFamily(resolution.name);
    }
    if (resolution.kind === "unknown-command") {
      command = `${resolution.family} ${resolution.name}`;
      helpCommand = resolution.family;
      if (pre.help) {
        return printHelp({ kind: "family", family: findFamily(resolution.family) }, { json: pre.json, stdout });
      }
      throw unknownCommand(resolution.family, resolution.name);
    }

    const entry = resolution.command;
    command = commandPath(entry);
    helpCommand = command;

    if (pre.help) {
      return printHelp({ kind: "command", command: entry }, { json: pre.json, stdout });
    }

    const args = parseArgs(resolution.argv, {
      flags: { ...GLOBAL_FLAGS, ...entry.flags },
      positionals: entry.positionals ?? [],
      usage: entry.usage,
      command,
    });

    if (args.values.help) {
      return printHelp({ kind: "command", command: entry }, { json: pre.json, stdout });
    }

    const json = Boolean(args.values.json);
    const verbose = Boolean(args.values.verbose);
    const cwd = resolveCwd(args.values.cwd);

    reporter = createReporter({
      json,
      verbose,
      quiet: Boolean(args.values.quiet),
      noColor: args.values.color === false,
      command,
      cwd,
      stdout,
      stderr,
      env: process.env,
    });

    let handler;
    try {
      handler = await entry.load();
    } catch (err) {
      if (isVxError(err)) throw err;
      if (err?.code === "ERR_MODULE_NOT_FOUND") {
        throw new EnvError(`the \`vx ${command}\` command is missing from this install`, {
          hint: "Reinstall verleihnix; one of its modules did not ship. `vx doctor` shows the rest.",
          cause: err,
        });
      }
      throw err;
    }
    if (typeof handler !== "function") {
      throw new EnvError(`the \`vx ${command}\` command did not export a handler`, {
        hint: "Reinstall verleihnix; this install is inconsistent.",
      });
    }

    const result = (await handler({ args, reporter, cwd, env: process.env })) ?? {};
    const diagnostics = result.diagnostics ?? [];
    const exitCode = result.exitCode ?? EXIT.OK;

    if (diagnostics.length > 0) reporter.diagnostics(diagnostics);
    reporter.result({
      command,
      ok: exitCode === EXIT.OK,
      exitCode,
      ...(result.payload ?? {}),
      diagnostics,
    });
    return exitCode;
  } catch (err) {
    return renderError(err, {
      json: reporter ? reporter.isJson : pre.json,
      verbose: pre.verbose,
      command,
      helpCommand,
      stdout,
      stderr,
      reporter,
    });
  }
}
