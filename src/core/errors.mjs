// Every throw in the engine is one of these. The CLI turns them into an exit code
// and, under --json, into the single document on stdout.

export const EXIT = { OK: 0, FAIL: 1, USAGE: 2, ENV: 3 };

export class VxError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string|null, exitCode?: number, hint?: string|null,
   *           path?: string|null, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    const { code = null, exitCode = EXIT.FAIL, hint = null, path = null, cause } = options;
    super(message, cause === undefined ? undefined : { cause });
    this.name = new.target.name;
    this.code = code;
    this.exitCode = exitCode;
    this.hint = hint;
    this.path = path;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      path: this.path,
      exitCode: this.exitCode,
    };
  }
}

const withExit = (options, exitCode) => ({ ...options, exitCode: options.exitCode ?? exitCode });

/** Bad flag, bad argument, unknown command. */
export class UsageError extends VxError {
  constructor(message, options = {}) {
    super(message, withExit(options, EXIT.USAGE));
  }
}

/** Validation or build failure. */
export class CheckError extends VxError {
  constructor(message, options = {}) {
    super(message, withExit(options, EXIT.FAIL));
  }
}

/** Missing tool, wrong Node, unreadable directory. */
export class EnvError extends VxError {
  constructor(message, options = {}) {
    super(message, withExit(options, EXIT.ENV));
  }
}

/** Duck-typed: a child process or a second module instance can produce these too. */
export function isVxError(value) {
  return value instanceof VxError ||
    (value instanceof Error && typeof value.exitCode === "number" && "hint" in value);
}
