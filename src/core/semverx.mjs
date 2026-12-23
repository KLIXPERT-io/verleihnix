// Thin, opinionated wrappers over semver, so the rest of the engine never has to
// remember argument order or the pre-release flags.

import semver from "semver";
import { UsageError } from "./errors.mjs";

const OPTIONS = { includePrerelease: true, loose: false };

/** "acme/guide@^1.0" → { name, range }. A bare name means any version. */
export function parseTemplateRef(ref) {
  const raw = String(ref ?? "").trim();
  if (raw === "") {
    throw new UsageError("template reference is empty", {
      hint: 'Write the reference as "<customer>/<template>@<range>", for example "acme/guide@^1.0".',
    });
  }
  const at = raw.lastIndexOf("@");
  const name = at > 0 ? raw.slice(0, at) : raw;
  const range = at > 0 ? raw.slice(at + 1).trim() : "*";
  if (!/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?$/i.test(name)) {
    throw new UsageError(`"${raw}" is not a template reference`, {
      hint: 'Use "<customer>/<template>@<range>", for example "acme/guide@^1.0".',
    });
  }
  if (semver.validRange(range, OPTIONS) === null) {
    throw new UsageError(`"${range}" is not a semver range (in "${raw}")`, {
      hint: 'Use a semver range such as "^1.0", "~1.2.0", ">=1.0.0 <2.0.0" or "*".',
    });
  }
  return { name, range };
}

export function satisfiesRange(version, range) {
  const v = semver.coerce(version, OPTIONS);
  if (v === null || semver.validRange(range, OPTIONS) === null) return false;
  return semver.satisfies(v, range, OPTIONS);
}

/** Highest version of `versions` inside `range`, or null. */
export function pickHighest(versions, range) {
  const usable = (versions ?? []).map((v) => semver.coerce(v, OPTIONS)).filter(Boolean).map((v) => v.version);
  if (usable.length === 0 || semver.validRange(range, OPTIONS) === null) return null;
  return semver.maxSatisfying(usable, range, OPTIONS);
}

/** True when the version misses the range and the miss is in the major (LM-E009). */
export function majorMismatch(range, version) {
  const v = semver.coerce(version, OPTIONS);
  if (v === null) return true;
  if (satisfiesRange(v.version, range)) return false;
  const floor = semver.validRange(range, OPTIONS) === null ? null : semver.minVersion(range, OPTIONS);
  return floor === null ? true : floor.major !== v.major;
}

/** "major" | "minor" | "patch" | "none" | "downgrade" */
export function bumpKind(oldVer, newVer) {
  const a = semver.coerce(oldVer, OPTIONS);
  const b = semver.coerce(newVer, OPTIONS);
  if (a === null || b === null) {
    throw new UsageError(`cannot compare versions "${oldVer}" and "${newVer}"`, {
      hint: "Give both versions as semver, for example 1.2.0.",
    });
  }
  if (semver.eq(a, b, OPTIONS)) return "none";
  if (semver.lt(b, a, OPTIONS)) return "downgrade";
  const kind = semver.diff(a, b);
  if (kind === "major" || kind === "premajor") return "major";
  if (kind === "minor" || kind === "preminor") return "minor";
  return "patch";
}
