/* -*- Mode: js; js-indent-level: 2; -*- */
/*
 * Copyright 2026 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */

/*
 * Acceptance tests for the normalized deterministic generation mode added to
 * SourceMapGenerator.
 *
 * The mode is opt-in (`new SourceMapGenerator({ deterministic: true })`,
 * `generator.toJSON({ deterministic: true })` or `generator.normalize()`);
 * without it the historical insertion-order output is preserved exactly.
 *
 * These tests cover the acceptance groups:
 *   1. The same mathematical mapping set yields byte-identical maps regardless
 *      of addition order, duplicate additions and the order in which names
 *      (and sources) first appear; decoded semantics match the input set.
 *   2. The normalization core handles 5,000,000 mappings inside the budget
 *      (the heavy budget test is enabled with DET_PERF=1; a moderate scale
 *      smoke test always runs).
 *   3. Same-position conflicts, sourceRoot, sourcesContent, empty maps and
 *      cancellation are all covered together.
 */

const assertModule = require("assert");
const {
  SourceMapGenerator,
  SourceMapConsumer,
  deterministic: deterministicApi,
  normalizeMappings,
  DeterministicNormalizationAbortError,
} = require("../source-map");
const deterministic = require("../lib/deterministic");
const libUtil = require("../lib/util");
const util = require("./util");

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

// Attach the fixture sourcesContent to a generator the same way
// buildDeterministic does, so byte comparisons include the content array.
function addFixtureContents(generator) {
  generator.setSourceContent("a.js", "A content\nline two\n");
  generator.setSourceContent("b.js", "B content");
  generator.setSourceContent("c/ünïcode.js", "C 🎉 content");
  generator.setSourceContent("__proto__", "proto content");
}

// A deliberately edge-heavy set: same generated position with conflicting
// targets, a sourceless segment, an empty-string name, unicode strings and the
// "__proto__" source (which is special-cased by the set-string machinery).
function richMappings() {
  return [
    {
      generated: { line: 1, column: 0 },
      original: { line: 10, column: 2 },
      source: "b.js",
      name: "zeta",
    },
    {
      generated: { line: 1, column: 0 },
      original: { line: 1, column: 0 },
      source: "a.js",
      name: "alpha",
    },
    {
      generated: { line: 1, column: 0 },
      original: { line: 4, column: 9 },
      source: "a.js",
      name: "alpha",
    },
    {
      generated: { line: 2, column: 5 },
      original: { line: 3, column: 7 },
      source: "a.js",
      name: "alpha",
    },
    { generated: { line: 2, column: 5 } },
    {
      generated: { line: 2, column: 5 },
      original: { line: 3, column: 7 },
      source: "a.js",
      name: "",
    },
    {
      generated: { line: 3, column: 1 },
      original: { line: 9, column: 0 },
      source: "b.js",
    },
    {
      generated: { line: 4, column: 0 },
      original: { line: 1, column: 0 },
      source: "c/ünïcode.js",
      name: "é",
    },
    {
      generated: { line: 100, column: 12345 },
      original: { line: 99999, column: 8888 },
      source: "__proto__",
      name: "toString",
    },
  ];
}

function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function permute(mappings, order) {
  const seq = mappings.slice();
  if (order === "reverse") {
    seq.reverse();
  } else if (order === "shuffle") {
    const rnd = mulberry32(0x288);
    for (let i = seq.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const tmp = seq[i];
      seq[i] = seq[j];
      seq[j] = tmp;
    }
  }
  return seq;
}

function buildDeterministic(mappings, order, aOptions) {
  const options = aOptions || {};
  const generator = new SourceMapGenerator({
    file: "bundle.js",
    sourceRoot: "/root/",
    deterministic: options.mode !== false,
  });
  addFixtureContents(generator);
  const seq = permute(mappings, order);
  const repeats = options.repeats || 1;
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (let i = 0; i < seq.length; i++) {
      generator.addMapping(seq[i]);
    }
  }
  return generator;
}

function tupleKey(m) {
  return [
    m.generatedLine,
    m.generatedColumn,
    m.source == null ? "\u0000" : m.source,
    m.originalLine == null ? -1 : m.originalLine,
    m.originalColumn == null ? -1 : m.originalColumn,
    m.name == null ? "\u0000" : m.name,
  ].join("|");
}

// Key for the raw addMapping argument shape (nested generated/original).
function rawTupleKey(m) {
  return [
    m.generated && m.generated.line,
    m.generated && m.generated.column,
    m.source == null ? "\u0000" : m.source,
    m.original ? m.original.line : -1,
    m.original ? m.original.column : -1,
    m.name == null ? "\u0000" : m.name,
  ].join("|");
}

async function decodedTupleSet(rawMap) {
  const consumer = await new SourceMapConsumer(rawMap);
  try {
    const set = new Set();
    consumer.eachMapping(function (m) {
      set.add(tupleKey(m));
    });
    return set;
  } finally {
    consumer.destroy();
  }
}

// ---------------------------------------------------------------------------
// Acceptance 1: order/duplicate/name-order independent byte equality
// ---------------------------------------------------------------------------

exports["test deterministic mode is opt-in and default output is unchanged"] =
  function (assert) {
    const legacy = new SourceMapGenerator({ file: "test.js" });
    assert.strictEqual(legacy._deterministic, false);
    const deterministicGenerator = new SourceMapGenerator({
      file: "test.js",
      deterministic: true,
    });
    assert.strictEqual(deterministicGenerator._deterministic, true);
    // Alias flags are accepted as equivalent opt-in.
    assert.strictEqual(
      new SourceMapGenerator({ canonical: true })._deterministic,
      true
    );
    assert.strictEqual(
      new SourceMapGenerator({ reproducible: true })._deterministic,
      true
    );

    // The historical golden output for the duplicate-generated-position case
    // must remain byte-for-byte the same without opting in.
    const map = new SourceMapGenerator({ file: "test.js" });
    map.addMapping({
      generated: { line: 3, column: 0 },
      original: { line: 2, column: 0 },
      source: "a.js",
    });
    map.addMapping({ generated: { line: 2, column: 0 } });
    map.addMapping({ generated: { line: 2, column: 0 } });
    map.addMapping({
      generated: { line: 1, column: 0 },
      original: { line: 1, column: 0 },
      source: "a.js",
    });
    util.assertEqualMaps(assert, map.toJSON(), {
      version: 3,
      file: "test.js",
      sources: ["a.js"],
      names: [],
      mappings: "AAAA;A;AACA",
    });
  };

exports[
  "test identical mapping sets produce byte-identical maps across order and duplicates"
] = function (assert) {
  const mappings = richMappings();
  const rendered = ["forward", "reverse", "shuffle"].map(function (order) {
    return buildDeterministic(mappings, order, { repeats: 3 }).toString();
  });
  assert.strictEqual(rendered[0], rendered[1], "forward vs reverse");
  assert.strictEqual(rendered[0], rendered[2], "forward vs shuffled");

  // Adding every mapping an arbitrary extra number of times must not change
  // the bytes (exact duplicates are collapsed).
  const once = buildDeterministic(mappings, "forward", { repeats: 1 }).toString();
  const many = buildDeterministic(mappings, "shuffle", { repeats: 7 }).toString();
  assert.strictEqual(once, many);

  // A default-mode generator switched per-call into deterministic output
  // converges to the same bytes.
  const onDemand = new SourceMapGenerator({
    file: "bundle.js",
    sourceRoot: "/root/",
  });
  addFixtureContents(onDemand);
  permute(mappings, "reverse").forEach(function (m) {
    onDemand.addMapping(m);
  });
  assert.strictEqual(onDemand.toString({ deterministic: true }), rendered[0]);

  // normalize() in place followed by the ordinary serializer converges too.
  const normalized = new SourceMapGenerator({
    file: "bundle.js",
    sourceRoot: "/root/",
  });
  addFixtureContents(normalized);
  permute(mappings, "shuffle").forEach(function (m) {
    normalized.addMapping(m);
  });
  assert.strictEqual(normalized.normalize(), normalized);
  assert.strictEqual(normalized.toString(), rendered[0]);

  // Explicit deterministic helpers agree with the option-based path.
  const explicit = buildDeterministic(mappings, "reverse", { mode: false });
  assert.strictEqual(explicit.toDeterministicString(), rendered[0]);
  assert.deepStrictEqual(explicit.toDeterministicJSON(), JSON.parse(rendered[0]));
};

exports["test canonical sources and names tables are lexicographically sorted"] =
  function (assert) {
    const json = JSON.parse(
      buildDeterministic(richMappings(), "reverse").toString()
    );
    assert.deepStrictEqual(json.sources, [
      "__proto__",
      "a.js",
      "b.js",
      "c/ünïcode.js",
    ]);
    assert.deepStrictEqual(json.names, [
      // UTF-16 code-unit order (the same ordering the library comparator uses
      // via string `<`): empty string, then lowercase letters by first code
      // unit ("alpha" a=97, "toString" t=116, "zeta" z=122), then the
      // non-ASCII "é" (233).
      "",
      "alpha",
      "toString",
      "zeta",
      "é",
    ]);
    // The tables must themselves be order-independent: build from a name/source
    // arrival order that is the reverse of the sorted table.
    const other = JSON.parse(
      buildDeterministic(richMappings(), "shuffle").toString()
    );
    assert.deepStrictEqual(other.sources, json.sources);
    assert.deepStrictEqual(other.names, json.names);
  };

// ---------------------------------------------------------------------------
// Acceptance 3: conflicts, sourceRoot, sourcesContent, empty map, cancellation
// ---------------------------------------------------------------------------

exports["test same-position conflicts are canonical and fully decoded"] =
  async function (assert) {
    const conflicts = [
      {
        generated: { line: 1, column: 0 },
        original: { line: 1, column: 0 },
        source: "a.js",
        name: "first",
      },
      {
        generated: { line: 1, column: 0 },
        original: { line: 2, column: 0 },
        source: "b.js",
        name: "second",
      },
      {
        generated: { line: 1, column: 0 },
        original: { line: 3, column: 0 },
        source: "a.js",
        name: "third",
      },
    ];

    const forward = buildDeterministic(conflicts, "forward");
    const reverse = buildDeterministic(conflicts, "reverse");
    assert.strictEqual(forward.toString(), reverse.toString());

    const raw = JSON.parse(forward.toString());
    const consumer = await new SourceMapConsumer(raw);
    try {
      const decoded = [];
      consumer.eachMapping(function (m) {
        if (m.generatedLine === 1 && m.generatedColumn === 0) {
          decoded.push({
            source: m.source,
            originalLine: m.originalLine,
            name: m.name,
          });
        }
      });
      // All three conflicting mappings survive (no conflict is silently dropped).
      assert.strictEqual(decoded.length, 3);
      const decodedKeys = decoded
        .map(function (d) {
          return d.source + ":" + d.originalLine + ":" + d.name;
        })
        .sort();
      assert.deepStrictEqual(decodedKeys, [
        "/root/a.js:1:first",
        "/root/a.js:3:third",
        "/root/b.js:2:second",
      ]);

      // Point lookups on the conflict position are deterministic for both
      // arrival orders because the bytes (and therefore the consumer state)
      // are identical.
      const consumer2 = await new SourceMapConsumer(
        JSON.parse(reverse.toString())
      );
      try {
        for (const bias of [
          SourceMapConsumer.GREATEST_LOWER_BOUND,
          SourceMapConsumer.LEAST_UPPER_BOUND,
        ]) {
          const a = consumer.originalPositionFor({
            line: 1,
            column: 0,
            bias,
          });
          const b = consumer2.originalPositionFor({
            line: 1,
            column: 0,
            bias,
          });
          assert.deepStrictEqual(b, a);
        }
      } finally {
        consumer2.destroy();
      }
    } finally {
      consumer.destroy();
    }
  };

exports["test sourceRoot and sourcesContent are preserved and aligned"] =
  async function (assert) {
    const mappings = richMappings();
    const json = JSON.parse(
      buildDeterministic(mappings, "shuffle").toString()
    );
    assert.strictEqual(json.version, 3);
    assert.strictEqual(json.file, "bundle.js");
    assert.strictEqual(json.sourceRoot, "/root/");
    assert.ok(Array.isArray(json.sourcesContent));
    assert.strictEqual(json.sourcesContent.length, json.sources.length);

    const consumer = await new SourceMapConsumer(json);
    try {
      assert.strictEqual(consumer.sourceRoot, "/root/");
      assert.strictEqual(
        consumer.sourceContentFor("a.js"),
        "A content\nline two\n"
      );
      assert.strictEqual(consumer.sourceContentFor("b.js"), "B content");
      assert.strictEqual(
        consumer.sourceContentFor("c/ünïcode.js"),
        "C 🎉 content"
      );
      assert.strictEqual(consumer.sourceContentFor("__proto__"), "proto content");
      // Every source has content in this fixture, so no null slots.
      assert.ok(
        json.sourcesContent.every(function (c) {
          return typeof c === "string";
        })
      );
    } finally {
      consumer.destroy();
    }

    // A source without content produces a null aligned slot at the canonical
    // sorted position, exactly like the default generator.
    const g = new SourceMapGenerator({
      file: "x.js",
      sourceRoot: "/r",
      deterministic: true,
    });
    g.addMapping({
      generated: { line: 1, column: 0 },
      original: { line: 1, column: 0 },
      source: "only.js",
    });
    const out = g.toJSON();
    assert.ok(!("sourcesContent" in out)); // nothing was set
    g.setSourceContent("only.js", "body");
    const withContent = g.toJSON();
    assert.deepStrictEqual(withContent.sources, ["only.js"]);
    assert.deepStrictEqual(withContent.sourcesContent, ["body"]);
  };

exports["test empty map in deterministic mode"] = function (assert) {
  const empty = new SourceMapGenerator({ deterministic: true });
  assert.strictEqual(
    empty.toString(),
    JSON.stringify({ version: 3, sources: [], names: [], mappings: "" })
  );
  assert.deepStrictEqual(empty.toJSON(), {
    version: 3,
    sources: [],
    names: [],
    mappings: "",
  });

  const withMeta = new SourceMapGenerator({
    file: "empty.js",
    sourceRoot: "",
    deterministic: true,
  });
  assert.strictEqual(
    withMeta.toString(),
    JSON.stringify({
      version: 3,
      sources: [],
      names: [],
      mappings: "",
      file: "empty.js",
      sourceRoot: "",
    })
  );

  // An empty deterministic map decodes as an empty mapping set.
  return new SourceMapConsumer(JSON.parse(empty.toString())).then(
    function (consumer) {
      let count = 0;
      consumer.eachMapping(function () {
        count++;
      });
      assert.strictEqual(count, 0);
      consumer.destroy();
    }
  );
};

exports["test decoded mapping set matches the original mathematical set"] =
  async function (assert) {
    const mappings = richMappings();
    const raw = JSON.parse(
      buildDeterministic(mappings, "reverse", { repeats: 2 }).toString()
    );
    const detSet = await decodedTupleSet(raw);
    const rawUnique = new Set(mappings.map(rawTupleKey));
    assert.strictEqual(detSet.size, rawUnique.size);

    // The default generator fed a permutation decodes to the same set. Both
    // consumers resolve sourceRoot identically and expose flat records, so
    // their tuple-key sets must be exactly equal (order-independent semantics).
    const legacy = new SourceMapGenerator({
      file: "bundle.js",
      sourceRoot: "/root/",
    });
    permute(mappings, "shuffle").forEach(function (m) {
      legacy.addMapping(m);
    });
    const legacySet = await decodedTupleSet(legacy.toJSON());
    assert.strictEqual(legacySet.size, detSet.size);
    detSet.forEach(function (key) {
      assert.ok(legacySet.has(key), "legacy map missing mapping: " + key);
    });
    legacySet.forEach(function (key) {
      assert.ok(detSet.has(key), "deterministic map extra mapping: " + key);
    });
  };

exports["test fromSourceMap output can be canonicalized deterministically"] =
  async function (assert) {
    const consumer = await new SourceMapConsumer(util.testMapWithSourcesContent);
    let originalCount = 0;
    consumer.eachMapping(function () {
      originalCount++;
    });
    try {
      const generator = SourceMapGenerator.fromSourceMap(consumer);
      consumer.destroy();

      const canonical = generator.toJSON({ deterministic: true });
      assert.ok(canonical.mappings.length > 0);
      // Canonical tables are sorted and the map round-trips through a consumer.
      assert.deepStrictEqual(
        canonical.sources,
        canonical.sources.slice().sort()
      );
      assert.deepStrictEqual(canonical.names, canonical.names.slice().sort());

      const again = await new SourceMapConsumer(canonical);
      try {
        let canonicalCount = 0;
        again.eachMapping(function () {
          canonicalCount++;
        });
        assert.strictEqual(canonicalCount, originalCount);
      } finally {
        again.destroy();
      }
    } catch (e) {
      consumer.destroy();
      throw e;
    }
  };

// ---------------------------------------------------------------------------
// Engine internals and parity
// ---------------------------------------------------------------------------

exports[
  "test fast canonical serializer is byte-identical to the standard serializer"
] = function (assert) {
  const rnd = mulberry32(0x999);
  for (let caseIndex = 0; caseIndex < 24; caseIndex++) {
    const generator = new SourceMapGenerator({
      file: "fuzz.js",
      sourceRoot: caseIndex % 2 ? "/root" : null,
    });
    const sourceCount = 1 + Math.floor(rnd() * 6);
    const nameCount = Math.floor(rnd() * 6);
    const total = 200 + Math.floor(rnd() * 800);
    for (let i = 0; i < total; i++) {
      const hasSource = rnd() < 0.85;
      const mapping = {
        generated: {
          line: 1 + Math.floor(rnd() * 12),
          column: Math.floor(rnd() * 80),
        },
      };
      if (hasSource) {
        mapping.original = {
          line: 1 + Math.floor(rnd() * 40),
          column: Math.floor(rnd() * 60),
        };
        mapping.source = "src-" + Math.floor(rnd() * sourceCount) + ".js";
        if (rnd() < 0.5) {
          mapping.name = "name-" + Math.floor(rnd() * nameCount);
        }
      }
      generator.addMapping(mapping);
    }
    generator.normalize();
    const fast = deterministic.serializeCanonicalMappings(generator);
    const standard = generator._serializeMappings();
    assert.strictEqual(
      fast,
      standard,
      "case " + caseIndex + " encoder parity mismatch"
    );
  }
};

exports["test canonical comparator agrees with the library comparator"] =
  function (assert) {
    const rnd = mulberry32(0x4242);
    const sources = ["a.js", "b.js", "c.js", "ä.js", "__proto__"];
    const names = ["alpha", "zeta", "", "é"];
    function makeRecord() {
      const record = {
        generatedLine: 1 + Math.floor(rnd() * 20),
        generatedColumn: Math.floor(rnd() * 30),
        originalLine: 1 + Math.floor(rnd() * 50),
        originalColumn: Math.floor(rnd() * 40),
        source: sources[Math.floor(rnd() * sources.length)],
        name: rnd() < 0.4 ? names[Math.floor(rnd() * names.length)] : null,
      };
      if (rnd() < 0.15) {
        // Sourceless segment shape.
        record.source = null;
        record.name = null;
        record.originalLine = null;
        record.originalColumn = null;
      }
      return record;
    }
    const records = Array.from({ length: 20000 }, makeRecord);
    const mine = records.slice().sort(deterministic.compareCanonicalMappings);
    const lib = records
      .slice()
      .sort(libUtil.compareByGeneratedPositionsInflated);
    for (let i = 0; i < records.length; i++) {
      assert.ok(mine[i] === lib[i], "sort order differs at index " + i);
    }
  };

exports["test module entry points and aliases are wired"] = function (assert) {
  assert.strictEqual(typeof normalizeMappings, "function");
  assert.strictEqual(
    deterministicApi.canonicalizeGenerator,
    deterministic.canonicalizeGenerator
  );
  const alias1 = require("../lib/normalize-mappings");
  const alias2 = require("../lib/deterministic-mappings");
  assert.strictEqual(alias1.normalizeMappings, deterministic.normalizeMappings);
  assert.strictEqual(
    alias2.serializeCanonicalMappings,
    deterministic.serializeCanonicalMappings
  );
  assert.ok(
    DeterministicNormalizationAbortError.prototype instanceof Error
  );
  const error = new DeterministicNormalizationAbortError();
  assert.strictEqual(error.name, "AbortError");
  assert.strictEqual(
    error.code,
    deterministic.DeterministicNormalizationErrorCode.ABORTED
  );
  assert.strictEqual(error.aborted, true);
};

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

exports["test cancellation throws AbortError-shaped errors synchronously"] =
  function (assert) {
    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;

    assert.throws(
      function () {
        new SourceMapGenerator({ deterministic: true }).normalize({
          signal,
        });
      },
      function (error) {
        return (
          error.name === "AbortError" &&
          error.code ===
            deterministic.DeterministicNormalizationErrorCode.ABORTED
        );
      }
    );

    const generator = buildDeterministic(richMappings(), "forward");
    assert.throws(
      function () {
        generator.toJSON({ signal });
      },
      /AbortError/
    );

    assert.throws(
      function () {
        normalizeMappings(richMappings(), { signal });
      },
      /AbortError/
    );

    // A duck-typed signal works too.
    assert.throws(
      function () {
        deterministic.canonicalizeGenerator(
          new SourceMapGenerator(),
          { signal: { aborted: true } }
        );
      },
      /AbortError/
    );
  };

exports["test async normalization rejects when cancelled"] = async function (
  assert
) {
  // Pre-aborted signal: immediate deterministic rejection.
  const preAborted = new AbortController();
  preAborted.abort();
  const g0 = buildDeterministic(richMappings(), "forward");
  await assertModule.rejects(
    g0.normalizeAsync({ signal: preAborted.signal }),
    function (error) {
      return error.name === "AbortError";
    }
  );

  // Mid-flight cancellation at chunk checkpoints.
  const count = 60000;
  const generator = new SourceMapGenerator({ deterministic: true });
  for (let i = 0; i < count; i++) {
    generator.addMapping({
      generated: { line: (i % 5000) + 1, column: i % 1000 },
      original: { line: (i % 4000) + 1, column: i % 900 },
      source: "s" + (i % 10) + ".js",
      name: "n" + (i % 50),
    });
  }
  const controller = new AbortController();
  const promise = generator.normalizeAsync({
    signal: controller.signal,
    chunkSize: 2000,
  });
  // Let the async pipeline reach its first chunk checkpoint, then cancel.
  await new Promise(function (resolve) {
    setImmediate(resolve);
  });
  controller.abort();
  await assertModule.rejects(promise, function (error) {
    return error.name === "AbortError";
  });

  // The async serializer also honours an already-aborted signal.
  const aborted = new AbortController();
  aborted.abort();
  await assertModule.rejects(
    deterministic.serializeCanonicalMappingsAsync(
      buildDeterministic(richMappings(), "forward"),
      { signal: aborted.signal }
    ),
    /AbortError/
  );
};

// ---------------------------------------------------------------------------
// Scale / performance
// ---------------------------------------------------------------------------

exports["test normalization of a large mapping set is fast and in-place"] =
  function (assert) {
    const count = 200000;
    const generator = new SourceMapGenerator({ deterministic: true });
    for (let i = count - 1; i >= 0; i--) {
      // Reverse arrival over unique generated positions (20 lines x 10000
      // columns) so the sort has real work and nothing is deduplicated.
      generator.addMapping({
        generated: {
          line: 1 + Math.floor(i / 10000),
          column: i % 10000,
        },
        original: {
          line: 1 + ((i * 13) % 5000),
          column: (i * 3) % 1000,
        },
        source: "src-" + (i % 8) + ".js",
        name: i % 2 === 0 ? "name-" + ((i / 2) % 24) : null,
      });
    }
    const start = performance.now();
    const returned = generator.normalize();
    const elapsed = performance.now() - start;
    assert.strictEqual(returned, generator);
    assert.strictEqual(generator._mappings._array.length, count);
    assert.ok(
      elapsed < 1500,
      "200k normalization took " + elapsed.toFixed(0) + "ms"
    );
    // The canonical tables stay small and sorted.
    assert.strictEqual(generator._sources.size(), 8);
    assert.strictEqual(generator._names.size(), 24);
  };

// Hash-derived fields for the 5M budget run: the same near-uniform, realistic
// workload used by the standalone scale benchmark (few sources/names, thousands
// of generated lines, random original coordinates).
function scaleFields(i) {
  let z = (i + 0x9e3779b97f4a7c15) | 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  z ^= z >>> 16;
  const r = (z >>> 0) / 4294967296;
  const r2 = (Math.imul(i ^ 0xdeadbeef, 0x27d4eb2d) >>> 0) / 4294967296;
  const r3 = (Math.imul(i ^ 0x1234567, 0x165667b1) >>> 0) / 4294967296;
  return {
    line: 1 + Math.floor(r * 4000),
    col: Math.floor(r2 * 2000),
    origLine: 1 + Math.floor(r3 * 5000),
    origCol: Math.floor(r * 1000),
    si: Math.floor(r2 * 8),
    ni: Math.floor(r3 * 24),
    named: r < 0.5,
  };
}

// The full 5,000,000-mapping budget is exercised by the benchmark script and
// can be enabled here with DET_PERF=1 (used by maintainers / the acceptance
// harness). It asserts the 2 second normalization budget and the 128 MiB extra
// memory bound.
if (process.env.DET_PERF === "1") {
  exports["test acceptance budget: 5M mappings normalize under 2s / 128MiB"] =
    function (assert) {
      const count = 5000000;
      const generator = new SourceMapGenerator({ deterministic: true });
      for (let i = count - 1; i >= 0; i--) {
        const f = scaleFields(i);
        generator.addMapping({
          generated: { line: f.line, column: f.col },
          original: { line: f.origLine, column: f.origCol },
          source: "src-" + f.si + ".js",
          ...(f.named ? { name: "name-" + f.ni } : null),
        });
      }
      if (global.gc) {
        global.gc();
      }
      const heapBefore = process.memoryUsage().heapUsed;
      const start = performance.now();
      generator.normalize();
      const elapsed = performance.now() - start;
      if (global.gc) {
        global.gc();
      }
      const heapAfter = process.memoryUsage().heapUsed;
      const extraMiB = (heapAfter - heapBefore) / (1024 * 1024);
      console.log(
        "[det-perf] 5M normalize ms=" +
          elapsed.toFixed(0) +
          " heapDeltaMiB=" +
          extraMiB.toFixed(1)
      );
      // Normalization collapses exact-duplicate tuples, so the unique count is
      // at most the added count (the hash workload has a few collisions).
      assert.ok(generator._mappings._array.length <= count);
      assert.ok(
        generator._mappings._array.length >= count - 10000,
        "unexpectedly many duplicates collapsed"
      );
      assert.ok(elapsed < 2000, "normalize took " + elapsed.toFixed(0) + "ms");
      assert.ok(extraMiB <= 128, "extra heap " + extraMiB.toFixed(1) + " MiB");
      // And the canonical map actually serializes.
      const json = generator.toJSON();
      assert.ok(json.mappings.length > 30000000);
      assert.strictEqual(json.sources.length, 8);
      assert.strictEqual(json.names.length, 24);
    };
}

// Allow running this file directly: `node test/test-deterministic-generator.js`.
if (require.main === module) {
  const runnerAssert = require("assert");
  (async function () {
    let passed = 0;
    let failed = 0;
    const keys = Object.keys(exports).filter(function (key) {
      return /^test/.test(key);
    });
    for (const key of keys) {
      try {
        await exports[key](runnerAssert);
        passed++;
        console.log("PASS " + key);
      } catch (error) {
        failed++;
        console.error("FAIL " + key);
        console.error(error && error.stack ? error.stack : error);
      }
    }
    console.log(
      "\n" +
        passed +
        " / " +
        (passed + failed) +
        " deterministic-generator tests passed."
    );
    process.exit(failed ? 1 : 0);
  })();
}
