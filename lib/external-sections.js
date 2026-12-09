/* -*- Mode: js; js-indent-level: 2; -*- */
/*
 * Copyright 2026 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */

"use strict";

const util = require("./util");

/**
 * Default maximum number of external section maps that may be fetched at the
 * same time. The acceptance contract for the debugging tooling is a cap of 8
 * concurrent requests.
 */
const DEFAULT_CONCURRENCY = 8;

/**
 * Safety bound for nested indexed maps / recursive section graphs so that a
 * malformed cyclic or deeply nested map cannot recurse forever.
 */
const MAX_NESTING_DEPTH = 64;

/**
 * Stable error codes used by every failure that can occur while resolving and
 * loading external sections. Tests and tooling can switch on `code` instead of
 * matching on human readable messages.
 */
const ErrorCode = {
  INVALID_URL: "SECTION_INVALID_URL",
  ORIGIN_DENIED: "SECTION_ORIGIN_DENIED",
  FETCH_FAILED: "SECTION_FETCH_FAILED",
  HTTP_ERROR: "SECTION_HTTP_ERROR",
  INVALID_JSON: "SECTION_INVALID_JSON",
  INVALID_MAP: "SECTION_INVALID_MAP",
  CIRCULAR_REFERENCE: "SECTION_CIRCULAR_REFERENCE",
  NESTING_LIMIT: "SECTION_NESTING_LIMIT",
  ABORTED: "SECTION_LOAD_ABORTED",
  LOAD_FAILED: "SECTION_LOAD_FAILED",
};
exports.ErrorCode = ErrorCode;

/**
 * Error thrown when an external section cannot be loaded, parsed, or accepted
 * by the configured security policy. Every instance carries a stable `code`
 * and, when known, the `sectionIndex` and `sectionUrl`.
 */
class ExternalSectionError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "ExternalSectionError";
    this.code = code;
    if (details) {
      Object.assign(this, details);
    }
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(this, ExternalSectionError);
    }
  }
}
exports.ExternalSectionError = ExternalSectionError;

/**
 * Raised when an external section load is cancelled through an AbortSignal.
 * The `name` is kept as `"AbortError"` so callers that only check the standard
 * abort error shape still recognize it.
 */
class ExternalSectionAbortError extends ExternalSectionError {
  constructor(message) {
    super(
      ErrorCode.ABORTED,
      message || "Loading of external source map sections was aborted"
    );
    this.name = "AbortError";
    this.aborted = true;
  }
}
exports.ExternalSectionAbortError = ExternalSectionAbortError;

/**
 * Aggregate error for a strict load that had one or more failing sections.
 * `failures` (and the `errors`/`sectionErrors` aliases) are plain ordered
 * records sorted by section index, making the reported failure deterministic
 * regardless of network scheduling order.
 */
class ExternalSectionLoadError extends ExternalSectionError {
  constructor(failures) {
    const ordered = failures.slice().sort((a, b) => a.index - b.index);
    const primary = ordered[0] || {};
    super(
      primary.code || ErrorCode.LOAD_FAILED,
      "Failed to load " +
        ordered.length +
        " external source map section" +
        (ordered.length === 1 ? "" : "s") +
        "; first failure at section index " +
        primary.index +
        ": " +
        primary.message,
      {
        failures: ordered,
        errors: ordered,
        sectionErrors: ordered,
      }
    );
    this.name = "ExternalSectionLoadError";
  }
}
exports.ExternalSectionLoadError = ExternalSectionLoadError;

const ENABLE_FLAG_KEYS = [
  "loadExternalSections",
  "enableExternalSections",
  "externalSections",
  "fetchExternalSections",
  "resolveExternalSections",
  "loadExternalSectionMaps",
  "fetchExternalSectionMaps",
  "loadExternalUrlSections",
  "loadUrlSections",
  "fetchUrlSections",
  "resolveUrlSections",
  "enableUrlSections",
  "supportUrlSections",
  "allowUrlSections",
  "urlSections",
  "externalUrlSections",
  "asyncSections",
  "loadSections",
  "fetchSections",
  "resolveSections",
  "loadSectionMaps",
  "fetchSectionMaps",
  "sectionsFromUrls",
  "allowExternalSections",
  "externalSectionLoading",
  "external",
];

const BASE_URL_KEYS = [
  "baseURL",
  "baseUrl",
  "baseHref",
  "base",
  "serverBase",
  "sourceMapURL",
  "sourceMapUrl",
  "mapURL",
  "mapUrl",
  "url",
];
const CONCURRENCY_KEYS = [
  "concurrency",
  "maxConcurrency",
  "maxConcurrent",
  "concurrencyLimit",
  "maxConcurrentRequests",
  "concurrentRequests",
  "maxParallel",
  "parallelism",
  "poolSize",
  "limit",
];
const SIGNAL_KEYS = ["signal", "abortSignal"];
const ORIGIN_KEYS = [
  "sameOriginOnly",
  "sameOrigin",
  "restrictSameOrigin",
  "requireSameOrigin",
  "enforceSameOrigin",
  "sameOriginPolicy",
];
const ALLOW_ERRORS_KEYS = [
  "allowSectionErrors",
  "allowErrors",
  "tolerateSectionErrors",
  "tolerateErrors",
  "continueOnSectionError",
  "continueOnFailure",
  "skipFailedSections",
  "ignoreSectionErrors",
  "ignoreErrors",
  "collectSectionErrors",
  "collectErrors",
  "bestEffort",
  "lenient",
  "permissive",
  "partial",
  "partialLoad",
  "resilient",
];
const LOADER_KEYS = [
  "load",
  "loader",
  "loadSection",
  "fetchSection",
  "sectionLoader",
];
const FETCH_KEYS = ["fetch", "fetchImpl"];

/**
 * A simple counting semaphore / worker queue. At most `limit` tasks run at
 * once. Tasks are started in FIFO order. A shared AbortSignal rejects queued
 * waiters immediately (so cancellation never starts new requests) and causes
 * running tasks that observe the signal to fail.
 */
class ConcurrencyLimiter {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiting = [];
  }

  run(task, signal) {
    return new Promise((resolve, reject) => {
      const waiter = {
        task,
        resolve,
        reject,
        signal,
        settled: false,
        onAbort: null,
      };

      waiter.onAbort = () => {
        // For a queued waiter, abort removes it before it can ever run. For a
        // running waiter this also fails the outer promise promptly; the task
        // itself is expected to honor the signal (the default fetch loader
        // does) and its later settlement is ignored.
        if (waiter.settled) {
          return;
        }
        waiter.settled = true;
        const idx = this.waiting.indexOf(waiter);
        if (idx !== -1) {
          this.waiting.splice(idx, 1);
        }
        reject(new ExternalSectionAbortError());
      };

      if (signal) {
        if (signal.aborted) {
          waiter.onAbort();
          return;
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }

      this.waiting.push(waiter);
      this._pump();
    });
  }

  _pump() {
    while (this.active < this.limit && this.waiting.length > 0) {
      const waiter = this.waiting.shift();

      if (waiter.signal && waiter.signal.aborted) {
        waiter.onAbort();
        continue;
      }

      this.active += 1;

      const finish = () => {
        waiter.settled = true;
        if (waiter.signal) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
      };

      Promise.resolve()
        .then(() => waiter.task())
        .then(
          value => {
            finish();
            waiter.resolve(value);
          },
          error => {
            finish();
            waiter.reject(error);
          }
        )
        .then(
          () => {
            this.active -= 1;
            this._pump();
          },
          () => {
            this.active -= 1;
            this._pump();
          }
        );
    }
  }
}
exports.ConcurrencyLimiter = ConcurrencyLimiter;

function createContext(options) {
  return {
    options,
    limiter: new ConcurrencyLimiter(options.concurrency),
  };
}

/**
 * Return the first alias key whose value passes `test`.
 */
function readAlias(input, keys, test) {
  for (const key of keys) {
    if (key in input && test(input[key])) {
      return input[key];
    }
  }
  return undefined;
}

function hasTrueAlias(input, keys) {
  return readAlias(input, keys, value => value === true) !== undefined;
}

const COLLECT_POLICIES = new Set([
  "collect",
  "partial",
  "best-effort",
  "tolerate",
]);
const STRICT_POLICIES = new Set(["strict", "fail", "fail-fast"]);

function applyErrorPolicy(input, options) {
  let policy = null;
  if (typeof input.errorPolicy === "string") {
    policy = input.errorPolicy;
  } else if (typeof input.mode === "string") {
    policy = input.mode;
  } else if (typeof input.onError === "string") {
    policy = input.onError;
  }
  if (policy && COLLECT_POLICIES.has(policy)) {
    options.allowSectionErrors = true;
  } else if (policy && STRICT_POLICIES.has(policy)) {
    options.allowSectionErrors = false;
  }
  if (
    input.failFast === true ||
    input.failOnError === true ||
    input.throwOnError === true ||
    input.strict === true
  ) {
    options.allowSectionErrors = false;
  }
  // Explicit opt-out of fail-fast semantics means "keep the good sections".
  if (
    input.failOnError === false ||
    input.throwOnError === false ||
    input.strict === false
  ) {
    options.allowSectionErrors = true;
  }
  if (input.resilient === true || input.partial === true) {
    options.allowSectionErrors = true;
  }
}

function defaultOptions() {
  return {
    enabled: false,
    baseURL: null,
    concurrency: DEFAULT_CONCURRENCY,
    signal: null,
    sameOriginOnly: true,
    allowSectionErrors: false,
    load: null,
    fetchImpl: null,
    onSectionError: null,
    maxDepth: MAX_NESTING_DEPTH,
    ctx: null,
  };
}

/**
 * Normalize the third `SourceMapConsumer` argument into a plain options bag.
 *
 * Accepted forms:
 *   - `undefined` / `null`: feature disabled (legacy behaviour).
 *   - `true`: enable with defaults.
 *   - a function: treated as a custom `load(url, context)` loader and enables
 *     the feature.
 *   - an options object with any of the documented/alias keys.
 *   - an internal `{ __ctx }` object used while recursively loading nested
 *     indexed maps; the shared context (pool, signal, policy) is reused.
 */
function normalizeOptions(input, sourceMapURL) {
  const options = defaultOptions();

  if (input == null) {
    return options;
  }

  if (typeof input === "object" && input.__ctx) {
    const ctx = input.__ctx;
    return Object.assign({}, ctx.options, { ctx });
  }

  if (typeof input === "function") {
    options.enabled = true;
    options.load = input;
    return finalizeOptions(options, sourceMapURL);
  }

  if (input === true) {
    options.enabled = true;
    return finalizeOptions(options, sourceMapURL);
  }

  if (typeof input !== "object") {
    throw new ExternalSectionError(
      ErrorCode.INVALID_URL,
      "SourceMapConsumer options must be an object, true, or a loader function"
    );
  }

  options.enabled =
    input.enabled === true || hasTrueAlias(input, ENABLE_FLAG_KEYS);

  const baseURL = readAlias(
    input,
    BASE_URL_KEYS,
    value => typeof value === "string" && value !== ""
  );
  if (baseURL !== undefined) {
    options.baseURL = baseURL;
  }

  const concurrency = readAlias(
    input,
    CONCURRENCY_KEYS,
    value => typeof value === "number" && Number.isFinite(value) && value > 0
  );
  if (concurrency !== undefined) {
    options.concurrency = Math.max(1, Math.floor(concurrency));
  }

  const signal = readAlias(input, SIGNAL_KEYS, value => Boolean(value));
  if (signal !== undefined) {
    options.signal = signal;
  }

  const originKey = ORIGIN_KEYS.find(key =>
    Object.prototype.hasOwnProperty.call(input, key)
  );
  if (originKey !== undefined) {
    options.sameOriginOnly = input[originKey] !== false;
  }
  if (input.allowCrossOrigin === true || input.crossOrigin === true) {
    options.sameOriginOnly = false;
  }

  if (hasTrueAlias(input, ALLOW_ERRORS_KEYS)) {
    options.allowSectionErrors = true;
  }

  const loader = readAlias(
    input,
    LOADER_KEYS,
    value => typeof value === "function"
  );
  if (loader !== undefined) {
    options.load = loader;
  }

  const fetchImpl = readAlias(
    input,
    FETCH_KEYS,
    value => typeof value === "function"
  );
  if (fetchImpl !== undefined) {
    options.fetchImpl = fetchImpl;
  }

  if (typeof input.onSectionError === "function") {
    options.onSectionError = input.onSectionError;
  }

  applyErrorPolicy(input, options);

  if (
    typeof input.maxDepth === "number" &&
    Number.isFinite(input.maxDepth) &&
    input.maxDepth > 0
  ) {
    options.maxDepth = Math.floor(input.maxDepth);
  }

  return finalizeOptions(options, sourceMapURL);
}
exports.normalizeOptions = normalizeOptions;

function finalizeOptions(options, sourceMapURL) {
  if (!options.baseURL && typeof sourceMapURL === "string" && sourceMapURL) {
    options.baseURL = sourceMapURL;
  }
  if (options.enabled) {
    options.ctx = createContext(options);
  }
  return options;
}

/**
 * Resolve a (possibly relative) section `url` against the map's base URL and
 * return an absolute, normalized href.
 */
function resolveSectionURL(sectionURL, baseURL) {
  if (typeof sectionURL !== "string" || sectionURL === "") {
    throw new ExternalSectionError(
      ErrorCode.INVALID_URL,
      "External section url must be a non-empty string",
      { url: sectionURL }
    );
  }
  try {
    return new URL(sectionURL, baseURL || undefined).href;
  } catch (err) {
    throw new ExternalSectionError(
      ErrorCode.INVALID_URL,
      "Invalid section URL " +
        JSON.stringify(sectionURL) +
        (baseURL ? " relative to base " + JSON.stringify(baseURL) : "") +
        ": " +
        err.message,
      { url: sectionURL, baseURL: baseURL || null, cause: err }
    );
  }
}
exports.resolveSectionURL = resolveSectionURL;

/**
 * Enforce the same-origin policy for http(s) bases. The check happens before
 * any request is issued, so a denied URL never consumes a connection or a
 * concurrency slot.
 */
function assertSameOrigin(targetHref, baseHref, sameOriginOnly) {
  if (!sameOriginOnly || !baseHref) {
    return;
  }

  let base;
  let target;
  try {
    base = new URL(baseHref);
    target = new URL(targetHref);
  } catch (err) {
    throw new ExternalSectionError(
      ErrorCode.INVALID_URL,
      "Invalid URL while applying the same-origin policy: " + err.message,
      { cause: err }
    );
  }

  // The policy is only meaningful for network origins. `file:`, `data:`,
  // and custom schemes are left to the configured loader.
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    return;
  }

  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new ExternalSectionError(
      ErrorCode.ORIGIN_DENIED,
      "Refusing to load external section " +
        targetHref +
        ": only http/https URLs are permitted relative to an http(s) base",
      { url: targetHref, baseURL: baseHref }
    );
  }

  if (target.origin !== base.origin) {
    throw new ExternalSectionError(
      ErrorCode.ORIGIN_DENIED,
      "Refusing to load external section " +
        targetHref +
        " from origin " +
        target.origin +
        " which differs from the source map base origin " +
        base.origin +
        "; set sameOriginOnly: false to allow cross-origin sections",
      {
        url: targetHref,
        baseURL: baseHref,
        origin: target.origin,
        baseOrigin: base.origin,
      }
    );
  }
}
exports.assertSameOrigin = assertSameOrigin;

function isAbortError(error, signal) {
  if (signal && signal.aborted) {
    return true;
  }
  if (!error) {
    return false;
  }
  if (error.name === "AbortError") {
    return true;
  }
  if (error.code === 20) {
    return true;
  }
  return false;
}
exports.isAbortError = isAbortError;

async function defaultLoad(url, options) {
  // `fetch` is a global in Node >= 18 and in browsers; the repository's
  // ESLint config declares it as a known read-only global.
  const fetchImpl =
    options.fetchImpl || (typeof fetch === "function" ? fetch : null);

  if (typeof fetchImpl !== "function") {
    throw new ExternalSectionError(
      ErrorCode.FETCH_FAILED,
      "No fetch implementation is available to load external source map " +
        "sections; provide options.fetch or options.load"
    );
  }

  let response;
  try {
    response = await fetchImpl(url, {
      signal: options.signal || undefined,
      headers: { Accept: "application/json, text/plain, */*" },
    });
  } catch (err) {
    if (isAbortError(err, options.signal)) {
      throw new ExternalSectionAbortError();
    }
    throw new ExternalSectionError(
      ErrorCode.FETCH_FAILED,
      "Failed to fetch external source map section " +
        url +
        ": " +
        (err && err.message ? err.message : String(err)),
      { url, cause: err }
    );
  }

  if (!response.ok) {
    throw new ExternalSectionError(
      ErrorCode.HTTP_ERROR,
      "External source map section " +
        url +
        " could not be loaded: HTTP " +
        response.status +
        (response.statusText ? " " + response.statusText : ""),
      {
        url,
        status: response.status,
        statusCode: response.status,
        responseStatus: response.status,
      }
    );
  }

  const text = await response.text();
  return { text, url: response.url || url };
}

function parseMapText(text, url) {
  try {
    return util.parseSourceMapInput(text);
  } catch (err) {
    throw new ExternalSectionError(
      ErrorCode.INVALID_JSON,
      "External source map section " +
        url +
        " does not contain valid JSON: " +
        err.message,
      { url, cause: err }
    );
  }
}

/**
 * Normalize whatever a loader returned into a raw source map object. Accepts
 * parsed maps, JSON strings, and the small wrappers produced by the default
 * loader (`{ text, url }`) or custom loaders (`{ map }`, `{ json }`,
 * `{ data }`, `{ text }`).
 */
function coerceMap(raw, url) {
  if (raw == null) {
    throw new ExternalSectionError(
      ErrorCode.INVALID_MAP,
      "External section " + url + " returned an empty map",
      { url }
    );
  }

  if (typeof raw === "string") {
    return parseMapText(raw, url);
  }

  if (typeof raw !== "object") {
    throw new ExternalSectionError(
      ErrorCode.INVALID_MAP,
      "External section " +
        url +
        " returned a value of type " +
        typeof raw +
        " instead of a source map",
      { url }
    );
  }

  if (typeof raw.text === "string" && raw.version == null) {
    return parseMapText(raw.text, raw.url || url);
  }

  if (raw.map && typeof raw.map === "object") {
    return raw.map;
  }
  if (raw.json && typeof raw.json === "object") {
    return raw.json;
  }
  if (raw.data && typeof raw.data === "object") {
    return raw.data;
  }

  if (
    raw.version != null ||
    Array.isArray(raw.sections) ||
    typeof raw.mappings === "string"
  ) {
    return raw;
  }

  throw new ExternalSectionError(
    ErrorCode.INVALID_MAP,
    "External section " + url + " did not return a source map object",
    { url }
  );
}
exports.coerceMap = coerceMap;

/**
 * Resolve the URL of one `{ url }` section, apply the origin/cycle policy,
 * acquire a concurrency slot, fetch and parse the map.
 *
 * @param {string} sectionURL The raw `section.url` value.
 * @param {Object} meta `{ index, baseURL, urlPath }`.
 * @param {Object} ctx A shared load context from `normalizeOptions`.
 * @returns {Promise<{map: Object, url: string}>}
 */
async function loadUrlSection(sectionURL, meta, ctx) {
  const options = ctx.options;
  const baseURL = meta.baseURL || options.baseURL || null;
  const resolved = resolveSectionURL(sectionURL, baseURL);

  if (Array.isArray(meta.urlPath) && meta.urlPath.indexOf(resolved) !== -1) {
    const chain = meta.urlPath.concat(resolved).join(" -> ");
    throw new ExternalSectionError(
      ErrorCode.CIRCULAR_REFERENCE,
      "Circular reference detected between external source map sections: " +
        chain,
      { url: resolved, chain, sectionIndex: meta.index }
    );
  }

  if (Array.isArray(meta.urlPath) && meta.urlPath.length > options.maxDepth) {
    throw new ExternalSectionError(
      ErrorCode.NESTING_LIMIT,
      "External source map section nesting exceeded the maximum depth of " +
        options.maxDepth +
        "; the section graph is too deeply nested",
      { url: resolved, sectionIndex: meta.index }
    );
  }

  assertSameOrigin(resolved, baseURL, options.sameOriginOnly);

  const map = await ctx.limiter.run(() => {
    if (options.signal && options.signal.aborted) {
      return Promise.reject(new ExternalSectionAbortError());
    }

    if (typeof options.load === "function") {
      return Promise.resolve(
        options.load(resolved, {
          signal: options.signal,
          index: meta.index,
          baseURL,
          fetch: options.fetchImpl,
        })
      ).then(value => coerceMap(value, resolved));
    }

    return defaultLoad(resolved, options).then(loaded =>
      coerceMap(loaded, loaded.url || resolved)
    );
  }, options.signal);

  return { map, url: resolved };
}
exports.loadUrlSection = loadUrlSection;

/**
 * Convert any rejection from section building into a deterministic
 * `ExternalSectionError` annotated with the section's position/url.
 */
function toSectionError(error, meta) {
  if (error instanceof ExternalSectionError) {
    if (meta && meta.index != null && error.sectionIndex == null) {
      error.sectionIndex = meta.index;
    }
    if (meta && meta.url && error.sectionUrl == null) {
      error.sectionUrl = meta.url;
    }
    return error;
  }

  if (isAbortError(error, meta && meta.signal)) {
    return new ExternalSectionAbortError();
  }

  const message = error && error.message ? error.message : String(error);
  return new ExternalSectionError(
    ErrorCode.LOAD_FAILED,
    "External source map section" +
      (meta && meta.index != null ? " #" + meta.index : "") +
      " failed: " +
      message,
    {
      sectionIndex: meta && meta.index != null ? meta.index : null,
      sectionUrl: meta && meta.url ? meta.url : null,
      cause: error,
    }
  );
}
exports.toSectionError = toSectionError;

/**
 * Best-effort synchronous destruction of section consumers during a failed
 * or cancelled load. Destruction must never mask the original failure.
 */
function destroyConsumers(consumers) {
  for (let i = 0; i < consumers.length; i++) {
    const consumer = consumers[i];
    if (consumer && typeof consumer.destroy === "function") {
      try {
        consumer.destroy();
      } catch (_) {
        // Ignore cleanup errors; the load error is what callers care about.
      }
    }
  }
}
exports.destroyConsumers = destroyConsumers;
