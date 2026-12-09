/*
 * Compatibility entry point for the deterministic normalization API.
 * The implementation lives in ./deterministic.js; this module is a thin alias
 * so callers can require either `lib/deterministic` or
 * `lib/normalize-mappings`.
 */
module.exports = require("./deterministic");
