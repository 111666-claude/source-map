/* -*- Mode: js; js-indent-level: 2; -*- */
/*
 * Copyright 2011 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */

const util = require("./util");
const {
  SourceMapConsumer,
  BasicSourceMapConsumer,
  IndexedSourceMapConsumer,
} = require("../lib/source-map-consumer");

const GLB = SourceMapConsumer.GREATEST_LOWER_BOUND;
const LUB = SourceMapConsumer.LEAST_UPPER_BOUND;

// Positions that exercise exact hits, in-between columns (where bias matters),
// columns past the last mapping, and lines without any mappings.
const QUERY_POSITIONS = [
  { line: 1, column: 0 },
  { line: 1, column: 1 },
  { line: 1, column: 4 },
  { line: 1, column: 5 },
  { line: 1, column: 16 },
  { line: 1, column: 17 },
  { line: 1, column: 18 },
  { line: 1, column: 26 },
  { line: 1, column: 28 },
  { line: 1, column: 33 },
  { line: 1, column: 100000 },
  { line: 2, column: 0 },
  { line: 2, column: 6 },
  { line: 2, column: 12 },
  { line: 2, column: 999999 },
  { line: 3, column: 0 },
  { line: 3, column: 42 },
];

const BIASES = [undefined, null, GLB, LUB];

function buildQueries(aPositions, aBiases) {
  const queries = [];
  for (const position of aPositions) {
    for (const bias of aBiases) {
      const query = { line: position.line, column: position.column };
      if (bias !== undefined) {
        query.bias = bias;
      }
      queries.push(query);
    }
  }
  return queries;
}

function shuffled(aArray) {
  const out = aArray.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function* asGenerator(aIterable) {
  for (const item of aIterable) {
    yield item;
  }
}

async function makeConsumer(aMap) {
  return new SourceMapConsumer(aMap);
}

exports["test batch results match the one-at-a-time API for a basic map"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    const queries = shuffled(buildQueries(QUERY_POSITIONS, BIASES));

    const expected = queries.map(q => consumer.originalPositionFor(q));
    const actual = Array.from(consumer.originalPositionsFor(queries));

    assert.deepEqual(actual, expected);
    consumer.destroy();
  };

exports["test batch results match for an indexed map across sections"] =
  async function (assert) {
    const consumer = await makeConsumer(util.indexedTestMap);
    assert.ok(consumer instanceof IndexedSourceMapConsumer);

    const queries = shuffled(buildQueries(QUERY_POSITIONS, BIASES));
    const expected = queries.map(q => consumer.originalPositionFor(q));
    const actual = Array.from(consumer.originalPositionsFor(queries));

    assert.deepEqual(actual, expected);
    consumer.destroy();
  };

exports["test batch results match for an indexed map with a column offset"] =
  async function (assert) {
    const consumer = await makeConsumer(util.indexedTestMapColumnOffset);
    const queries = shuffled(buildQueries(QUERY_POSITIONS, BIASES));

    const expected = queries.map(q => consumer.originalPositionFor(q));
    const actual = Array.from(consumer.originalPositionsFor(queries));

    assert.deepEqual(actual, expected);
    consumer.destroy();
  };

exports["test GLB and LUB bias semantics are preserved"] = async function (
  assert
) {
  const consumer = await makeConsumer(util.testMap);
  // Columns 16 and 17 are between the mappings at columns 5..17 and the one
  // at 18, so the two biases must resolve differently.
  const boundaryPositions = [
    { line: 1, column: 16 },
    { line: 1, column: 17 },
    { line: 1, column: 26 },
    { line: 2, column: 6 },
  ];

  for (const position of boundaryPositions) {
    const glbResult = consumer.originalPositionFor({
      ...position,
      bias: GLB,
    });
    const lubResult = consumer.originalPositionFor({
      ...position,
      bias: LUB,
    });
    assert.notDeepEqual(
      glbResult,
      lubResult,
      "expected the biases to resolve differently at " +
        JSON.stringify(position)
    );

    const [batchGlb, batchLub] = Array.from(
      consumer.originalPositionsFor([
        { ...position, bias: GLB },
        { ...position, bias: LUB },
      ])
    );
    assert.deepEqual(batchGlb, glbResult);
    assert.deepEqual(batchLub, lubResult);
  }
  consumer.destroy();
};

exports["test missing mappings yield the all-null result"] = async function (
  assert
) {
  const consumer = await makeConsumer(util.testMapEmptyMappings);
  const actual = Array.from(
    consumer.originalPositionsFor([
      { line: 1, column: 0 },
      { line: 2, column: 10, bias: LUB },
    ])
  );

  assert.deepEqual(actual, [
    { source: null, line: null, column: null, name: null },
    { source: null, line: null, column: null, name: null },
  ]);
  consumer.destroy();
};

exports["test sourceless mappings round-trip through the batch cache"] =
  async function (assert) {
    const consumer = await makeConsumer(util.mapWithSourcelessMapping);
    const queries = [
      // Column 0 is a regular mapping; column 1 is a real but sourceless
      // mapping that the one-at-a-time API reports as an all-null result.
      { line: 1, column: 0 },
      { line: 1, column: 1 },
      { line: 1, column: 1 }, // duplicate sourceless hit, served from cache
      { line: 1, column: 2 },
    ];

    const expected = queries.map(q => consumer.originalPositionFor(q));
    const actual = Array.from(consumer.originalPositionsFor(queries));

    assert.deepEqual(actual, expected);
    assert.strictEqual(actual[0].source, "example.js");
    assert.strictEqual(actual[1].line, null);
    assert.strictEqual(actual[1].source, null);
    // The sourceless mapping is cached as a real mapping (distinct flag from
    // the "no mapping found" all-null case).
    assert.equal(consumer._batchPositionCache._count, 3);
    consumer.destroy();
  };

exports["test duplicate positions return identical results in any order"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    const base = buildQueries(QUERY_POSITIONS, [GLB, LUB]);
    const queries = shuffled(base)
      .concat(shuffled(base))
      .concat(base.slice(0, 8));

    const expected = queries.map(q => consumer.originalPositionFor(q));
    const actual = Array.from(consumer.originalPositionsFor(queries));

    assert.deepEqual(actual, expected);
    consumer.destroy();
  };

exports["test a generator input is consumed lazily and results stream"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    let produced = 0;
    function* input() {
      for (let i = 0; i < 5; i++) {
        produced++;
        yield { line: 1, column: i + 1 };
      }
    }

    const iterator = consumer.originalPositionsFor(input());
    // Nothing is pulled before the first next() call.
    assert.equal(produced, 0);

    const first = iterator.next();
    assert.equal(produced, 1);
    assert.equal(first.done, false);
    assert.deepEqual(
      first.value,
      consumer.originalPositionFor({ line: 1, column: 1 })
    );

    const rest = Array.from(iterator);
    assert.equal(rest.length, 4);
    assert.equal(produced, 5);
    consumer.destroy();
  };

exports["test iteration can be cancelled partway without buffering results"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    let produced = 0;
    function* input() {
      while (true) {
        produced++;
        yield { line: 1, column: produced };
      }
    }

    const iterator = consumer.originalPositionsFor(input());
    const seen = [];
    for (let i = 0; i < 3; i++) {
      seen.push(iterator.next().value);
    }
    // Cancelling (dropping the iterator) must stop pulling from the input.
    const producedAtCancel = produced;
    iterator.return();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(produced, producedAtCancel);
    assert.equal(seen.length, 3);
    consumer.destroy();
  };

exports["test the cache is shared across batch calls on one consumer"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    const query = { line: 1, column: 18, bias: GLB };

    const first = Array.from(consumer.originalPositionsFor([query]))[0];
    assert.ok(consumer._batchPositionCache, "cache was created lazily");
    const cachedBefore = consumer._batchPositionCache._count;

    const second = Array.from(consumer.originalPositionsFor([query]))[0];
    assert.deepEqual(second, first);
    assert.equal(
      consumer._batchPositionCache._count,
      cachedBefore,
      "repeated lookup is served from the cache"
    );
    consumer.destroy();
  };

exports["test destroying the consumer drops the query cache"] = async function (
  assert
) {
  const consumer = await makeConsumer(util.testMap);
  Array.from(
    consumer.originalPositionsFor(buildQueries(QUERY_POSITIONS, [GLB, LUB]))
  );
  assert.ok(consumer._batchPositionCache);

  consumer.destroy();
  assert.strictEqual(consumer._batchPositionCache, null);

  // The indexed consumer's destroy must clear its leaf caches as well.
  const indexed = await makeConsumer(util.indexedTestMap);
  Array.from(
    indexed.originalPositionsFor(buildQueries(QUERY_POSITIONS, [GLB, LUB]))
  );
  indexed.destroy();
  for (const section of indexed._sections) {
    assert.strictEqual(section.consumer._batchPositionCache, null);
  }
};

exports[
  "test invalid line and column raise the same errors as the single API"
] = async function (assert) {
  const consumer = await makeConsumer(util.testMap);

  function expectSameError(aQuery) {
    let singleError;
    try {
      consumer.originalPositionFor(aQuery);
    } catch (e) {
      singleError = e.message;
    }
    assert.ok(singleError, "single API should throw");

    let batchError;
    try {
      Array.from(consumer.originalPositionsFor([aQuery]));
    } catch (e) {
      batchError = e.message;
    }
    assert.equal(batchError, singleError);
  }

  expectSameError({ line: 0, column: 0 });
  expectSameError({ line: -3, column: 0 });
  expectSameError({ line: 1, column: -1 });
  consumer.destroy();
};

exports["test errors surface lazily at the offending element"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    const iterator = consumer.originalPositionsFor([
      { line: 1, column: 0 },
      { line: 0, column: 0 },
    ]);

    assert.equal(iterator.next().done, false);
    assert.throws(() => iterator.next(), /Line numbers must be >= 1/);
    consumer.destroy();
  };

exports["test extreme line and column values do not alias cache entries"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    const queries = [
      { line: 99999999999999999, column: 999999999999999 },
      { line: 9007199254740991, column: 9007199254740990 },
      { line: 9007199254740991, column: 9007199254740990, bias: LUB },
      { line: 2, column: 1 },
    ];

    const expected = queries.map(q => consumer.originalPositionFor(q));
    const actual = Array.from(
      consumer.originalPositionsFor(asGenerator(queries))
    );

    assert.deepEqual(actual, expected);
    consumer.destroy();
  };

exports["test the returned object is a consumable iterator, not an array"] =
  async function (assert) {
    const consumer = await makeConsumer(util.testMap);
    const iterator = consumer.originalPositionsFor([{ line: 1, column: 0 }]);

    assert.equal(typeof iterator.next, "function");
    assert.equal(typeof iterator[Symbol.iterator], "function");
    assert.equal(iterator[Symbol.iterator](), iterator);
    assert.ok(!Array.isArray(iterator));
    consumer.destroy();
  };

exports["test batch API is exposed on both consumer kinds"] = async function (
  assert
) {
  const basic = await makeConsumer(util.testMap);
  assert.ok(basic instanceof BasicSourceMapConsumer);
  assert.equal(typeof basic.originalPositionsFor, "function");
  basic.destroy();

  const indexed = await makeConsumer(util.indexedTestMap);
  assert.ok(indexed instanceof IndexedSourceMapConsumer);
  assert.equal(typeof indexed.originalPositionsFor, "function");
  indexed.destroy();
};
