/* -*- Mode: js; js-indent-level: 2; -*- */
/*
 * Acceptance tests for opt-in loading of external section maps via the
 * `url` field of indexed source maps.
 *
 * These tests exercise the three acceptance groups:
 *   1. 128 external shards and inline/external mixed maps match the assembled
 *      (fully inline) reference map for originalPositionFor, sources and
 *      sourceContentFor.
 *   2. A local HTTP server observes at most 8 concurrent requests; the full
 *      load finishes well under 4s; incremental RSS stays under 64 MiB;
 *      cancellation starts no further requests and destroys loaded consumers.
 *   3. Relative URLs, the same-origin restriction, 404, truncated JSON and
 *      circular references all produce deterministic errors while inline
 *      sections remain queryable.
 */

"use strict";

const http = require("http");

const {
  SourceMapConsumer,
  IndexedSourceMapConsumer,
  BasicSourceMapConsumer,
  ExternalSectionLoadError,
  ExternalSectionError,
  ExternalSectionAbortError,
  ExternalSectionErrorCode,
} = require("../lib/source-map-consumer");
const { SourceMapGenerator } = require("../lib/source-map-generator");

const SHARD_COUNT = 128;
const MAX_CONCURRENCY = 8;
const LOAD_TIMEOUT_MS = 4000;
const MAX_EXTRA_RSS_BYTES = 64 * 1024 * 1024;

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function pad3(i) {
  return String(i).padStart(3, "0");
}

/**
 * Build one deterministic shard map. Each shard has one source with content
 * and three mappings at known generated positions.
 */
function makeShardMap(i) {
  const generator = new SourceMapGenerator({ file: `shard-${i}.js` });
  const source = `orig-${i}.js`;
  const content =
    `// shard ${i}\n` +
    `export const value${i} = ${i};\n` +
    `function helper${i}(x) {\n` +
    `  return x + ${i};\n` +
    `}\n`;
  generator.setSourceContent(source, content);
  generator.addMapping({
    generated: { line: 1, column: 0 },
    original: { line: 1, column: 0 },
    source,
    name: `value${i}`,
  });
  generator.addMapping({
    generated: { line: 1, column: 12 },
    original: { line: 3, column: 10 },
    source,
    name: `helper${i}`,
  });
  generator.addMapping({
    generated: { line: 2, column: 0 },
    original: { line: 4, column: 0 },
    source,
  });
  return generator.toJSON();
}

/**
 * Create a fixture HTTP server. `routes` maps absolute pathnames to
 * `{ status, body, delay }`. The returned state meters concurrency and records
 * every request start timestamp.
 */
function startFixtureServer(routes, options) {
  const opts = options || {};
  const state = {
    active: 0,
    maxActive: 0,
    requests: [],
    fastCompleted: 0,
    timers: new Set(),
    sockets: new Set(),
  };

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, "http://127.0.0.1").pathname;
    } catch (_) {
      pathname = req.url;
    }
    state.requests.push({
      method: req.method,
      url: req.url,
      path: pathname,
      start: Date.now(),
    });
    state.active += 1;
    if (state.active > state.maxActive) {
      state.maxActive = state.active;
    }

    const finish = (status, body, headers) => {
      state.active = Math.max(0, state.active - 1);
      if (pathname.indexOf("/cancel/fast/") === 0) {
        state.fastCompleted += 1;
      }
      if (res.writableEnded) {
        return;
      }
      try {
        res.writeHead(
          status,
          Object.assign({ "content-type": "application/json" }, headers || {})
        );
        res.end(body);
      } catch (_) {
        // The client may have aborted; nothing else to do.
      }
    };

    const route = routes[pathname];
    const respond = () => {
      if (!route) {
        finish(404, JSON.stringify({ error: "not found", path: pathname }));
        return;
      }
      finish(route.status || 200, route.body || "", route.headers);
    };

    const delayMs =
      route && route.delay != null ? route.delay : opts.delay || 0;
    if (delayMs > 0) {
      const timer = setTimeout(() => {
        state.timers.delete(timer);
        respond();
      }, delayMs);
      state.timers.add(timer);
    } else {
      respond();
    }
  });

  server.on("connection", socket => {
    state.sockets.add(socket);
    socket.on("close", () => state.sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        server,
        state,
        port,
        url(pathname) {
          return `http://127.0.0.1:${port}${pathname}`;
        },
        async close() {
          for (const timer of state.timers) {
            clearTimeout(timer);
          }
          state.timers.clear();
          if (typeof server.closeAllConnections === "function") {
            server.closeAllConnections();
          }
          await new Promise(resolveClose => server.close(resolveClose));
          for (const socket of state.sockets) {
            socket.destroy();
          }
        },
      });
    });
  });
}

function buildShardFixtures() {
  const shards = [];
  const routes = {};
  for (let i = 0; i < SHARD_COUNT; i++) {
    const map = makeShardMap(i);
    shards.push(map);
    routes[`/maps/shards/${pad3(i)}.map`] = {
      status: 200,
      body: JSON.stringify(map),
    };
  }
  return { shards, routes };
}

/** Fully inline indexed map: the reference ("concatenated") map. */
function buildInlineReference(shards, mode) {
  const sections = [];
  for (let i = 0; i < shards.length; i++) {
    const external = mode === "all-external" ? false : i % 2 === 0;
    if (mode === "mixed" && external) {
      // In the mixed reference every section is inlined.
    }
    sections.push({
      offset: { line: i * 2, column: 0 },
      map: shards[i],
    });
  }
  return { version: 3, file: "bundle.js", sections };
}

/** External index referencing the served shard URLs. */
function buildExternalIndex(mode) {
  const sections = [];
  for (let i = 0; i < SHARD_COUNT; i++) {
    const isExternal = mode === "all-external" || i % 2 === 0;
    if (isExternal) {
      sections.push({
        offset: { line: i * 2, column: 0 },
        url: `shards/${pad3(i)}.map`,
      });
    } else {
      sections.push({
        offset: { line: i * 2, column: 0 },
        map: makeShardMap(i),
      });
    }
  }
  return { version: 3, file: "bundle.js", sections };
}

function comparisonPoints(reference) {
  const points = [];
  reference.eachMapping(mapping => {
    points.push({
      line: mapping.generatedLine,
      column: mapping.generatedColumn,
    });
  });
  // Sweep nearby columns/lines to exercise greatest-lower-bound selection.
  for (let line = 1; line <= SHARD_COUNT * 2; line += 1) {
    for (const column of [0, 1, 11, 12, 13, 30]) {
      points.push({ line, column });
    }
  }
  return points;
}

async function assertConsumersMatch(assert, external, reference, label) {
  assert.deepEqual(
    external.sources,
    reference.sources,
    `${label}: sources must match the reference map`
  );

  for (const source of reference.sources) {
    const expected = reference.sourceContentFor(source, true);
    const actual = external.sourceContentFor(source, true);
    assert.equal(
      actual,
      expected,
      `${label}: sourceContentFor(${source}) must match`
    );
  }

  const points = comparisonPoints(reference);
  for (const point of points) {
    const expected = reference.originalPositionFor(point);
    const actual = external.originalPositionFor(point);
    assert.deepEqual(
      actual,
      expected,
      `${label}: originalPositionFor(${point.line}, ${point.column})`
    );
  }
}

/** Collect section errors from a consumer and every nested indexed consumer. */
function collectSectionErrors(consumer, acc) {
  const errors = acc || [];
  if (Array.isArray(consumer.sectionErrors)) {
    for (const error of consumer.sectionErrors) {
      errors.push(error);
    }
  }
  if (Array.isArray(consumer._sections)) {
    for (const section of consumer._sections) {
      if (section.consumer && section.consumer !== consumer) {
        collectSectionErrors(section.consumer, errors);
      }
    }
  }
  return errors;
}

exports["test acceptance 1: 128 external shards match the inline reference"] =
  async function (assert) {
    const { shards, routes } = buildShardFixtures();
    const server = await startFixtureServer(routes);
    let external;
    let reference;
    try {
      const indexURL = server.url("/maps/index.map");
      const externalIndex = {
        version: 3,
        file: "bundle.js",
        sections: shards.map((_, i) => ({
          offset: { line: i * 2, column: 0 },
          url: `shards/${pad3(i)}.map`,
        })),
      };
      const referenceMap = buildInlineReference(shards, "all-external");

      reference = await new SourceMapConsumer(referenceMap, indexURL);
      external = await new SourceMapConsumer(externalIndex, indexURL, {
        loadExternalSections: true,
        concurrency: MAX_CONCURRENCY,
      });

      assert.ok(external instanceof IndexedSourceMapConsumer);
      assert.equal(external.sources.length, SHARD_COUNT);
      await assertConsumersMatch(assert, external, reference, "128-external");

      assert.equal(server.state.requests.length, SHARD_COUNT);
    } finally {
      if (external) external.destroy();
      if (reference) reference.destroy();
      await server.close();
    }
  };

exports[
  "test acceptance 1b: mixed inline and external sections match reference"
] = async function (assert) {
  const { shards, routes } = buildShardFixtures();
  // The inline half of the mixed index uses fresh but identical shard maps;
  // reuse the same objects for the reference comparison.
  const server = await startFixtureServer(routes);
  let external;
  let reference;
  try {
    const indexURL = server.url("/maps/index.map");
    const mixedIndex = buildExternalIndex("mixed");
    const referenceMap = buildInlineReference(shards, "mixed");

    reference = await new SourceMapConsumer(referenceMap, indexURL);
    external = await new SourceMapConsumer(mixedIndex, indexURL, {
      loadExternalSections: true,
      concurrency: MAX_CONCURRENCY,
    });

    assert.equal(external.sources.length, SHARD_COUNT);
    await assertConsumersMatch(assert, external, reference, "mixed");

    // Only the even-indexed shards are external (64 requests).
    assert.equal(server.state.requests.length, SHARD_COUNT / 2);
  } finally {
    if (external) external.destroy();
    if (reference) reference.destroy();
    await server.close();
  }
};

exports["test acceptance 2: concurrency cap 8 and full load under 4 seconds"] =
  async function (assert) {
    const { routes } = buildShardFixtures();
    // Add a small per-shard delay so concurrency is observable.
    for (const key of Object.keys(routes)) {
      routes[key].delay = 25;
    }
    const server = await startFixtureServer(routes);
    let consumer;
    try {
      const indexURL = server.url("/maps/index.map");
      const externalIndex = {
        version: 3,
        sections: Object.keys(routes)
          .filter(key => /shards\/\d+\.map$/.test(key))
          .map((key, i) => ({
            offset: { line: i * 2, column: 0 },
            url: key.replace("/maps/", ""),
          })),
      };

      const started = Date.now();
      consumer = await new SourceMapConsumer(externalIndex, indexURL, {
        loadExternalSections: true,
        concurrency: MAX_CONCURRENCY,
      });
      const elapsed = Date.now() - started;

      assert.equal(server.state.requests.length, SHARD_COUNT);
      assert.ok(
        server.state.maxActive <= MAX_CONCURRENCY,
        "max concurrent requests was " + server.state.maxActive
      );
      assert.ok(
        elapsed < LOAD_TIMEOUT_MS,
        "load took " + elapsed + "ms, limit is " + LOAD_TIMEOUT_MS + "ms"
      );
      // Sanity: the cap was actually exercised (not all requests serialized by
      // accident). On a loopback server with 25ms delays 8-way concurrency is
      // reached.
      assert.ok(
        server.state.maxActive >= MAX_CONCURRENCY - 1,
        "expected near-full concurrency, saw max " + server.state.maxActive
      );
      console.log(
        `[acceptance-2] 128 shards loaded in ${elapsed}ms, ` +
          `max concurrent requests=${server.state.maxActive}`
      );
      consumer.destroy();
      consumer = null;
    } finally {
      if (consumer) consumer.destroy();
      await server.close();
    }
  };

exports["test acceptance 2b: peak extra RSS stays under 64 MiB"] =
  async function (assert) {
    const { shards, routes } = buildShardFixtures();
    const server = await startFixtureServer(routes);
    let consumer;
    try {
      // Warm up the shared wasm runtime and module caches so the measurement
      // covers the 128-shard load itself.
      const warmup = await new SourceMapConsumer({
        version: 3,
        sources: [],
        names: [],
        mappings: "",
      });
      warmup.destroy();

      const indexURL = server.url("/maps/index.map");
      const externalIndex = {
        version: 3,
        sections: shards.map((_, i) => ({
          offset: { line: i * 2, column: 0 },
          url: `shards/${pad3(i)}.map`,
        })),
      };

      const baselineRss = process.memoryUsage().rss;
      let peakRss = baselineRss;
      const sampler = setInterval(() => {
        const rss = process.memoryUsage().rss;
        if (rss > peakRss) peakRss = rss;
      }, 5);

      consumer = await new SourceMapConsumer(externalIndex, indexURL, {
        loadExternalSections: true,
        concurrency: MAX_CONCURRENCY,
      });
      // Exercise the parsed mappings for every shard, as the debugging tool
      // would when building its view.
      for (let i = 0; i < SHARD_COUNT; i++) {
        const pos = consumer.originalPositionFor({
          line: i * 2 + 1,
          column: 12,
        });
        assert.ok(pos.source && pos.source.indexOf(`orig-${i}.js`) !== -1);
        assert.ok(consumer.sourceContentFor(consumer.sources[i], true));
      }
      await delay(20);
      if (process.memoryUsage().rss > peakRss) {
        peakRss = process.memoryUsage().rss;
      }
      clearInterval(sampler);

      const extra = peakRss - baselineRss;
      const baselineMiB = (baselineRss / 1048576).toFixed(1);
      const extraMiB = (extra / 1048576).toFixed(2);
      console.log(
        `[acceptance-2b] baseline RSS=${baselineMiB}MiB peak extra=${extraMiB}MiB`
      );
      assert.ok(
        extra <= MAX_EXTRA_RSS_BYTES,
        "peak extra RSS " + (extra / 1048576).toFixed(2) + " MiB exceeds 64 MiB"
      );
    } finally {
      if (consumer) consumer.destroy();
      await server.close();
    }
  };

exports[
  "test acceptance 2c: cancellation stops requests and releases consumers"
] = async function (assert) {
  const routes = {};
  const FAST_COUNT = 24;
  const SLOW_COUNT = SHARD_COUNT - FAST_COUNT;
  for (let i = 0; i < FAST_COUNT; i++) {
    routes[`/cancel/fast/${pad3(i)}.map`] = {
      status: 200,
      body: JSON.stringify(makeShardMap(i)),
      delay: 0,
    };
  }
  for (let i = 0; i < SLOW_COUNT; i++) {
    routes[`/cancel/slow/${pad3(i)}.map`] = {
      status: 200,
      body: JSON.stringify(makeShardMap(FAST_COUNT + i)),
      delay: 500,
    };
  }
  const server = await startFixtureServer(routes);

  // Spy on BasicSourceMapConsumer.destroy to prove loaded shard consumers
  // are released when the load is cancelled.
  let destroyedCount = 0;
  const originalDestroy = BasicSourceMapConsumer.prototype.destroy;
  BasicSourceMapConsumer.prototype.destroy = function spiedDestroy() {
    destroyedCount += 1;
    return originalDestroy.apply(this, arguments);
  };

  const controller = new AbortController();
  let loadPromise;
  try {
    const indexURL = server.url("/cancel/index.map");
    const sections = [];
    for (let i = 0; i < FAST_COUNT; i++) {
      sections.push({
        offset: { line: i * 2, column: 0 },
        url: `fast/${pad3(i)}.map`,
      });
    }
    for (let i = 0; i < SLOW_COUNT; i++) {
      sections.push({
        offset: { line: (FAST_COUNT + i) * 2, column: 0 },
        url: `slow/${pad3(i)}.map`,
      });
    }
    const indexMap = { version: 3, sections };

    loadPromise = new SourceMapConsumer(indexMap, indexURL, {
      loadExternalSections: true,
      concurrency: MAX_CONCURRENCY,
      signal: controller.signal,
    });

    // Wait until all fast shards have been served and their consumers had a
    // chance to be built, then cancel.
    const deadline = Date.now() + 5000;
    while (server.state.fastCompleted < FAST_COUNT && Date.now() < deadline) {
      await delay(5);
    }
    assert.equal(server.state.fastCompleted, FAST_COUNT);
    await delay(100);

    const abortAt = Date.now();
    controller.abort();

    let abortError;
    try {
      await loadPromise;
    } catch (error) {
      abortError = error;
    }
    assert.ok(abortError, "cancelled load must reject");
    assert.ok(
      abortError instanceof ExternalSectionAbortError ||
        abortError.name === "AbortError" ||
        abortError.code === ExternalSectionErrorCode.ABORTED,
      "expected a deterministic abort error, got: " +
        (abortError && abortError.message)
    );

    // Give any in-flight/queued work a moment to settle, then verify no
    // request started after the cancellation.
    await delay(250);
    const lateRequests = server.state.requests.filter(
      request => request.start > abortAt + 50
    );
    assert.equal(
      lateRequests.length,
      0,
      "no new requests may start after cancellation"
    );

    // Every one of the 24 fully loaded fast shard consumers must have been
    // destroyed by the cancellation cleanup.
    assert.equal(
      destroyedCount,
      FAST_COUNT,
      "loaded consumers must be released on cancel (destroy calls=" +
        destroyedCount +
        ")"
    );
    console.log(
      `[acceptance-2c] cancel observed ${server.state.requests.length} ` +
        `requests, ${destroyedCount} consumers destroyed, ` +
        `max concurrent=${server.state.maxActive}`
    );
  } finally {
    BasicSourceMapConsumer.prototype.destroy = originalDestroy;
    await server.close();
  }
};

exports[
  "test acceptance 3: error classes deterministic and inline sections survive"
] = async function (assert) {
  const inlineA = makeShardMap(1000);
  inlineA.sources = ["inline-a.js"];
  inlineA.sourcesContent = ["INLINE_A_CONTENT"];
  inlineA.names = [];
  inlineA.mappings = "AAAA";

  const inlineB = makeShardMap(1001);
  inlineB.sources = ["inline-b.js"];
  inlineB.sourcesContent = ["INLINE_B_CONTENT"];
  inlineB.names = [];
  inlineB.mappings = "AAAA";

  const routes = {
    "/mix/missing.map": {
      status: 404,
      body: JSON.stringify({ error: "nope" }),
    },
    "/mix/truncated.map": {
      status: 200,
      body: '{"version":3,"sections":[{"offset":{"line":0,"column":0}',
    },
    "/mix/cycle-a.map": {
      status: 200,
      body: JSON.stringify({
        version: 3,
        sections: [{ offset: { line: 0, column: 0 }, url: "cycle-b.map" }],
      }),
    },
    "/mix/cycle-b.map": {
      status: 200,
      body: JSON.stringify({
        version: 3,
        sections: [{ offset: { line: 0, column: 0 }, url: "cycle-a.map" }],
      }),
    },
  };
  const main = await startFixtureServer(routes);
  // A second origin used by the same-origin restriction case.
  const crossOrigin = await startFixtureServer({
    "/evil.map": { status: 200, body: JSON.stringify(makeShardMap(2000)) },
  });

  let strictError;
  let partialConsumer;
  try {
    const baseURL = main.url("/mix/index.map");
    const combined = {
      version: 3,
      sections: [
        { offset: { line: 0, column: 0 }, map: inlineA }, // 0 inline
        { offset: { line: 2, column: 0 }, url: "/mix/missing.map" }, // 1 -> 404
        { offset: { line: 4, column: 0 }, url: "/mix/truncated.map" }, // 2 -> truncated
        {
          offset: { line: 6, column: 0 },
          url: crossOrigin.url("/evil.map"), // 3 -> cross-origin
        },
        { offset: { line: 8, column: 0 }, url: "/mix/cycle-a.map" }, // 4 -> cycle
        { offset: { line: 10, column: 0 }, map: inlineB }, // 5 inline
      ],
    };

    // ---- Strict mode (default): deterministic aggregate error ----
    try {
      await new SourceMapConsumer(combined, baseURL, {
        loadExternalSections: true,
        concurrency: MAX_CONCURRENCY,
      });
      assert.fail("strict load with bad sections must reject");
    } catch (error) {
      strictError = error;
    }
    assert.ok(
      strictError instanceof ExternalSectionLoadError,
      "expected ExternalSectionLoadError, got " + strictError
    );
    const codes = strictError.failures.map(failure => failure.code);
    assert.deepEqual(codes, [
      ExternalSectionErrorCode.HTTP_ERROR,
      ExternalSectionErrorCode.INVALID_JSON,
      ExternalSectionErrorCode.ORIGIN_DENIED,
      ExternalSectionErrorCode.CIRCULAR_REFERENCE,
    ]);
    assert.deepEqual(
      strictError.failures.map(failure => failure.index),
      [1, 2, 3, 4]
    );
    assert.equal(strictError.failures[0].status, 404);
    assert.ok(/404/.test(strictError.failures[0].message));
    assert.ok(
      strictError.failures[1].message.indexOf("JSON") !== -1 ||
        /json/i.test(strictError.failures[1].message)
    );
    assert.ok(
      /origin/i.test(strictError.failures[2].message),
      "origin error message should explain the policy: " +
        strictError.failures[2].message
    );
    assert.ok(
      /Circular/.test(strictError.failures[3].message) &&
        /cycle-a\.map/.test(strictError.failures[3].message),
      "cycle error message should contain the chain: " +
        strictError.failures[3].message
    );

    // The cross-origin server must never have been contacted.
    assert.equal(crossOrigin.state.requests.length, 0);

    // ---- The attached partial consumer keeps inline sections intact ----
    const attached = strictError.consumer;
    assert.ok(attached instanceof IndexedSourceMapConsumer);
    const inlineASource = main.url("/mix/inline-a.js");
    const inlineBSource = main.url("/mix/inline-b.js");
    assert.deepEqual(attached.sources, [inlineASource, inlineBSource]);

    const posA = attached.originalPositionFor({ line: 1, column: 0 });
    assert.equal(posA.source, inlineASource);
    assert.equal(posA.line, 1);
    assert.equal(posA.column, 0);
    const posB = attached.originalPositionFor({ line: 11, column: 0 });
    assert.equal(posB.source, inlineBSource);
    assert.equal(posB.line, 1);
    assert.equal(posB.column, 0);
    assert.equal(attached.sourceContentFor("inline-a.js"), "INLINE_A_CONTENT");
    assert.equal(attached.sourceContentFor(inlineBSource), "INLINE_B_CONTENT");
    attached.destroy();
    // Nested strict loads may have attached their own partial consumers to
    // the propagated errors; release those too.
    for (const failure of strictError.failures) {
      const nested = failure.error && failure.error.consumer;
      if (nested && typeof nested.destroy === "function") {
        nested.destroy();
      }
    }

    // ---- Resilient mode: resolves with recorded per-section errors ----
    partialConsumer = await new SourceMapConsumer(combined, baseURL, {
      loadExternalSections: true,
      concurrency: MAX_CONCURRENCY,
      allowSectionErrors: true,
    });
    assert.ok(partialConsumer instanceof IndexedSourceMapConsumer);
    const directCodes = partialConsumer.sectionErrors.map(error => error.code);
    assert.deepEqual(directCodes, [
      ExternalSectionErrorCode.HTTP_ERROR,
      ExternalSectionErrorCode.INVALID_JSON,
      ExternalSectionErrorCode.ORIGIN_DENIED,
    ]);
    // The cycle is reported somewhere in the nested section graph.
    const allErrors = collectSectionErrors(partialConsumer);
    assert.ok(
      allErrors.some(
        error => error.code === ExternalSectionErrorCode.CIRCULAR_REFERENCE
      ),
      "circular reference must be recorded in the section graph"
    );
    assert.deepEqual(partialConsumer.sources, [inlineASource, inlineBSource]);
    assert.equal(
      partialConsumer.sourceContentFor("inline-b.js"),
      "INLINE_B_CONTENT"
    );
    partialConsumer.destroy();
    partialConsumer = null;

    // Determinism: repeating the strict load yields the same ordered codes.
    let secondError;
    try {
      await new SourceMapConsumer(combined, baseURL, {
        loadExternalSections: true,
      });
    } catch (error) {
      secondError = error;
    }
    assert.ok(secondError instanceof ExternalSectionLoadError);
    assert.deepEqual(
      secondError.failures.map(failure => failure.code),
      codes
    );
    if (secondError.consumer) secondError.consumer.destroy();

    console.log(
      "[acceptance-3] deterministic failure codes:",
      codes.join(", ")
    );
  } finally {
    if (partialConsumer) partialConsumer.destroy();
    await main.close();
    await crossOrigin.close();
  }
};

exports["test acceptance 3b: object-reference cycles fail deterministically"] =
  async function (assert) {
    const cyclic = {
      version: 3,
      sections: [{ offset: { line: 0, column: 0 }, map: null }],
    };
    cyclic.sections[0].map = cyclic;

    let error;
    try {
      await new SourceMapConsumer(cyclic, null, {
        loadExternalSections: true,
      });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, "cyclic object map must reject");
    assert.ok(
      error instanceof ExternalSectionLoadError ||
        error instanceof ExternalSectionError,
      "expected a deterministic section error"
    );
    const code =
      error instanceof ExternalSectionLoadError
        ? error.failures[0].code
        : error.code;
    assert.equal(code, ExternalSectionErrorCode.CIRCULAR_REFERENCE);
    if (error.consumer) error.consumer.destroy();
  };

exports["test deep external section chains are bounded"] = async function (
  assert
) {
  let loaderCalls = 0;
  const chainIndex = url => {
    const match = /n(\d+)\.map$/.exec(url);
    const n = match ? Number(match[1]) : 0;
    return {
      version: 3,
      sections: [{ offset: { line: 0, column: 0 }, url: `n${n + 1}.map` }],
    };
  };
  const root = {
    version: 3,
    sections: [{ offset: { line: 0, column: 0 }, url: "n0.map" }],
  };

  let error;
  try {
    await new SourceMapConsumer(root, "http://chain.example/m/index.map", {
      loadExternalSections: true,
      maxDepth: 3,
      load: async url => {
        loaderCalls += 1;
        return chainIndex(url);
      },
    });
    assert.fail("deep chain must be rejected");
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ExternalSectionLoadError);
  assert.equal(error.failures[0].code, ExternalSectionErrorCode.NESTING_LIMIT);
  // Only the first three chain maps are fetched; the fourth level is blocked.
  assert.equal(loaderCalls, 3);
  if (error.consumer) error.consumer.destroy();
};

exports["test default behavior stays inline-only without explicit opt-in"] =
  async function (assert) {
    const urlMap = {
      version: 3,
      sections: [{ offset: { line: 0, column: 0 }, url: "shards/0.map" }],
    };

    // No options at all: historical rejection.
    await assert.rejects(
      () => new SourceMapConsumer(urlMap, "http://127.0.0.1:1/maps/index.map"),
      /Support for url field in sections not implemented/
    );

    // Options present but the feature flag absent/false: still opt-in required.
    await assert.rejects(
      () =>
        new SourceMapConsumer(urlMap, "http://127.0.0.1:1/maps/index.map", {
          concurrency: 4,
        }),
      /Support for url field in sections not implemented/
    );

    // Pure inline maps keep working exactly as before with no options.
    const inline = await new SourceMapConsumer({
      version: 3,
      sources: ["a.js"],
      sourcesContent: ["hello"],
      names: [],
      mappings: "AAAA",
    });
    assert.equal(
      inline.originalPositionFor({ line: 1, column: 0 }).source,
      "a.js"
    );
    assert.equal(inline.sourceContentFor("a.js"), "hello");
    inline.destroy();
  };

exports["test option aliases, baseURL and custom loader"] = async function (
  assert
) {
  const shard = makeShardMap(77);
  let receivedURL = null;
  const urlMap = {
    version: 3,
    sections: [{ offset: { line: 0, column: 0 }, url: "shard.map" }],
  };

  // The `fetchExternalSections` alias and the options-object-as-second-arg
  // shorthand must both enable loading; `baseURL` resolves relative urls.
  const consumer = await new SourceMapConsumer(urlMap, {
    fetchExternalSections: true,
    baseURL: "http://example.test/maps/",
    concurrency: 3,
    load: async url => {
      receivedURL = url;
      return shard;
    },
  });

  assert.equal(receivedURL, "http://example.test/maps/shard.map");
  assert.equal(consumer.sources.length, 1);
  assert.ok(consumer.sources[0].indexOf("orig-77.js") !== -1);
  const pos = consumer.originalPositionFor({ line: 1, column: 0 });
  assert.equal(pos.source, consumer.sources[0]);
  assert.equal(pos.line, 1);
  consumer.destroy();

  // The dedicated static factory forces the opt-in flag.
  const consumer2 = await SourceMapConsumer.loadExternalSections(
    urlMap,
    "http://example.test/maps/index.map",
    { load: async () => shard }
  );
  assert.ok(consumer2 instanceof IndexedSourceMapConsumer);
  consumer2.destroy();
};

// Allow running this file directly: `node test/test-external-sections.js`.
if (require.main === module) {
  const assert = require("assert");
  (async () => {
    let passed = 0;
    let failed = 0;
    for (const key of Object.keys(exports)) {
      if (!/^test/.test(key)) {
        continue;
      }
      try {
        await exports[key](assert);
        passed += 1;
        console.log("PASS " + key);
      } catch (error) {
        failed += 1;
        console.error("FAIL " + key);
        console.error(error && error.stack ? error.stack : error);
      }
    }
    console.log(
      `\n${passed} / ${passed + failed} external-section tests passed.`
    );
    process.exit(failed ? 1 : 0);
  })();
}
