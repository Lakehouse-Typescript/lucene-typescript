import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FST } from '../dist/fst.js'

function distance(a, b, transpose) {
  const m = a.length,
    n = b.length
  const d = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i ? (j ? 0 : i) : j)),
  )
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++) {
      let value = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] !== b[j - 1]))
      if (transpose && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        value = Math.min(value, d[i - 2][j - 2] + 1)
      d[i][j] = value
    }
  return d[m][n]
}

test('FST pushes additive outputs and merges common suffixes', () => {
  const fst = FST.build([
    ['dog', 17],
    ['cat', 4],
    ['cog', 7],
    ['dat', 14],
  ])
  assert.equal(fst.stateCount, 5)
  assert.equal(fst.arcCount, 6)
  assert.equal(fst.get('cog'), 7)
  assert.equal(fst.get('d'), undefined)
  assert.deepEqual(
    [...fst.entries('d')],
    [
      ['dat', 14],
      ['dog', 17],
    ],
  )
  assert.throws(
    () =>
      FST.fromSorted([
        ['abc', 0],
        ['a', 1],
      ]),
    /sorted/,
  )
  assert.throws(
    () =>
      FST.build([
        ['a', 0],
        ['a', 1],
      ]),
    /unique/,
  )
  assert.throws(() => FST.build([['a', -1]]), /output/)
  assert.throws(() => FST.build([['\ud800', 1]]), /key/)
  const bytes = fst.serialize()
  bytes[5] ^= 37
  assert.throws(() => FST.deserialize(bytes), /checksum/)
})

test('empty keys, zero, maximal output, scalar ordering, long paths', () => {
  for (const data of [
    [],
    [['', 0]],
    [
      ['', 0xffffffff],
      ['\0', 2],
      ['\ue000', 15],
      ['😀', 5],
    ],
    [['x'.repeat(18000), 0]],
  ]) {
    const fst = FST.deserialize(FST.build(data).serialize())
    assert.deepEqual([...fst.entries()], data)
    assert.deepEqual(fst.seekCeil(''), data[0])
    for (const [term, n] of data) assert.equal(fst.get(term), n)
  }
})

test('random keys agree with sorted UTF-8 and a full distance matrix', () => {
  let seed = 33
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
  const word = () =>
    Array.from({ length: next() % 9 }, () => ['a', 'b', '💫', 'c', 'ê', '\ue000', 'd'][next() % 7]).join('')
  const keys = new Map(Array.from({ length: 500 }, () => [word(), next()]))
  const order = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))
  const sorted = Array.from(keys).sort(([a], [b]) => order(a, b))
  const fst = FST.deserialize(FST.build(keys).serialize())
  assert.equal(fst.size, keys.size)
  assert.deepEqual([...fst.entries()], sorted)
  for (let trial = 0; trial < 160; trial++) {
    const target = word()
    const maxEdits = next() % 3,
      prefixLength = next() % 4,
      transpositions = !!(next() & 0x100)
    const prefix = Array.from(target).slice(0, prefixLength).join('')
    assert.deepEqual(
      fst.seekCeil(target),
      sorted.find(([key]) => order(key, target) >= 0),
    )
    assert.equal(fst.get(target), keys.get(target))
    const expected = sorted.filter(([key]) => key.startsWith(prefix))
    assert.deepEqual([...fst.entries(prefix)], expected)
    const matches = expected
      .map(([term, output]) => ({
        term,
        output,
        distance: distance(
          Array.from(target.slice(prefix.length)),
          Array.from(term.slice(prefix.length)),
          transpositions,
        ),
      }))
      .filter((m) => m.distance <= maxEdits)
    assert.deepEqual([...fst.fuzzy(target, { maxEdits, prefixLength, transpositions })], matches)
  }
})
