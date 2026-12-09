/* -*- Mode: js; js-indent-level: 2; -*- */
/*
 * Copyright 2026 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */

/**
 * Deterministic (order-independent) canonicalization for SourceMapGenerator.
 *
 * The default generator preserves the order in which mappings, sources and
 * names were added when assigning the indices used by the VLQ encoding. That
 * is fine for incremental builds, but when several mapping streams are merged
 * in parallel the same mathematical set of mappings can arrive in different
 * orders, producing byte-different (though semantically equivalent) maps and
 * breaking reproducible builds.
 *
 * This module implements the opt-in "deterministic generation mode":
 *
 *   1. Mappings are sorted by their complete mathematical tuple
 *      (generated line/column, source, original line/column, name) using a
 *      total comparator, so the resulting segment order is a function of the
 *      mapping set only.
 *   2. Exact duplicate mappings (same tuple, however many times they were
 *      added) are collapsed.
 *   3. The `sources` and `names` string tables are sorted lexicographically and
 *      their ArraySet indices are rewritten to match, so the VLQ index space is
 *      independent of insertion/name order.
 *   4. The canonical mappings are serialized with a single-pass, allocation
 *      lean VLQ writer that mirrors SourceMapGenerator.prototype._serializeMappings
 *      exactly.
 *
 * The canonical order is the same order the default serializer already sorts
 * by (util.compareByGeneratedPositionsInflated); only the string-table index
 * assignment and duplicate handling are made canonical, so the decoded
 * semantics are unchanged.
 *
 * The synchronous entry points are deliberately in-place and allocation-light
 * (the mapping array is sorted in place; the only large temporary is the sort
 * implementation's O(n/2) pointer buffer). The async entry points add
 * cooperative cancellation checkpoints and honour a standard AbortSignal.
 */

// Base 64 VLQ alphabet (same table as lib/base64.js).
const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const COMMA = 44; // ','
const SEMICOLON = 59; // ';'

// Cancellation is reported with the same shape the rest of the ecosystem uses
// (a standard AbortError): callers checking `error.name === "AbortError"` or
// `error instanceof DOMException`-style checks keep working.
const DETERMINISTIC_NORMALIZATION_ABORTED =
  "DETERMINISTIC_NORMALIZATION_ABORTED";

class DeterministicNormalizationAbortError extends Error {
  constructor(aMessage) {
    super(aMessage || "Deterministic source map normalization was aborted");
    this.name = "AbortError";
    this.code = DETERMINISTIC_NORMALIZATION_ABORTED;
    this.aborted = true;
  }
}
exports.DeterministicNormalizationAbortError =
  DeterministicNormalizationAbortError;
exports.DeterministicNormalizationErrorCode = {
  ABORTED: DETERMINISTIC_NORMALIZATION_ABORTED,
};

/**
 * Throw an AbortError-shaped error if the given cancellation signal is already
 * aborted. Accepts either a standard AbortSignal or a duck-typed object with an
 * `aborted` boolean.
 */
function throwIfAborted(aSignal) {
  if (aSignal && aSignal.aborted === true) {
    throw new DeterministicNormalizationAbortError();
  }
}
exports.throwIfAborted = throwIfAborted;

function yieldToEventLoop() {
  if (typeof setImmediate === "function") {
    return new Promise(function (resolve) {
      setImmediate(resolve);
    });
  }
  return new Promise(function (resolve) {
    setTimeout(resolve, 0);
  });
}

/**
 * Lexicographic comparison of nullable strings. `null`/`undefined` sort after
 * every real string, matching util.strcmp's ordering for the mapping fields.
 */
function compareNullableStrings(aStr1, aStr2) {
  if (aStr1 === aStr2) {
    return 0;
  }
  if (aStr1 === null || aStr1 === undefined) {
    return 1;
  }
  if (aStr2 === null || aStr2 === undefined) {
    return -1;
  }
  if (aStr1 < aStr2) {
    return -1;
  }
  if (aStr1 > aStr2) {
    return 1;
  }
  return 0;
}
exports.compareNullableStrings = compareNullableStrings;

/**
 * Total comparator between two mapping records (the internal shape stored by
 * SourceMapGenerator.addMapping). The field order and null ordering mirror
 * util.compareByGeneratedPositionsInflated so that canonical output uses the
 * same segment ordering the default path converges on.
 *
 * Unlike the shared util comparator this never returns NaN for missing
 * original coordinates and always returns a canonical sign.
 */
function compareCanonicalMappings(aMappingA, aMappingB) {
  let cmp = aMappingA.generatedLine - aMappingB.generatedLine;
  if (cmp !== 0) {
    return cmp < 0 ? -1 : 1;
  }

  cmp = aMappingA.generatedColumn - aMappingB.generatedColumn;
  if (cmp !== 0) {
    return cmp < 0 ? -1 : 1;
  }

  cmp = compareNullableStrings(aMappingA.source, aMappingB.source);
  if (cmp !== 0) {
    return cmp;
  }

  cmp = aMappingA.originalLine - aMappingB.originalLine;
  if (cmp !== 0) {
    return cmp < 0 ? -1 : 1;
  }

  cmp = aMappingA.originalColumn - aMappingB.originalColumn;
  if (cmp !== 0) {
    return cmp < 0 ? -1 : 1;
  }

  return compareNullableStrings(aMappingA.name, aMappingB.name);
}
exports.compareCanonicalMappings = compareCanonicalMappings;
// Descriptive alias used by callers that think in terms of normalization.
exports.compareNormalizedMappings = compareCanonicalMappings;

function nullableEqual(aValue1, aValue2) {
  return aValue1 === aValue2 || (aValue1 == null && aValue2 == null);
}

/**
 * Whether two mapping records describe the same mathematical mapping.
 */
function sameMappingTuple(aMappingA, aMappingB) {
  return (
    aMappingA.generatedLine === aMappingB.generatedLine &&
    aMappingA.generatedColumn === aMappingB.generatedColumn &&
    nullableEqual(aMappingA.source, aMappingB.source) &&
    nullableEqual(aMappingA.originalLine, aMappingB.originalLine) &&
    nullableEqual(aMappingA.originalColumn, aMappingB.originalColumn) &&
    nullableEqual(aMappingA.name, aMappingB.name)
  );
}
exports.sameMappingTuple = sameMappingTuple;

/**
 * Remove exact-duplicate records from an array that has already been sorted
 * with compareCanonicalMappings (equal tuples are therefore contiguous).
 * Compaction happens in place and returns the number of removed records.
 */
function dedupeSortedMappingsInPlace(aMappings) {
  let write = 0;
  const length = aMappings.length;
  for (let read = 0; read < length; read++) {
    const mapping = aMappings[read];
    if (write > 0 && sameMappingTuple(mapping, aMappings[write - 1])) {
      continue;
    }
    aMappings[write] = mapping;
    write++;
  }
  if (write < length) {
    aMappings.length = write;
  }
  return length - write;
}
exports.dedupeSortedMappingsInPlace = dedupeSortedMappingsInPlace;

/**
 * Sort an ArraySet's string table lexicographically and rewrite its index map
 * so `indexOf` returns the canonical (sorted) index. The ArraySet's public
 * shape (`_array`/`_set`) is preserved.
 */
function canonicalizeStringSet(aSet) {
  const sorted = aSet._array.slice();
  sorted.sort(compareNullableStrings);
  aSet._array = sorted;
  aSet._set.clear();
  for (let i = 0; i < sorted.length; i++) {
    aSet._set.set(sorted[i], i);
  }
  return sorted;
}
exports.canonicalizeStringSet = canonicalizeStringSet;

/**
 * Canonicalize a SourceMapGenerator's accumulated state in place:
 *
 *   - sort the mapping list by the canonical tuple comparator,
 *   - collapse exact duplicate mappings,
 *   - sort and reindex the sources and names tables,
 *   - mark the MappingList as sorted.
 *
 * This is the operation measured by the large-scale normalization budget:
 * it is O(n log n) comparisons with in-place sorting and only O(s + k)
 * auxiliary table work for the (typically small) source/name sets.
 *
 * Returns the generator itself for chaining. Pass `{ signal }` to throw an
 * AbortError-shaped error if cancellation was requested before or after the
 * (uninterruptible) sort phase.
 */
function canonicalizeGenerator(aGenerator, aOptions) {
  const options = aOptions || {};
  throwIfAborted(options.signal);

  const mappingList = aGenerator._mappings;
  const mappings = mappingList._array;

  mappings.sort(compareCanonicalMappings);
  throwIfAborted(options.signal);

  const removedDuplicates = dedupeSortedMappingsInPlace(mappings);
  canonicalizeStringSet(aGenerator._sources);
  canonicalizeStringSet(aGenerator._names);
  mappingList._sorted = true;

  if (typeof options.onProgress === "function") {
    options.onProgress({
      phase: "canonicalize",
      mappings: mappings.length,
      removedDuplicates,
      sources: aGenerator._sources.size(),
      names: aGenerator._names.size(),
    });
  }

  return aGenerator;
}
exports.canonicalizeGenerator = canonicalizeGenerator;
exports.normalizeGenerator = canonicalizeGenerator;
// Short-name aliases for callers that `require("./deterministic")` and think
// of the operation as `canonicalize`/`normalize`.
exports.canonicalize = canonicalizeGenerator;

/**
 * Polymorphic normalization entry point: accepts either a SourceMapGenerator
 * (canonicalizes its state in place and returns it) or a plain array of
 * mapping records (sorts and deduplicates it in place and returns the array).
 */
function normalizeMappings(aTarget, aOptions) {
  if (
    aTarget &&
    typeof aTarget === "object" &&
    aTarget._mappings &&
    aTarget._sources &&
    aTarget._names
  ) {
    return canonicalizeGenerator(aTarget, aOptions);
  }
  if (Array.isArray(aTarget)) {
    aTarget.sort(compareCanonicalMappings);
    dedupeSortedMappingsInPlace(aTarget);
    throwIfAborted(aOptions && aOptions.signal);
    return aTarget;
  }
  throw new TypeError(
    "normalizeMappings expects a SourceMapGenerator or an array of mappings"
  );
}
exports.normalizeMappings = normalizeMappings;
exports.normalize = normalizeMappings;

/**
 * Async, cooperatively cancellable counterpart of canonicalizeGenerator.
 *
 * The sort itself is a single synchronous operation (JS has no safe way to
 * interrupt Array.sort), but cancellation is checked before and after it and
 * between chunked progress checkpoints; an aborted signal rejects the returned
 * promise with a DeterministicNormalizationAbortError (name "AbortError").
 */
async function normalizeDeterministicAsync(aGenerator, aOptions) {
  const options = aOptions || {};
  const signal = options.signal;
  throwIfAborted(signal);

  canonicalizeGenerator(aGenerator, options);

  const chunkSize = options.chunkSize || 200000;
  const total = aGenerator._mappings._array.length;
  for (let processed = 0; processed < total; processed += chunkSize) {
    throwIfAborted(signal);
    if (options.yieldBetweenChunks !== false) {
      await yieldToEventLoop();
    }
    throwIfAborted(signal);
    if (typeof options.onProgress === "function") {
      options.onProgress({
        phase: "normalize-async",
        processed: Math.min(processed + chunkSize, total),
        total,
      });
    }
  }

  throwIfAborted(signal);
  return aGenerator;
}
exports.normalizeDeterministicAsync = normalizeDeterministicAsync;
exports.normalizeAsync = normalizeDeterministicAsync;

// Reused decoder: every emitted byte is ASCII (Base64 VLQ alphabet plus
// ',' and ';'), so UTF-8 decoding is identity for our stream. TextDecoder is
// a global in Node >= 11 and all supported browsers; the chunked
// fromCharCode path remains as a fallback for minimal runtimes.
let sharedTextDecoder = null;
function decodeAsciiBytes(aBuffer, aLength) {
  const view = aBuffer.subarray(0, aLength);
  if (typeof TextDecoder !== "undefined") {
    if (sharedTextDecoder === null) {
      sharedTextDecoder = new TextDecoder("utf-8");
    }
    return sharedTextDecoder.decode(view);
  }
  let result = "";
  const BLOCK = 1 << 14;
  for (let start = 0; start < aLength; start += BLOCK) {
    const end = Math.min(start + BLOCK, aLength);
    result += String.fromCharCode.apply(
      null,
      aBuffer.subarray(start, end)
    );
  }
  return result;
}

/**
 * A growable ASCII byte writer used by the canonical VLQ serializer. Keeping
 * the encoded stream in a Uint8Array (backed by off-heap ArrayBuffer memory)
 * avoids tens of millions of short-lived VLQ strings; the finished bytes are
 * decoded to a one-byte JS string in one pass.
 */
class ByteWriter {
  constructor(aInitialCapacity) {
    this._capacity = aInitialCapacity || 1 << 20;
    this._buffer = new Uint8Array(this._capacity);
    this.length = 0;
  }

  _ensure(aExtra) {
    if (this.length + aExtra <= this._capacity) {
      return;
    }
    let nextCapacity = this._capacity;
    while (nextCapacity < this.length + aExtra) {
      nextCapacity <<= 1;
    }
    const nextBuffer = new Uint8Array(nextCapacity);
    nextBuffer.set(this._buffer.subarray(0, this.length));
    this._buffer = nextBuffer;
    this._capacity = nextCapacity;
  }

  writeByte(aByte) {
    this._ensure(1);
    this._buffer[this.length++] = aByte;
  }

  writeVlq(aValue) {
    // Mirrors base64-vlq.toVLQSigned + the digit loop exactly. Bitwise ops
    // intentionally use 32-bit semantics as the reference encoder does.
    // A 32-bit VLQ value needs at most 7 digits; reserve them all up front so
    // the hot digit loop writes directly without a bounds/ensure call per digit.
    this._ensure(7);
    const buffer = this._buffer;
    let length = this.length;
    let vlq = aValue < 0 ? (-aValue << 1) + 1 : aValue << 1;
    do {
      let digit = vlq & 31;
      vlq >>>= 5;
      if (vlq > 0) {
        digit |= 32; // VLQ_CONTINUATION_BIT
      }
      buffer[length++] = B64_ALPHABET.charCodeAt(digit);
    } while (vlq > 0);
    this.length = length;
  }

  toAsciiString() {
    return decodeAsciiBytes(this._buffer, this.length);
  }
}
exports.ByteWriter = ByteWriter;

/**
 * Encode a canonicalized generator's mappings to the VLQ mappings string.
 *
 * The generator must already have been canonicalized (call
 * canonicalizeGenerator first, as SourceMapGenerator's deterministic toJSON
 * path does). The delta state machine is line-for-line the same as
 * SourceMapGenerator.prototype._serializeMappings; the only difference is that
 * source/name indices come from the canonical sorted tables and the writer is
 * allocation lean.
 *
 * `options.signal` is checked every `checkEvery` records so a pre-aborted
 * signal (or a duck-typed signal that flips) aborts serialization.
 */
function serializeCanonicalMappings(aGenerator, aOptions) {
  const options = aOptions || {};
  const signal = options.signal;
  const checkEvery = options.checkEvery || (1 << 16);

  const mappings = aGenerator._mappings._array;
  const sources = aGenerator._sources;
  const names = aGenerator._names;

  const writer = new ByteWriter();

  let previousGeneratedColumn = 0;
  let previousGeneratedLine = 1;
  let previousOriginalColumn = 0;
  let previousOriginalLine = 0;
  let previousName = 0;
  let previousSource = 0;

  for (let i = 0; i < mappings.length; i++) {
    if (signal && (i & (checkEvery - 1)) === 0 && signal.aborted === true) {
      throw new DeterministicNormalizationAbortError();
    }

    const mapping = mappings[i];

    if (mapping.generatedLine !== previousGeneratedLine) {
      previousGeneratedColumn = 0;
      while (mapping.generatedLine !== previousGeneratedLine) {
        writer.writeByte(SEMICOLON);
        previousGeneratedLine++;
      }
    } else if (i > 0) {
      // The array was deduplicated, so adjacent records are distinct tuples
      // and every same-line segment gets a comma separator.
      writer.writeByte(COMMA);
    }

    writer.writeVlq(mapping.generatedColumn - previousGeneratedColumn);
    previousGeneratedColumn = mapping.generatedColumn;

    if (mapping.source != null) {
      const sourceIdx = sources.indexOf(mapping.source);
      writer.writeVlq(sourceIdx - previousSource);
      previousSource = sourceIdx;

      // Lines are stored 0-based in the Source Map spec v3.
      writer.writeVlq(mapping.originalLine - 1 - previousOriginalLine);
      previousOriginalLine = mapping.originalLine - 1;

      writer.writeVlq(mapping.originalColumn - previousOriginalColumn);
      previousOriginalColumn = mapping.originalColumn;

      if (mapping.name != null) {
        const nameIdx = names.indexOf(mapping.name);
        writer.writeVlq(nameIdx - previousName);
        previousName = nameIdx;
      }
    }
  }

  return writer.toAsciiString();
}
exports.serializeCanonicalMappings = serializeCanonicalMappings;
exports.deterministicSerialize = serializeCanonicalMappings;
exports.serialize = serializeCanonicalMappings;

/**
 * Async, chunked variant of serializeCanonicalMappings with cancellation
 * checkpoints between chunks. Returns the encoded mappings string.
 */
async function serializeCanonicalMappingsAsync(aGenerator, aOptions) {
  const options = aOptions || {};
  const signal = options.signal;
  throwIfAborted(signal);

  // Ensure canonical state before encoding.
  canonicalizeGenerator(aGenerator, options);

  const mappings = aGenerator._mappings._array;
  const sources = aGenerator._sources;
  const names = aGenerator._names;
  const chunkSize = options.chunkSize || 100000;

  const writer = new ByteWriter();
  let previousGeneratedColumn = 0;
  let previousGeneratedLine = 1;
  let previousOriginalColumn = 0;
  let previousOriginalLine = 0;
  let previousName = 0;
  let previousSource = 0;

  for (let start = 0; start < mappings.length; start += chunkSize) {
    throwIfAborted(signal);
    const end = Math.min(start + chunkSize, mappings.length);

    for (let i = start; i < end; i++) {
      const mapping = mappings[i];

      if (mapping.generatedLine !== previousGeneratedLine) {
        previousGeneratedColumn = 0;
        while (mapping.generatedLine !== previousGeneratedLine) {
          writer.writeByte(SEMICOLON);
          previousGeneratedLine++;
        }
      } else if (i > 0) {
        writer.writeByte(COMMA);
      }

      writer.writeVlq(mapping.generatedColumn - previousGeneratedColumn);
      previousGeneratedColumn = mapping.generatedColumn;

      if (mapping.source != null) {
        const sourceIdx = sources.indexOf(mapping.source);
        writer.writeVlq(sourceIdx - previousSource);
        previousSource = sourceIdx;

        writer.writeVlq(mapping.originalLine - 1 - previousOriginalLine);
        previousOriginalLine = mapping.originalLine - 1;

        writer.writeVlq(mapping.originalColumn - previousOriginalColumn);
        previousOriginalColumn = mapping.originalColumn;

        if (mapping.name != null) {
          const nameIdx = names.indexOf(mapping.name);
          writer.writeVlq(nameIdx - previousName);
          previousName = nameIdx;
        }
      }
    }

    if (typeof options.onProgress === "function") {
      options.onProgress({
        phase: "serialize-async",
        processed: end,
        total: mappings.length,
      });
    }
    await yieldToEventLoop();
    throwIfAborted(signal);
  }

  throwIfAborted(signal);
  return writer.toAsciiString();
}
exports.serializeCanonicalMappingsAsync = serializeCanonicalMappingsAsync;

/**
 * Build the complete deterministic raw map object for a generator, mirroring
 * SourceMapGenerator.prototype.toJSON's field set and ordering.
 */
function toDeterministicJSON(aGenerator, aOptions) {
  const options = aOptions || {};
  canonicalizeGenerator(aGenerator, options);
  const mappings = serializeCanonicalMappings(aGenerator, options);

  const map = {
    version: aGenerator._version,
    sources: aGenerator._sources.toArray(),
    names: aGenerator._names.toArray(),
    mappings,
  };
  if (aGenerator._file != null) {
    map.file = aGenerator._file;
  }
  if (aGenerator._sourceRoot != null) {
    map.sourceRoot = aGenerator._sourceRoot;
  }
  if (aGenerator._sourcesContents) {
    map.sourcesContent = aGenerator._generateSourcesContent(
      map.sources,
      map.sourceRoot
    );
  }
  return map;
}
exports.toDeterministicJSON = toDeterministicJSON;

/**
 * Render the deterministic map to a JSON string.
 */
function toDeterministicString(aGenerator, aOptions) {
  return JSON.stringify(toDeterministicJSON(aGenerator, aOptions));
}
exports.toDeterministicString = toDeterministicString;
