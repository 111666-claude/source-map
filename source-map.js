/*
 * Copyright 2009-2011 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */
const {
  SourceMapGenerator,
} = require("./lib/source-map-generator");

exports.SourceMapGenerator = SourceMapGenerator;
exports.SourceMapConsumer =
  require("./lib/source-map-consumer").SourceMapConsumer;
exports.SourceNode = require("./lib/source-node").SourceNode;

// Normalized deterministic generation mode (see lib/deterministic.js).
// The namespace export exposes the full canonicalization/serialization API;
// the individual helpers are also re-exported at the package root for
// convenient `const { normalizeMappings } = require("source-map")` usage.
const deterministic = require("./lib/deterministic");
exports.deterministic = deterministic;
exports.normalizeMappings = deterministic.normalizeMappings;
exports.canonicalizeSourceMapGenerator = deterministic.canonicalizeGenerator;
exports.normalizeDeterministicAsync = deterministic.normalizeDeterministicAsync;
exports.serializeCanonicalMappings = deterministic.serializeCanonicalMappings;
exports.DeterministicNormalizationAbortError =
  deterministic.DeterministicNormalizationAbortError;

/**
 * A SourceMapGenerator pre-configured for normalized deterministic output.
 * Equivalent to `new SourceMapGenerator(Object.assign({}, options, {
 * deterministic: true }))`; all SourceMapGenerator methods (including
 * `normalize`, `normalizeAsync` and the deterministic `toJSON`/`toString`
 * options) are available.
 */
class DeterministicSourceMapGenerator extends SourceMapGenerator {
  constructor(aArgs) {
    super(Object.assign({}, aArgs || {}, { deterministic: true }));
  }
}
exports.DeterministicSourceMapGenerator = DeterministicSourceMapGenerator;
deterministic.DeterministicSourceMapGenerator =
  DeterministicSourceMapGenerator;

/**
 * Factory mirroring the class constructor for callers that prefer a function.
 */
function createDeterministicSourceMapGenerator(aArgs) {
  return new DeterministicSourceMapGenerator(aArgs);
}
exports.createDeterministicSourceMapGenerator =
  createDeterministicSourceMapGenerator;
deterministic.createDeterministicSourceMapGenerator =
  createDeterministicSourceMapGenerator;
