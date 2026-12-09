/* -*- Mode: js; js-indent-level: 2; -*- */
/*
 * Copyright 2011 Mozilla Foundation and contributors
 * Licensed under the New BSD license. See LICENSE or:
 * http://opensource.org/licenses/BSD-3-Clause
 */

/**
 * A bounded, allocation-light cache of `originalPositionFor` lookups for a
 * single consumer. Everything is stored in TypedArrays rather than in JS
 * objects, so a fully-grown cache (including a resize in flight) stays well
 * under the library's per-consumer memory budget.
 *
 * Keys are (generated line, generated column, bias) triples. Real source maps
 * keep both coordinates well inside 21 bits and the bias is a tiny constant
 * (1 or 2), so the common case packs all three into a single 30-bit key in one
 * Uint32Array: a single integer comparison per probe instead of two Float64
 * comparisons. Positions outside the 21-bit range are rare, but they must not
 * alias, so they are kept in a small separate Float64 overflow table.
 *
 * Values are the raw fields returned by the wasm lookup, encoded as indices
 * into the consumer's source/name arrays (-1 when absent). A separate flags
 * table distinguishes "no mapping found" from a real mapping that simply has
 * no source.
 *
 * The read path is deliberately slot-based: `find` returns an integer slot,
 * and the `*At` accessors read the tables directly. Cache hits therefore
 * allocate nothing; only the caller's inflated result object is created.
 *
 * When the maximum capacity is reached, new entries are simply not cached;
 * existing entries stay valid and lookups remain correct.
 */

const INITIAL_CAPACITY = 1024;
const MAX_CAPACITY = 1 << 18; // 262144 slots
// At 75% load the average linear-probe run stays near ~2 while maximizing the
// number of distinct positions cached; entries that no longer fit simply stay
// uncached (they remain correct, just slower), which beats a sparser table
// that pushes more queries through the wasm lookup.
const LOAD_FACTOR_NUMERATOR = 3;
const LOAD_FACTOR_DENOMINATOR = 4;

// Packed-key layout (30 bits): 13 line bits | 16 column bits | 1 bias bit.
// Minified bundles have very long lines (columns well into the thousands),
// while line counts stay modest, so the column field gets the wider share.
const COLUMN_BITS = 16;
const BIAS_BITS = 1;
const MAX_PACKED_LINE = (1 << 13) - 1; // 8191
const MAX_PACKED_COLUMN = (1 << 16) - 1; // 65535

// Values for the flags table. A freshly allocated (empty) slot is 0, matching
// the Uint8Array default and the zero key in the key table.
const FLAG_NO_MAPPING = 1; // Lookup found no mapping (the all-null result).
const FLAG_MAPPING = 2; // Lookup found a mapping; value tables are valid.

// A handful of extreme-position overflow entries is plenty; they are expected
// to be virtually non-existent in real bundles.
const OVERFLOW_CAPACITY = 64;

class BatchPositionCache {
  constructor() {
    this._capacity = INITIAL_CAPACITY;
    this._mask = this._capacity - 1;
    this._count = 0;
    this._allocateTables();

    this._overflowCount = 0;
    this._overflowLineBiasKeys = new Float64Array(OVERFLOW_CAPACITY);
    this._overflowColumnKeys = new Float64Array(OVERFLOW_CAPACITY);
  }

  _allocateTables() {
    const capacity = this._capacity;
    // keys (4) + flags (1) + four Int32 value tables (16) = 21 bytes/slot,
    // ~5.5 MiB at maximum capacity.
    this._keys = new Uint32Array(capacity);
    this._flags = new Uint8Array(capacity);
    this._sources = new Int32Array(capacity);
    this._originalLines = new Int32Array(capacity);
    this._originalColumns = new Int32Array(capacity);
    this._names = new Int32Array(capacity);
  }

  static _packKey(aLine, aColumn, aBias) {
    // bias is 1 or 2; subtract 1 so it fits a single bit. Never zero, since a
    // positive line contributes at least 1 << 9, and zero marks empty slots.
    return (
      (aLine << (COLUMN_BITS + BIAS_BITS)) |
      (aColumn << BIAS_BITS) |
      (aBias - 1)
    );
  }

  static _hash(aKey) {
    let h = Math.imul(aKey, 0x9e3779b9);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h ^= h >>> 13;
    return h >>> 0;
  }

  static _isPackable(aLine, aColumn) {
    return (
      aLine <= MAX_PACKED_LINE &&
      aLine >= 0 &&
      aColumn <= MAX_PACKED_COLUMN &&
      aColumn >= 0
    );
  }

  /**
   * Find the slot occupied by `(aLine, aColumn, aBias)`, or -1 when the key
   * is not cached. Allocates nothing.
   */
  find(aLine, aColumn, aBias) {
    // Fast path: pack without the explicit range checks first. Packed keys
    // only collide with other packed keys, so a hit here is unambiguous; the
    // overflow table is consulted only when the packed probe misses.
    if (aLine >= 0 && aColumn >= 0 && aLine <= MAX_PACKED_LINE) {
      const key = BatchPositionCache._packKey(aLine, aColumn, aBias);
      const mask = this._mask;
      const keys = this._keys;
      let index = BatchPositionCache._hash(key) & mask;

      while (true) {
        const stored = keys[index];
        if (stored === key) {
          return index;
        }
        if (stored === 0) {
          break;
        }
        index = (index + 1) & mask;
      }

      // A packable key that was never inserted is simply a cache miss; only
      // positions outside the packed range can live in the overflow table.
      if (aColumn <= MAX_PACKED_COLUMN) {
        return -1;
      }
    }

    return this._findOverflow(aLine, aColumn, aBias);
  }

  _findOverflow(aLine, aColumn, aBias) {
    const lineBiasKey = aLine * 4 + aBias + 1;
    const columnKey = aColumn + 1;
    for (let i = 0; i < this._overflowCount; i++) {
      if (
        this._overflowLineBiasKeys[i] === lineBiasKey &&
        this._overflowColumnKeys[i] === columnKey
      ) {
        // Encode overflow slots as negative indices that the accessors map
        // onto the main value tables (overflow entries also occupy main
        // slots; see set()).
        return -2 - i;
      }
    }
    return -1;
  }

  isMapping(aSlot) {
    return this._flags[this._tableIndex(aSlot)] === FLAG_MAPPING;
  }

  sourceAt(aSlot) {
    return this._sources[this._tableIndex(aSlot)];
  }

  originalLineAt(aSlot) {
    return this._originalLines[this._tableIndex(aSlot)];
  }

  originalColumnAt(aSlot) {
    return this._originalColumns[this._tableIndex(aSlot)];
  }

  nameAt(aSlot) {
    return this._names[this._tableIndex(aSlot)];
  }

  _tableIndex(aSlot) {
    return aSlot >= 0 ? aSlot : this._overflowSlots[-2 - aSlot];
  }

  /**
   * Cache the raw result for `(aLine, aColumn, aBias)`. The caller must have
   * checked `find` first; inserting a duplicate key would corrupt the table.
   * Results that arrive once a maximum-capacity table is full are ignored.
   */
  set(
    aLine,
    aColumn,
    aBias,
    aFound,
    aSource,
    aOriginalLine,
    aOriginalColumn,
    aName
  ) {
    // Grow before inserting so the load factor never reaches 100% and a
    // lookup can never loop forever.
    if (
      this._count + 1 >
      (this._capacity * LOAD_FACTOR_NUMERATOR) / LOAD_FACTOR_DENOMINATOR
    ) {
      if (this._capacity === MAX_CAPACITY) {
        return;
      }
      this._resize(this._capacity * 2);
    }

    if (!BatchPositionCache._isPackable(aLine, aColumn)) {
      this._setOverflow(
        aLine,
        aColumn,
        aBias,
        aFound,
        aSource,
        aOriginalLine,
        aOriginalColumn,
        aName
      );
      return;
    }

    const key = BatchPositionCache._packKey(aLine, aColumn, aBias);
    let index = BatchPositionCache._hash(key) & this._mask;
    while (this._keys[index] !== 0) {
      index = (index + 1) & this._mask;
    }

    this._writeSlot(
      index,
      key,
      aFound,
      aSource,
      aOriginalLine,
      aOriginalColumn,
      aName
    );
    this._count++;
  }

  _setOverflow(
    aLine,
    aColumn,
    aBias,
    aFound,
    aSource,
    aOriginalLine,
    aOriginalColumn,
    aName
  ) {
    if (this._overflowCount >= OVERFLOW_CAPACITY) {
      // The overflow area is deliberately tiny; beyond it, extreme positions
      // simply stay uncached and remain correct on every lookup.
      return;
    }

    // Every entry still occupies a main-table slot for its values; use a
    // distinct non-zero key range so it never collides with packed keys.
    const key = 0x80000000 | (this._overflowCount + 1);
    let index = BatchPositionCache._hash(key) & this._mask;
    while (this._keys[index] !== 0) {
      index = (index + 1) & this._mask;
    }

    this._writeSlot(
      index,
      key,
      aFound,
      aSource,
      aOriginalLine,
      aOriginalColumn,
      aName
    );
    this._count++;

    if (!this._overflowSlots) {
      this._overflowSlots = new Int32Array(OVERFLOW_CAPACITY);
    }
    this._overflowSlots[this._overflowCount] = index;
    this._overflowLineBiasKeys[this._overflowCount] = aLine * 4 + aBias + 1;
    this._overflowColumnKeys[this._overflowCount] = aColumn + 1;
    this._overflowCount++;
  }

  _writeSlot(
    aIndex,
    aKey,
    aFound,
    aSource,
    aOriginalLine,
    aOriginalColumn,
    aName
  ) {
    this._keys[aIndex] = aKey;
    this._flags[aIndex] = aFound ? FLAG_MAPPING : FLAG_NO_MAPPING;
    this._sources[aIndex] = aSource;
    this._originalLines[aIndex] = aOriginalLine;
    this._originalColumns[aIndex] = aOriginalColumn;
    this._names[aIndex] = aName;
  }

  _resize(aNewCapacity) {
    const oldCapacity = this._capacity;
    const oldKeys = this._keys;
    const oldFlags = this._flags;
    const oldSources = this._sources;
    const oldOriginalLines = this._originalLines;
    const oldOriginalColumns = this._originalColumns;
    const oldNames = this._names;

    this._capacity = aNewCapacity;
    this._mask = aNewCapacity - 1;
    this._count = 0;
    this._allocateTables();

    for (let oldIndex = 0; oldIndex < oldCapacity; oldIndex++) {
      const key = oldKeys[oldIndex];
      if (key === 0) {
        continue;
      }
      let index = BatchPositionCache._hash(key) & this._mask;
      while (this._keys[index] !== 0) {
        index = (index + 1) & this._mask;
      }

      this._keys[index] = key;
      this._flags[index] = oldFlags[oldIndex];
      this._sources[index] = oldSources[oldIndex];
      this._originalLines[index] = oldOriginalLines[oldIndex];
      this._originalColumns[index] = oldOriginalColumns[oldIndex];
      this._names[index] = oldNames[oldIndex];
      this._count++;

      // Overflow entries live in main-table slots, so re-point their overflow
      // mapping at the slot they moved to.
      if (this._overflowSlots && (key & 0x80000000) !== 0) {
        const overflowIndex = (key & 0x7fffffff) - 1;
        this._overflowSlots[overflowIndex] = index;
      }
    }
  }
}

exports.BatchPositionCache = BatchPositionCache;
exports.MAX_CAPACITY = MAX_CAPACITY;
