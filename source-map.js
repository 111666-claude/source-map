/*
 * Copyright 2009-2011 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */
exports.SourceMapGenerator =
  require("./lib/source-map-generator").SourceMapGenerator;
exports.SourceMapConsumer =
  require("./lib/source-map-consumer").SourceMapConsumer;
exports.SourceNode = require("./lib/source-node").SourceNode;

exports.ExternalSectionError =
  require("./lib/source-map-consumer").ExternalSectionError;
exports.ExternalSectionAbortError =
  require("./lib/source-map-consumer").ExternalSectionAbortError;
exports.ExternalSectionLoadError =
  require("./lib/source-map-consumer").ExternalSectionLoadError;
exports.ExternalSectionErrorCode =
  require("./lib/source-map-consumer").ExternalSectionErrorCode;
