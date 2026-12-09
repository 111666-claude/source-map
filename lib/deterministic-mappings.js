/*
 * Compatibility entry point for the deterministic generation mode.
 * The implementation lives in ./deterministic.js; this module is a thin alias
 * so callers can require either `lib/deterministic` or
 * `lib/deterministic-mappings`.
 */
module.exports = require("./deterministic");
