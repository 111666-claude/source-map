/*
 * Compatibility entry point for the deterministic source-map generation mode.
 * The implementation lives in ./deterministic.js; this module is a thin alias
 * so callers can require either `lib/deterministic` or
 * `lib/deterministic-source-map`.
 */
module.exports = require("./deterministic");
