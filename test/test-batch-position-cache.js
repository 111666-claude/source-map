/* -*- Mode: js; js-indent-level: 2; -*- */
/*
 * Copyright 2011 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */

const {
  BatchPositionCache,
  MAX_CAPACITY,
} = require("../lib/batch-position-cache");

// Field layout used by the tests: [found, source, originalLine,
// originalColumn, name].
function writeEntry(aCache, aLine, aColumn, aBias, aFields) {
  aCache.set(
    aLine,
    aColumn,
    aBias,
    aFields[0],
    aFields[1],
    aFields[2],
    aFields[3],
    aFields[4]
  );
}

function expectEntry(assert, aCache, aLine, aColumn, aBias, aFields) {
  const slot = aCache.find(aLine, aColumn, aBias);
  assert.ok(
    slot !== -1,
    "expected a cache slot for " + [aLine, aColumn, aBias]
  );
  assert.equal(aCache.isMapping(slot), aFields[0]);
  assert.equal(aCache.sourceAt(slot), aFields[1]);
  assert.equal(aCache.originalLineAt(slot), aFields[2]);
  assert.equal(aCache.originalColumnAt(slot), aFields[3]);
  assert.equal(aCache.nameAt(slot), aFields[4]);
}

exports["test misses return -1 before anything is inserted"] = function (
  assert
) {
  const cache = new BatchPositionCache();
  assert.equal(cache.find(1, 0, 1), -1);
  assert.equal(cache.find(100, 200, 2), -1);
};

exports["test round-trips packed entries across biases"] = function (assert) {
  const cache = new BatchPositionCache();
  writeEntry(cache, 1, 0, 1, [true, 0, 1, 0, -1]);
  writeEntry(cache, 1, 0, 2, [true, 0, 2, 0, 3]);
  writeEntry(cache, 300, 4096, 1, [true, 7, 12, 4097, 9]);

  expectEntry(assert, cache, 1, 0, 1, [true, 0, 1, 0, -1]);
  expectEntry(assert, cache, 1, 0, 2, [true, 0, 2, 0, 3]);
  expectEntry(assert, cache, 300, 4096, 1, [true, 7, 12, 4097, 9]);

  // The two biases for the same position are distinct keys.
  assert.notEqual(cache.find(1, 0, 1), cache.find(1, 0, 2));
};

exports["test no-mapping and sourceless mapping use distinct flags"] =
  function (assert) {
    const cache = new BatchPositionCache();
    // A lookup that found nothing: not a mapping, all indices -1.
    writeEntry(cache, 5, 5, 1, [false, -1, -1, -1, -1]);
    // A real but sourceless mapping: a mapping whose source index is -1.
    writeEntry(cache, 5, 6, 1, [true, -1, 9, 2, -1]);

    expectEntry(assert, cache, 5, 5, 1, [false, -1, -1, -1, -1]);
    expectEntry(assert, cache, 5, 6, 1, [true, -1, 9, 2, -1]);
  };

exports["test packed and overflow entries never alias"] = function (assert) {
  const cache = new BatchPositionCache();
  // Inside the packed range.
  writeEntry(cache, 100, 100, 1, [true, 1, 1, 1, 1]);
  // Beyond both packed coordinate limits: must land in the overflow table.
  writeEntry(cache, 99999999999999999, 999999999999999, 1, [true, 2, 3, 4, 5]);
  // Beyond the column limit only.
  writeEntry(cache, 10, 70000, 1, [true, 6, 7, 8, 9]);
  // At the maximum safe integer.
  writeEntry(cache, 9007199254740991, 9007199254740990, 2, [
    false,
    -1,
    -1,
    -1,
    -1,
  ]);

  expectEntry(assert, cache, 100, 100, 1, [true, 1, 1, 1, 1]);
  expectEntry(assert, cache, 99999999999999999, 999999999999999, 1, [
    true,
    2,
    3,
    4,
    5,
  ]);
  expectEntry(assert, cache, 10, 70000, 1, [true, 6, 7, 8, 9]);
  expectEntry(assert, cache, 9007199254740991, 9007199254740990, 2, [
    false,
    -1,
    -1,
    -1,
    -1,
  ]);
};

exports["test entries survive resizes"] = function (assert) {
  const cache = new BatchPositionCache();
  const count = 20000; // forces several growth steps
  for (let i = 1; i <= count; i++) {
    writeEntry(cache, (i % 300) + 1, (i % 50000) + 1, (i % 2) + 1, [
      true,
      i % 11,
      i,
      i + 1,
      i % 7,
    ]);
  }

  assert.ok(cache._capacity >= count);
  for (let i = 1; i <= count; i++) {
    expectEntry(assert, cache, (i % 300) + 1, (i % 50000) + 1, (i % 2) + 1, [
      true,
      i % 11,
      i,
      i + 1,
      i % 7,
    ]);
  }
};

exports["test the table saturates instead of growing past the maximum"] =
  function (assert) {
    const cache = new BatchPositionCache();
    // Insert more distinct keys than the maximum number of cached entries. Keep
    // both coordinates inside the packed range and make every (line, column)
    // pair unique.
    const inserted = MAX_CAPACITY + 1000;
    for (let i = 0; i < inserted; i++) {
      writeEntry(cache, (i % 7000) + 1, Math.floor(i / 7000) + 1, 1, [
        true,
        i % 5,
        i,
        i,
        -1,
      ]);
    }

    assert.equal(cache._capacity, MAX_CAPACITY);
    // At 75% load the table stops accepting new entries but never overflows;
    // lookups for keys beyond the limit simply miss and stay correct.
    assert.equal(cache._count, (MAX_CAPACITY * 3) / 4);

    // An earlier entry remains readable; lookups still terminate and stay valid.
    expectEntry(assert, cache, 1, 1, 1, [true, 0, 0, 0, -1]);
  };

exports["test overflow slots read through the same value accessors"] =
  function (assert) {
    const cache = new BatchPositionCache();
    writeEntry(cache, 123456789, 123456789, 2, [true, 42, 7, 8, 13]);
    const slot = cache.find(123456789, 123456789, 2);
    // Overflow slots are encoded as negative indices and still resolve.
    assert.ok(slot < 0);
    assert.equal(cache.isMapping(slot), true);
    assert.equal(cache.sourceAt(slot), 42);
    assert.equal(cache.originalLineAt(slot), 7);
    assert.equal(cache.nameAt(slot), 13);
  };

exports["test overflow entries stay correct after the table resizes"] =
  function (assert) {
    const cache = new BatchPositionCache();
    // Insert an extreme (overflow) entry first, then enough packed entries to
    // force several resizes, so the overflow entry's main-table slot moves.
    writeEntry(cache, 99999999999, 88888888888, 1, [true, 31, 17, 19, 23]);

    for (let i = 1; i <= 20000; i++) {
      writeEntry(cache, (i % 300) + 1, (i % 50000) + 1, (i % 2) + 1, [
        true,
        i % 9,
        i,
        i + 2,
        -1,
      ]);
    }

    assert.ok(cache._capacity > 1024, "the table should have resized");
    expectEntry(assert, cache, 99999999999, 88888888888, 1, [
      true,
      31,
      17,
      19,
      23,
    ]);

    // A second overflow entry inserted after resizing still works.
    writeEntry(cache, 77777777777, 66666666666, 2, [false, -1, -1, -1, -1]);
    expectEntry(assert, cache, 77777777777, 66666666666, 2, [
      false,
      -1,
      -1,
      -1,
      -1,
    ]);
  };
