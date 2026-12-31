import { performance } from 'node:perf_hooks'
import { IndexReader, IndexWriter, q } from 'lucene-typescript'
import assert from 'node:assert/strict'

const count = Number(process.argv[2] ?? 10000)
if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected a positive document count')
let seed = 21991
function random(n) {
  return ((seed = (Math.imul(1103515245, seed) + 12345) >>> 0) >>> 7) % n
}
function elapsed(start) {
  return Math.round((performance.now() - start) * 100) / 100
}
const terms = Array.from({ length: 5000 }, (_, i) => 'token' + i.toString(36))
const writer = new IndexWriter({
  maxBufferedDocs: 1000,
  mergeFactor: 0,
  fields: { category: { type: 'keyword' } },
})
let start = performance.now()
for (let i = 0; i < count; i++) {
  const tokens = Array.from({ length: 28 }, () => terms[random(terms.length)])
  tokens.push('search')
  if (i % 10 === 0) tokens.push('full', 'text', 'search')
  if (i % 17 === 0) tokens.push('indexing')
  writer.addDocument({ id: String(i), category: 'group-' + (i % 10), body: tokens.join(' ') })
}
const snapshot = writer.commit()
const indexingMs = elapsed(start)
start = performance.now()
writer.forceMerge()
const merged = writer.commit()
const mergeMs = elapsed(start)
start = performance.now()
const bytes = merged.serialize()
const serializeMs = elapsed(start)
start = performance.now()
const reader = IndexReader.deserialize(bytes)
const reopenMs = elapsed(start)
console.log({
  documents: count,
  segments: snapshot.segments.length,
  indexingMs,
  mergeMs,
  serializeMs,
  reopenMs,
  bytes: bytes.length,
})
assert.equal(reader.count('search'), count)
assert.equal(reader.count('"full text search"'), Math.ceil(count / 10))
const cases = {
  common: q.term('body', 'search'),
  rare: q.term('body', 'token5c'),
  phrase: q.phrase('body', 'full text search'),
  sloppy: q.phrase('body', 'full search', 1),
  fuzzy: q.fuzzy('body', 'indexign', { maxEdits: 1 }),
  fuzzyMany: q.fuzzy('body', 'token5c', { maxEdits: 2, prefixLength: 5 }),
  prefix: q.prefix('body', 'token3'),
  intersection: 'search AND token5c',
  filtered: q.boolean({ must: [q.term('body', 'search')], filter: [q.term('category', 'group-0')] }),
  boolean: 'search AND indexing -category:group-0',
}
const results = []
for (const [name, query] of Object.entries(cases)) {
  const expected = reader.search(query)
  assert.deepEqual(snapshot.search(query), expected)
  const samples = []
  for (let run = 0; run < 25; run++) {
    start = performance.now()
    const page = reader.search(query)
    const ms = elapsed(start)
    assert.equal(page.totalHits, expected.totalHits)
    samples.push(ms)
  }
  samples.sort((a, b) => a - b)
  results.push({ query: name, hits: expected.totalHits, p50Ms: samples[12], p95Ms: samples[23] })
}
console.table(results)
