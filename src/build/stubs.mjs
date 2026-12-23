// Every blocked builtin (see hooks.mjs) resolves to this module while a template's
// modules are linked, so a template that reaches for the filesystem or a socket gets
// LM-E104 at the call site instead of a silent read of whatever happens to be there.
//
// The named surface below is the union of the exports of the blocked builtins: a named
// import that is missing here would be a link-time SyntaxError, which says nothing
// useful, instead of the diagnostic we want.
import { CheckError } from "../core/errors.mjs";

const HINT =
  "Template coder: take what the page needs from `ctx` — `ctx.asset()`, `ctx.font()`, `ctx.tokens`, `ctx.labels`. The engine resolves every path before the template runs.";

function refuse(name) {
  throw new CheckError(`template attempted I/O: ${name}`, { code: "LM-E104", hint: HINT });
}

function thrower(name) {
  const fn = function () {
    refuse(name);
  };
  Object.defineProperty(fn, "name", { value: name, configurable: true });
  return fn;
}

// `then` must stay undefined: a throwing `then` makes the module namespace look like a
// rejected thenable and `await import(...)` fails before the template ever runs.
const handler = {
  get(_target, prop) {
    if (typeof prop === "symbol") return prop === Symbol.toStringTag ? "Module" : undefined;
    if (prop === "then") return undefined;
    if (prop === "default") return fallback;
    return thrower(prop);
  },
  has: () => true,
  getPrototypeOf: () => null,
};

const fallback = new Proxy(Object.create(null), handler);

/** `import fs from "node:fs"; fs.anything()` lands here too. */
export default fallback;

export const promises = new Proxy(Object.create(null), handler);
export const constants = new Proxy(Object.create(null), handler);

// One list, destructured through the same trap — the names are the contract, the bodies
// are all the same refusal.
export const {
  ADDRCONFIG, ADDRGETNETWORKPARAMS, ALL, Agent, BADFAMILY, BADFLAGS, BADHINTS, BADNAME, BADQUERY,
  BADRESP, BADSTR, BlockList, BroadcastChannel, CANCELLED, CLIENT_RENEG_LIMIT,
  CLIENT_RENEG_WINDOW, CONNREFUSED, ChildProcess, ClientRequest, CloseEvent, DEFAULT_CIPHERS,
  DEFAULT_ECDH_CURVE, DEFAULT_MAX_VERSION, DEFAULT_MIN_VERSION, DESTRUCTION, DOMStorage,
  DatabaseSync, Dir, Dirent, EOF, FILE, FORMERR, FileReadStream, FileWriteStream,
  Http2ServerRequest, Http2ServerResponse, IncomingMessage, LOADIPHLPAPI, METHODS,
  MessageChannel, MessageEvent, MessagePort, Module, NODATA, NOMEM, NONAME, NOTFOUND, NOTIMP,
  NOTINITIALIZED, Network, NetworkResources, OutgoingMessage, REFUSED, REPLServer,
  REPL_MODE_SLOPPY, REPL_MODE_STRICT, ReadStream, Recoverable, Resolver, SCHED_NONE, SCHED_RR,
  SERVFAIL, SHARE_ENV, STATUS_CODES, Script, SecureContext, Server, ServerResponse, Session,
  Socket, SocketAddress, SourceMap, StatementSync, Stats, Stream, TIMEOUT, TLSSocket, Utf8Stream,
  V4MAPPED, WebSocket, Worker, WriteStream, _cache, _connectionListener, _createServerHandle,
  _createSocketHandle, _debug, _events, _eventsCount, _extensions, _findPath, _forkChild,
  _initPaths, _load, _maxListeners, _nodeModulePaths, _normalizeArgs, _pathCache,
  _preloadModules, _resolveFilename, _resolveLookupPaths, _toUnixTimestamp, access, accessSync,
  appendFile, appendFileSync, backup, builtinModules, checkServerIdentity, chmod, chmodSync,
  chown, chownSync, close, closeSync, compileFunction, connect, convertALPNProtocols,
  copyFile, copyFileSync, cp, cpSync, createConnection, createContext, createInterface,
  createReadStream, createRequire, createScript, createSecureContext, createSecureServer,
  createServer, createSocket, createWriteStream, disconnect, enableCompileCache, exec, execFile,
  execFileSync, execSync, exists, existsSync, fchmod, fchmodSync, fchown, fchownSync, fdatasync,
  fdatasyncSync, findPackageJSON, findSourceMap, flushCompileCache, fork, fstat, fstatSync,
  fsync, fsyncSync, ftruncate, ftruncateSync, futimes, futimesSync, getCACertificates,
  getCiphers, getCompileCacheDir, getDefaultAutoSelectFamily,
  getDefaultAutoSelectFamilyAttemptTimeout, getDefaultResultOrder, getDefaultSettings,
  getEnvironmentData, getPackedSettings, getServers, getSourceMapsSupport, getUnpackedSettings,
  glob, globSync, globalAgent, globalPaths, isBuiltin, isContext, isIP, isIPv4, isIPv6,
  isInternalThread, isMainThread, isMarkedAsUntransferable, isMaster, isPrimary, isValidSyntax,
  isWorker, lchmod, lchmodSync, lchown, lchownSync, link, linkSync, locks, lookup, lookupService,
  lstat, lstatSync, lutimes, lutimesSync, markAsUncloneable, markAsUntransferable, maxHeaderSize,
  measureMemory, mkdir, mkdirSync, mkdtemp, mkdtempDisposable, mkdtempDisposableSync, mkdtempSync,
  moveMessagePortToContext, open, openAsBlob, openSync, opendir, opendirSync, parentPort,
  performServerHandshake, postMessageToThread, read, readFile, readFileSync, readSync, readdir,
  readdirSync, readlink, readlinkSync, readv, readvSync, realpath, realpathSync,
  receiveMessageOnPort, registerHooks, rename, renameSync, request, resolve4, resolve6,
  resolveAny, resolveCaa, resolveCname, resolveMx, resolveNaptr, resolveNs, resolvePtr,
  resolveSoa, resolveSrv, resolveTlsa, resolveTxt, resourceLimits, reverse, rm, rmSync, rmdir,
  rmdirSync, rootCertificates, runInContext, runInNewContext, runInThisContext, runMain,
  schedulingPolicy, sensitiveHeaders, setDefaultAutoSelectFamily,
  setDefaultAutoSelectFamilyAttemptTimeout, setDefaultCACertificates, setDefaultResultOrder,
  setEnvironmentData, setGlobalProxyFromEnv, setMaxIdleHTTPParsers, setServers,
  setSourceMapsSupport, setupMaster, setupPrimary, spawn, spawnSync, stat, statSync, statfs,
  statfsSync, stripTypeScriptTypes, symlink, symlinkSync, syncBuiltinESMExports, threadId,
  threadName, truncate, truncateSync, unlink, unlinkSync, unwatchFile, utimes, utimesSync,
  validateHeaderName, validateHeaderValue, waitForDebugger, watch, watchFile, workerData,
  workers, writeFile, writeFileSync, writeSync, writer, writev, writevSync,
} = fallback;

// Reserved-looking names the destructuring above cannot carry without shadowing something
// this module uses; spelled out instead.
export const get = thrower("get");
export const set = thrower("set");
export const start = thrower("start");
export const write = thrower("write");
export const url = thrower("url");
export const settings = thrower("settings");
export const register = thrower("register");
export const resolve = thrower("resolve");
export const console = thrower("console");
