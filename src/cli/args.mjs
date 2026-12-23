// One declarative parser for the whole CLI. A command declares its flags; everything
// it did not declare is a usage error, because a silently ignored flag is a wrong build.
import { UsageError } from "../core/errors.mjs";

const TRUTHY = new Set(["true", "yes", "y", "1", "on"]);
const FALSY = new Set(["false", "no", "n", "0", "off"]);

/** @typedef {{ type: "boolean"|"string"|"number"|"list", short?: string, default?: any,
 *              describe: string, placeholder?: string, choices?: string[], arity?: number,
 *              label?: string }} FlagSpec */

/** @typedef {{ name: string, variadic?: boolean, required?: boolean, describe: string,
 *              placeholder?: string }} PositionalSpec */

/** `skip-presets` on the command line, `skipPresets` in the handler. */
export function camel(name) {
  return name.replace(/-+([a-z0-9])/g, (_, c) => c.toUpperCase());
}

/** Levenshtein, capped at the length of the longer string. Used only for "did you mean". */
export function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = row;
  }
  return prev[b.length];
}

/** The nearest candidate, or null when nothing is near enough to be worth suggesting. */
export function closest(input, candidates, limit) {
  const needle = String(input).toLowerCase();
  const max = limit ?? Math.max(2, Math.floor(needle.length / 3));
  let best = null;
  let bestScore = Infinity;
  for (const candidate of candidates) {
    const score = editDistance(needle, String(candidate).toLowerCase());
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return bestScore <= max ? best : null;
}

function longForms(flags) {
  const names = [];
  for (const [name, spec] of Object.entries(flags)) {
    names.push(`--${name}`);
    if (spec.type === "boolean") names.push(`--no-${name}`);
  }
  return names;
}

function setValue(values, name, value) {
  values[name] = value;
  const key = camel(name);
  if (key !== name) values[key] = value;
}

function pushList(values, name, items) {
  const key = camel(name);
  const current = Array.isArray(values[name]) ? values[name] : [];
  const next = current.concat(items);
  values[name] = next;
  if (key !== name) values[key] = next;
}

function usageHint(hint, usage) {
  if (hint && usage) return `${hint} Usage: ${usage}`;
  return hint ?? (usage ? `Usage: ${usage}` : null);
}

function coerceNumber(raw, flag, name) {
  const text = String(raw).trim();
  const value = text === "" ? Number.NaN : Number(text);
  if (!Number.isFinite(value)) {
    throw new UsageError(`--${name} expects a number, got "${raw}"`, {
      hint: `Pass a number, for example --${name} ${flag.default ?? 4}.`,
    });
  }
  return value;
}

function checkChoice(raw, flag, name) {
  if (!flag.choices || flag.choices.includes(raw)) return raw;
  const guess = closest(raw, flag.choices);
  throw new UsageError(`--${name} does not accept "${raw}"`, {
    hint: `${guess ? `Did you mean --${name} ${guess}? ` : ""}Valid values: ${flag.choices.join(", ")}.`,
  });
}

function applyValue(values, name, flag, raw) {
  if (flag.type === "list") {
    const items = raw
      .flatMap((value) => String(value).split(","))
      .map((value) => value.trim())
      .filter((value) => value !== "")
      .map((value) => checkChoice(value, flag, name));
    pushList(values, name, items);
    return;
  }
  const last = raw[raw.length - 1];
  if (flag.type === "number") {
    setValue(values, name, coerceNumber(last, flag, name));
    return;
  }
  setValue(values, name, checkChoice(String(last), flag, name));
}

function parseBoolean(raw, name) {
  const text = String(raw).trim().toLowerCase();
  if (TRUTHY.has(text)) return true;
  if (FALSY.has(text)) return false;
  throw new UsageError(`--${name} expects true or false, got "${raw}"`, {
    hint: `Write --${name} to turn it on and --no-${name} to turn it off.`,
  });
}

/**
 * @param {string[]} argv
 * @param {{ flags?: Record<string, FlagSpec>, positionals?: PositionalSpec[],
 *           allowRest?: boolean, usage?: string, command?: string }} options
 * @returns {{ values: Record<string, any>, positionals: string[], rest: string[] }}
 */
export function parseArgs(argv, { flags = {}, positionals = [], allowRest = false, usage = null, command = null } = {}) {
  const shorts = new Map();
  for (const [name, spec] of Object.entries(flags)) {
    if (spec.short) shorts.set(spec.short, name);
  }

  const values = {};
  for (const [name, spec] of Object.entries(flags)) {
    if (spec.default !== undefined) setValue(values, name, spec.default);
  }

  const known = longForms(flags);
  const label = command ? `vx ${command}` : "vx";
  const out = [];
  const rest = [];
  let terminated = false;

  const unknownFlag = (token) => {
    const guess = closest(token, known);
    return new UsageError(`unknown flag ${token}`, {
      hint: `${guess ? `Did you mean ${guess}? ` : ""}Run \`${label} --help\` for the flags this command accepts.`,
    });
  };

  const isValue = (token, flag) => {
    if (token === undefined) return false;
    if (token === "-") return true;
    if (!token.startsWith("-")) return true;
    return flag.type === "number" && /^-\d/.test(token);
  };

  const takeValues = (name, flag, index) => {
    const arity = flag.arity ?? 1;
    const raw = [];
    let cursor = index;
    while (raw.length < arity) {
      const next = argv[cursor + 1];
      // A flag declared `optional: true` may stand alone (`--from-preset`): it then reads as `true`.
      if (flag.optional === true && raw.length === 0 && !isValue(next, flag)) {
        setValue(values, name, true);
        return cursor;
      }
      if (!isValue(next, flag)) {
        const form = flag.placeholder ?? "<value>";
        throw new UsageError(
          arity === 1
            ? `--${name} expects a value`
            : `--${name} expects ${arity} values, got ${raw.length}`,
          { hint: `Write it as --${name} ${arity === 1 ? form : `${form}`}.` },
        );
      }
      raw.push(next);
      cursor += 1;
    }
    applyValue(values, name, flag, raw);
    return cursor;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (terminated) {
      (allowRest ? rest : out).push(token);
      continue;
    }
    if (token === "--") {
      terminated = true;
      continue;
    }
    if (token === "-" || !token.startsWith("-")) {
      out.push(token);
      continue;
    }

    if (token.startsWith("--")) {
      let body = token.slice(2);
      let inline = null;
      const eq = body.indexOf("=");
      if (eq >= 0) {
        inline = body.slice(eq + 1);
        body = body.slice(0, eq);
      }
      let negated = false;
      let flag = flags[body];
      if (!flag && body.startsWith("no-")) {
        const base = body.slice(3);
        const candidate = flags[base];
        if (candidate && candidate.type === "boolean") {
          flag = candidate;
          body = base;
          negated = true;
        }
      }
      if (!flag) throw unknownFlag(`--${body}`);

      if (flag.type === "boolean") {
        const on = inline === null ? true : parseBoolean(inline, body);
        setValue(values, body, negated ? !on : on);
        continue;
      }
      if (negated) throw unknownFlag(token);
      if (inline !== null) {
        applyValue(values, body, flag, [inline]);
        continue;
      }
      i = takeValues(body, flag, i);
      continue;
    }

    const cluster = token.slice(1);
    for (let k = 0; k < cluster.length; k += 1) {
      const char = cluster[k];
      const name = shorts.get(char);
      if (!name) {
        const available = [...shorts.keys()].map((short) => `-${short}`).join(", ");
        throw new UsageError(`unknown flag -${char}`, {
          hint: `Short flags here: ${available || "none"}. Run \`${label} --help\` for the long ones.`,
        });
      }
      const flag = flags[name];
      if (flag.type === "boolean") {
        setValue(values, name, true);
        continue;
      }
      const tail = cluster.slice(k + 1);
      if (tail !== "") {
        applyValue(values, name, flag, [tail.startsWith("=") ? tail.slice(1) : tail]);
        k = cluster.length;
        continue;
      }
      i = takeValues(name, flag, i);
      k = cluster.length;
    }
  }

  const required = positionals.filter((spec) => spec.required);
  if (out.length < required.length) {
    const missing = required[out.length];
    throw new UsageError(`${label} needs ${missing.placeholder ?? `<${missing.name}>`}`, {
      hint: usageHint(missing.describe ? `${missing.describe[0].toUpperCase()}${missing.describe.slice(1)}.` : null, usage),
    });
  }
  const variadic = positionals.some((spec) => spec.variadic);
  if (!variadic && !allowRest && out.length > positionals.length) {
    const extra = out[positionals.length];
    throw new UsageError(`unexpected argument "${extra}"`, {
      hint: usageHint(
        positionals.length === 0 ? `${label} takes no arguments.` : null,
        usage,
      ),
    });
  }

  return { values, positionals: out, rest };
}
