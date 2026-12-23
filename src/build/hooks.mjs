// The cage the template runs in. Two mechanisms, both proven on Node 24 before this was
// written:
//
//   1. a resolve hook that fires for every specifier a caged module imports, so the
//      template shares the engine's single react and @react-pdf/renderer instance and
//      never reaches a builtin that talks to the disk or the network;
//   2. throwing replacements for the network globals, installed for the duration of the
//      import and both render passes.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CheckError } from "../core/errors.mjs";

const STUBS_URL = new URL("./stubs.mjs", import.meta.url).href;

const HINT =
  "Template coder: take what the page needs from `ctx` — `ctx.asset()`, `ctx.font()`, `ctx.tokens`, `ctx.labels`. The engine resolves every path before the template runs.";

/**
 * Builtins a template may not import. `os`, `path`, `url` and `crypto` are deliberately
 * absent: they compute, they do not reach out. `http2`, `dns`, `cluster`, `inspector`,
 * `repl` and `sqlite` extend the contract's list along the same line.
 */
export const BLOCKED = new Set([
  "fs", "fs/promises", "net", "tls", "http", "https", "http2", "child_process", "dgram",
  "dns", "dns/promises", "worker_threads", "vm", "module", "cluster", "inspector", "repl",
  "sqlite",
]);

/** Builtins that stay real, listed so the policy is readable rather than implied. */
export const ALLOWED_BUILTINS = new Set([
  "os", "path", "url", "crypto", "buffer", "util", "assert", "events", "stream", "string_decoder",
  "querystring", "zlib", "timers", "console", "process", "punycode", "readline",
]);

const unprefixed = (specifier) => (specifier.startsWith("node:") ? specifier.slice(5) : specifier);

function isBare(specifier) {
  if (specifier === "" || specifier === "." || specifier === "..") return false;
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")) return false;
  if (specifier.startsWith("#")) return false;
  return !/^[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(specifier);
}

/**
 * @param {string} templateRoot  the extracted package root
 * @param {{ engineResolve?: (specifier: string) => string }} options
 *        `engineResolve` is the caller's `import.meta.resolve`; passing it in keeps the
 *        resolution anchored at the engine, which is the whole point of the hook.
 * @returns {{ resolve: Function }} the object for `module.registerHooks`
 */
export function makeHooks(templateRoot, { engineResolve = (specifier) => import.meta.resolve(specifier) } = {}) {
  const rootUrl = pathToFileURL(path.resolve(templateRoot) + path.sep).href;

  // The cage is the module graph, not a path prefix. "Does the importer live under the
  // package?" cannot be asked of an importer that has no path — one
  // `import("data:text/javascript,…")` produces a module whose parent URL is the data URL
  // itself, and a prefix test lets everything it imports through unhooked. Anything
  // reached *through* the cage is therefore in the cage, whatever its URL looks like.
  const caged = new Set();

  const inCage = (parent) =>
    typeof parent === "string" && (parent.startsWith(rootUrl) || caged.has(parent));

  const enclose = (result) => {
    if (typeof result?.url === "string") caged.add(result.url);
    return result;
  };

  return {
    resolve(specifier, context, nextResolve) {
      if (!inCage(context?.parentURL)) return nextResolve(specifier, context);

      if (BLOCKED.has(unprefixed(specifier))) {
        return { url: STUBS_URL, format: "module", shortCircuit: true };
      }

      if (isBare(specifier)) {
        let url;
        try {
          url = engineResolve(specifier);
        } catch {
          // Not an engine dependency. Let Node say so in its own words rather than
          // invent a resolution the template did not ask for.
          return enclose(nextResolve(specifier, context));
        }
        // Engine code stays outside the cage: @react-pdf/renderer reads font files, and
        // the template gets the engine's instance of it precisely so it does not have to.
        return { url, shortCircuit: true };
      }

      return enclose(nextResolve(specifier, context));
    },
  };
}

const NETWORK_GLOBALS = ["XMLHttpRequest", "WebSocket", "EventSource"];
const NAVIGATOR_METHODS = ["sendBeacon"];

let saved = null;

function refuser(name) {
  const fn = function () {
    throw new CheckError(`template attempted I/O: ${name}`, { code: "LM-E104", hint: HINT });
  };
  Object.defineProperty(fn, "name", { value: name, configurable: true });
  return fn;
}

const INLINE = /^(?:data|blob):/i;

const urlOf = (input) => {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return typeof input?.url === "string" ? input.url : String(input ?? "");
};

// The rule is "no network", not "no fetch": yoga-layout loads its WebAssembly from a
// base64 `data:` URL through the global fetch, and that is the renderer's own business.
// Everything that could leave the machine — including `file:`, which is the disk by
// another name — is refused.
function fetchGuard(original) {
  const fn = function fetch(input, init) {
    const target = urlOf(input);
    if (INLINE.test(target) && typeof original === "function") return original.call(globalThis, input, init);
    throw new CheckError(`template attempted I/O: fetch ${target.slice(0, 120)}`, { code: "LM-E104", hint: HINT });
  };
  return fn;
}

function replace(owner, key, value, store) {
  store.push({ owner, key, descriptor: Object.getOwnPropertyDescriptor(owner, key) });
  Object.defineProperty(owner, key, { value, writable: true, enumerable: false, configurable: true });
}

/** Idempotent: a second call while the stubs are installed is a no-op. */
export function installGlobalStubs() {
  if (saved) return;
  const store = [];
  replace(globalThis, "fetch", fetchGuard(globalThis.fetch), store);
  // Installed even where the global does not exist, so a template that feature-detects
  // `XMLHttpRequest` takes the branch that reports itself.
  for (const key of NETWORK_GLOBALS) replace(globalThis, key, refuser(key), store);
  const nav = globalThis.navigator;
  if (nav && typeof nav === "object") {
    for (const key of NAVIGATOR_METHODS) {
      if (typeof nav[key] !== "function") continue;
      replace(nav, key, refuser(`navigator.${key}`), store);
    }
  }
  saved = store;
}

export function restoreGlobals() {
  if (!saved) return;
  for (const { owner, key, descriptor } of saved.reverse()) {
    if (descriptor) Object.defineProperty(owner, key, descriptor);
    else delete owner[key];
  }
  saved = null;
}
