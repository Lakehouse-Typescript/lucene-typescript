import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  analyze,
  Analyzer,
  BM25Similarity,
  encodeNorm,
  decodeNorm,
  IndexWriter,
  IndexReader,
  IndexSearcher,
  q,
  parseQuery,
} from 'lucene-typescript'

const ids = (reader, query, options) => reader.search(query, options).hits.map((h) => h.id)
function build(docs, options = {}) {
  const writer = new IndexWriter(options)
  writer.addDocuments(docs.map((d, i) => (typeof d === 'string' ? { id: String(i), body: d } : d)))
  return writer.commit()
}

test('standard analyzer, offsets, scalar lowercase and positional holes', () => {
  assert.deepEqual(analyze("🐈 Café's THE 1,000.30 東京", { stopWords: ['The'] }), [
    { term: '🐈', position: 0, startOffset: 0, endOffset: 2 },
    { term: "café's", position: 1, startOffset: 3, endOffset: 9 },
    { term: '1,000.30', position: 3, startOffset: 14, endOffset: 22 },
    { term: '東', position: 4, startOffset: 23, endOffset: 24 },
    { term: '京', position: 5, startOffset: 24, endOffset: 25 },
  ])
  const analyzer = new Analyzer({ positionGap: 10, stopWords: ['the'] })
  assert.deepEqual(
    analyzer.analyze(['The dog', 'the cat']).map((t) => [t.term, t.position, t.startOffset]),
    [
      ['dog', 1, 4],
      ['cat', 13, 12],
    ],
  )
  assert.deepEqual(
    analyze('ΟΣ İ sí 中文 👩‍🔬 1️⃣').map((t) => t.term),
    ['οσ', 'i', 'sí', '中', '文', '👩‍🔬', '1️⃣'],
  )
  assert.deepEqual(
    analyze('x'.repeat(520)).map((t) => t.term.length),
    [255, 255, 10],
  )
  assert.equal(analyze('HELLO', { lowercase: false })[0].term, 'HELLO')
  assert.deepEqual(analyze('Hidden', { type: 'stored' }), [])
  assert.equal(analyze('New York', { type: 'keyword' })[0].term, 'New York')
  assert.throws(() => analyze('bad\ud800'), /field value/)
})

test('per-field postings, arrays, sparse fields and stored metadata', () => {
  const doc = {
    id: 'A',
    title: 'Dog Cat dog',
    body: ['Cat dog', 'dog'],
    tag: 'My Tag',
    n: 7,
    active: false,
    owner: null,
  }
  const r = build([doc, { id: 'B', title: 'dog' }, { id: 'C', title: '' }], {
    defaultField: 'title',
    fields: {
      body: { positionGap: 12, stored: false },
      tag: { type: 'keyword' },
    },
  })
  doc.body[0] = 'changed'
  assert.equal(r.getDocument('A').body, undefined)
  assert.equal(r.getDocument('A').n, 7)
  assert.deepEqual(r.postings('body', 'DOG'), [{ id: 'A', docId: 0, frequency: 2, positions: [1, 14] }])
  assert.deepEqual(
    r.postings('title', 'dog').map((p) => p.positions),
    [[0, 2], [0]],
  )
  assert.deepEqual(r.postings('title', 'bogus'), [])
  assert.deepEqual(r.fieldStats('title'), { docCount: 2, totalTermFreq: 4, averageLength: 2 })
  assert.deepEqual(r.fieldStats('missing'), { docCount: 0, totalTermFreq: 0, averageLength: 0 })
  assert.deepEqual([...r.terms('title')], ['cat', 'dog'])
  assert.deepEqual([...r.terms('title', 'D')], ['dog'])
  assert.equal(r.count('dog'), 2)
  assert.equal(r.count('body:"dog dog"~11'), 0)
  assert.equal(r.count('body:"dog dog"~12'), 1)
  assert.equal(r.count('tag:"My Tag"'), 1)
  assert.equal(r.count('tag:"my tag"'), 0)
  assert.equal(r.count('id:a'), 0)
  assert.equal(r.count('id:A'), 1)
  assert.equal(r.count('title:*'), 2)
  assert.equal(r.count('*:*'), 3)
})

test('BM25 uses global field counts, Lucene byte norms, saturation and length', () => {
  for (let n = 0; n < 256; n++) {
    assert.equal(encodeNorm(decodeNorm(n)), n)
    if (n > 0) assert.ok(decodeNorm(n) > decodeNorm(n - 1))
  }
  for (let n = 0; n < 40; n++) assert.equal(decodeNorm(encodeNorm(n)), n)
  assert.equal(decodeNorm(encodeNorm(41)), 40)
  assert.equal(encodeNorm(2147483647), 255)
  const docs = ['fox fox fox', 'fox', 'fox and a lot of other words', 'dog', { id: 'sparse', other: 'fox' }]
  const single = build(docs)
  const many = build(docs, { maxBufferedDocs: 1, mergeFactor: 0 })
  assert.deepEqual(many.search('fox'), single.search('fox'))
  assert.deepEqual(ids(many, 'fox'), ['0', '1', '2'])
  assert.equal(many.docFreq('body', 'fox'), 3)
  const {
    score,
    matched,
    details: [detail],
  } = many.explain('fox', '0')
  assert.ok(matched)
  assert.equal(detail.frequency, 3)
  assert.equal(detail.length, 3)
  assert.equal(detail.docCount, 4)
  assert.deepEqual(detail.docFreqs, [3])
  assert.equal(score, many.search('fox').hits[0].score)
  const expected = (Math.log(1 + 1.5 / 3.5) * 3) / (3 + 1.2 * (0.25 + (0.75 * 3) / 3))
  assert.ok(Math.abs(score - expected) < 1e-7)
  const sim = new BM25Similarity()
  assert.equal(sim.score({ frequency: 3, length: 3, averageLength: 3, docCount: 4, docFreq: 3 }), score)
  assert.equal(sim.score({ frequency: 0, length: 0, averageLength: 3, docCount: 4, docFreq: 3 }), 0)
  const flat = new IndexSearcher(many, { k1: 0, b: 0 })
  assert.deepEqual(
    flat.search('fox').hits.map((h) => h.score),
    Array(3).fill(sim.idf(3, 4)),
  )
  for (const options of [{ k1: -1 }, { k1: Infinity }, { b: -1 }, { b: 1.2 }, { b: NaN }])
    assert.throws(() => new BM25Similarity(options), RangeError)
})

test('exact, overlapping, sloppy, transposed and repeated phrase positions', () => {
  const r = build(['a b', 'a gap b', 'b a', 'a b a b', 'a a a', 'a', 'a b c', 'a b a', 'b a b a'])
  assert.deepEqual(ids(r, '"a b"').sort(), ['0', '3', '6', '7', '8'])
  assert.ok(!ids(r, '"a b"~1').includes('2'))
  assert.ok(ids(r, '"a b"~2').includes('2'))
  assert.equal(r.explain('"a b"~1', '1').details[0].frequency, 0.5)
  assert.equal(r.explain('"a b"~2', '2').details[0].frequency, Math.fround(1 / 3))
  assert.equal(r.explain('"a b"', '3').details[0].frequency, 2)
  assert.equal(r.explain('"a a"', '4').details[0].frequency, 2)
  assert.equal(r.explain('"a a"~50', '5').matched, false)
  assert.deepEqual(ids(r, q.phrase('body', ['a', 'b'], 0, [4, 6])), ['1'])
  assert.equal(r.count(q.phrase('body', [])), 0)
  assert.deepEqual(r.search('"a"'), r.search('a'))
  assert.equal(r.count('""'), 0)
  assert.throws(() => r.search(q.phrase('body', ['a', 'b'], 0, [3, 3])), RangeError)
  assert.throws(() => r.search(q.phrase('body', ['a'], 0, [1, 2])), RangeError)
  assert.throws(() => r.search(q.phrase('body', 'fox', -1)), RangeError)
  const gaps = build(['red the fox', 'red fox', 'red any fox'], { fields: { body: { stopWords: ['the'] } } })
  assert.deepEqual(ids(gaps, '"the red the fox"').sort(), ['0', '2'])
  assert.deepEqual(ids(gaps, '"red fox"'), ['1'])
  assert.equal(gaps.count('the'), 0)
})

test('phrase counts, filters and full scores stay within each document across segments', () => {
  const writer = new IndexWriter({
    fields: { body: { stopWords: ['the'], stored: false } },
    maxBufferedDocs: 4,
    mergeFactor: 0,
  })
  const texts = [
    'fox red',
    'red the fox',
    'red fox red fox',
    'red',
    'red red red',
    'red fox red',
    'red the fox red',
    'fox red fox',
    'red red red fox',
    'red the red',
    'red fox red fox red',
    'fox fox red',
  ]
  writer.addDocuments(texts.map((body, i) => ({ id: String(i), body })))
  writer.deleteDocument('5')
  const segmented = writer.commit()
  writer.forceMerge()
  const merged = IndexReader.deserialize(writer.commit().serialize())

  // The fox at position 2 in document 1 must not complete the phrase in document 0.
  for (const [query, frequencies] of [
    ['"red fox"', [0, 0, 2, 0, 0, 0, 0, 1, 1, 0, 2, 0]],
    ['"red the fox"', [0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0]],
    ['"red fox"~1', [0, 0.5, 2, 0, 0, 0, 0.5, 1, 1, 0, 2, 0]],
    ['"red red"~1', [0, 0, 0.5, 0, 2, 0, 0, 0, 2, 0.5, 1, 0]],
    ['"red fox red"~1', [0, 0, 1, 0, 0, 0, 0.5, 0, 0, 0, 2, 0]],
  ]) {
    const expected = frequencies.flatMap((f, i) => (f ? [String(i)] : []))
    for (const reader of [segmented, merged]) {
      const { hits } = reader.search(query, { limit: texts.length })
      assert.deepEqual(hits.map((hit) => hit.id).sort(), [...expected].sort())
      for (const hit of hits) {
        const explanation = reader.explain(query, hit.id)
        assert.equal(explanation.details[0].frequency, frequencies[hit.id])
        assert.equal(explanation.score, hit.score)
      }
      assert.equal(reader.count(query), expected.length)
      assert.deepEqual(reader.search(query, { limit: 0 }), { totalHits: expected.length, hits: [] })
      const phrase = parseQuery(query)
      const filtered = q.boolean({ filter: [phrase] })
      assert.deepEqual(ids(reader, filtered), expected)
      const excluded = q.boolean({ must: [q.all()], mustNot: [phrase] })
      assert.equal(reader.count(excluded), reader.numDocs - expected.length)
    }
  }
})

test('global fuzzy top terms, blended frequencies, transpositions and zero boost', () => {
  const docs = ['lucene', 'luecne', 'lucent', 'luzene', 'xucene', 'lucent', 'lucent', 'lucent lucene']
  const r = build(docs, { maxBufferedDocs: 1, mergeFactor: 0 })
  const fuzzy = (options) => q.fuzzy('body', 'lucene', { maxEdits: 1, ...options })
  assert.deepEqual(r.search(fuzzy({})), build(docs).search('lucene~1'))
  assert.equal(r.count(fuzzy({})), 8)
  assert.equal(r.count(fuzzy({ maxEdits: 0 })), 2)
  assert.equal(r.count(fuzzy({ prefixLength: 1 })), 7)
  assert.equal(r.count(fuzzy({ transpositions: false })), 7)
  assert.deepEqual(ids(r, fuzzy({ maxExpansions: 1 })).sort(), ['0', '7'])
  assert.deepEqual(ids(r, fuzzy({ maxExpansions: 2 })).sort(), ['0', '2', '5', '6', '7'])
  assert.deepEqual(r.explain(fuzzy({}), '1').details[0].docFreqs, [4])
  assert.equal(r.explain(fuzzy({}), '7').details.length, 2)
  const short = build(['a', 'ab', 'abc', 'abcd', 'xyz'])
  assert.deepEqual(ids(short, 'a~'), ['0', '1', '2'])
  assert.deepEqual(short.explain('a~', '1').matched, true)
  assert.equal(short.explain('a~', '1').score, 0)
  assert.equal(short.explain('a~', '4').matched, false)
  for (const opts of [{ maxExpansions: 0 }, { maxEdits: 3 }, { prefixLength: -1 }, { transpositions: 1 }])
    assert.throws(() => r.search(fuzzy(opts)))
})

test('fuzzy expansion limits count terms with live postings across segments', () => {
  const writer = new IndexWriter({ mergeFactor: 0, maxBufferedDocs: 2 })
  writer.addDocuments([
    { id: 'first', body: 'cat' },
    { id: 'near', body: 'cot' },
    { id: 'last', body: 'cat' },
    { id: 'other', body: 'dog' },
  ])
  const query = q.fuzzy('body', 'cat', { maxEdits: 1, maxExpansions: 1 })
  const original = writer.commit()
  writer.deleteDocument('first')
  const partial = writer.commit()
  writer.updateDocument({ id: 'last', body: 'dog' })
  const updated = writer.commit()
  writer.forceMerge()

  assert.deepEqual(ids(original, query), ['first', 'last'])
  assert.deepEqual(ids(partial, query), ['last'])
  assert.deepEqual(partial.explain(query, 'last').details[0].docFreqs, [2])
  assert.equal(updated.docFreq('body', 'cat'), 2)
  for (const reader of [updated, IndexReader.deserialize(updated.serialize()), writer.commit()]) {
    assert.deepEqual(ids(reader, query), ['near'])
    assert.equal(reader.count(query), 1)
    assert.deepEqual(reader.explain(query, 'near').details[0].terms, ['cot'])
  }
})

test('deleted terms cannot exhaust the default fuzzy expansion limit', () => {
  const writer = new IndexWriter()
  // All 50 terms tie with zza at one edit from zzz and sort before it.
  const terms = Array.from('abcdefghijklmnopqrstuvwxy', (c) => c + 'zz z' + c + 'z')
  writer.addDocuments([
    { id: 'removed', body: terms.join(' ') },
    { id: 'live', body: 'zza' },
  ])
  const before = writer.commit()
  writer.deleteDocument('removed')
  assert.deepEqual(ids(before, 'zzz~1'), ['removed'])
  assert.deepEqual(ids(writer.commit(), 'zzz~1'), ['live'])
})

test('Boolean intersections, filters, optional scoring and exclusions', () => {
  const r = build(['red blue green', 'red blue', 'blue green', 'red green', 'red', 'blue', 'other'])
  const [red, blue, green] = ['red', 'blue', 'green'].map((t) => q.term('body', t))
  assert.deepEqual(ids(r, q.boolean({ should: [red, blue, green], minimumShouldMatch: 2 })).sort(), [
    '0',
    '1',
    '2',
    '3',
  ])
  assert.deepEqual(
    ids(r, q.boolean({ must: [red], should: [green, blue], minimumShouldMatch: 1, mustNot: [green] })),
    ['1'],
  )
  assert.equal(r.count(q.boolean({ mustNot: [red] })), 0)
  assert.equal(r.count(q.boolean({})), 0)
  assert.equal(r.count(q.boolean({ filter: [red], minimumShouldMatch: 1 })), 0)
  assert.equal(r.count(q.boolean({ must: [red], should: [blue] })), 4)
  assert.deepEqual(ids(r, q.match('body', 'red green', 'and')).sort(), ['0', '3'])
  const filtered = q.boolean({ filter: [red], should: [green] })
  for (const hit of r.search(filtered).hits) assert.equal(hit.score, r.explain(green, hit.id).score)
  assert.deepEqual(ids(r, 'red AND blue NOT green'), ['1'])
  assert.deepEqual(ids(r, '+red -blue green').sort(), ['3', '4'])
  assert.deepEqual(ids(r, 'red OR green AND blue').sort(), ['0', '1', '2', '3', '4'])
  assert.deepEqual(ids(r, '(red OR green) AND blue').sort(), ['0', '1', '2'])
  assert.equal(r.count(''), 0)
})

test('term intersections agree with streaming matches across segments, filters and deletions', () => {
  const writer = new IndexWriter({
    maxBufferedDocs: 5,
    mergeFactor: 0,
    fields: { tag: { type: 'keyword', boost: 2 } },
  })
  // The rarer term switches between segments. The last segment has no tag field.
  writer.addDocuments([
    { id: 'a', body: 'red', tag: 'A' },
    { id: 'b', body: 'red blue', tag: 'B' },
    { id: 'c', body: 'red', tag: 'A' },
    { id: 'd', body: 'red red blue', tag: 'A' },
    { id: 'e', body: 'red', tag: 'A' },
    { id: 'f', body: 'blue' },
    { id: 'g', body: 'blue red', tag: 'A' },
    { id: 'h', body: 'blue' },
    { id: 'i', body: 'blue' },
    { id: 'j', body: 'red blue blue' },
    { id: 'k', body: 'red blue' },
  ])
  const original = writer.commit()
  writer.deleteDocument('b')
  const deleted = writer.commit()
  writer.forceMerge()
  const red = q.term('body', 'RED')
  const blue = q.term('body', 'blue')
  const tag = q.term('tag', 'A')
  for (const reader of [original, deleted, IndexReader.deserialize(writer.commit().serialize())]) {
    const searcher = new IndexSearcher(reader, { k1: 1.7 })
    for (const query of [
      'red AND blue',
      'red AND absent',
      q.match('body', 'blue red', 'and'),
      q.boolean({ must: [red, q.boost(blue, 3), red], filter: [tag] }),
      q.boolean({ must: [tag, red], filter: [blue] }),
      q.boolean({ filter: [red, blue, tag] }),
      q.boolean({ must: [red, blue], should: [tag] }),
      q.boolean({ must: [red, blue], mustNot: [tag] }),
      q.boolean({ must: [red, blue], minimumShouldMatch: 1 }),
    ]) {
      const expected = [...searcher.matches(query)].sort((a, b) => b.score - a.score || a.docId - b.docId)
      assert.deepEqual(searcher.search(query), { totalHits: expected.length, hits: expected })
      assert.equal(searcher.count(query), expected.length)
      assert.deepEqual(searcher.search(query, { after: expected[0], limit: 1 }).hits, expected.slice(1, 2))
      for (const hit of expected) {
        assert.equal(searcher.explain(query, hit.id).score, hit.score)
      }
    }
  }
})

test('term intersections check score overflow only when collecting scored hits', () => {
  const searcher = new IndexSearcher(build(['rare', 'a', 'b', 'c']), { k1: 0 })
  const huge = q.boost(q.term('body', 'rare'), 2e38)
  const query = q.boolean({ must: [huge, huge] })
  assert.equal(searcher.count(query), 1)
  assert.throws(() => searcher.search(query), /combined score/)
  assert.equal(searcher.search(q.boolean({ filter: [huge, huge] })).hits[0].score, 0)
})

test('parser handles field scopes, boosts, escapes, prefix and invalid syntax', () => {
  const r = build(
    [
      { id: 'a:1', body: 'text', title: 'fox red red' },
      { id: 'b', body: 'fox red', title: 'green' },
      { id: 'c', title: 'cat' },
    ],
    { fields: { title: { boost: 2 } } },
  )
  assert.deepEqual(ids(r, 'title:(fox OR green) AND body:re*'), ['b'])
  assert.deepEqual(ids(r, 'title:"red fox"~2'), ['a:1'])
  assert.deepEqual(ids(r, 'id:a\\:1'), ['a:1'])
  assert.deepEqual(ids(r, 'title:re*'), ['a:1'])
  assert.deepEqual(ids(r, '(title:fox OR body:fox)^2'), ['a:1', 'b'])
  assert.equal(r.explain('title:fox^1.5', 'a:1').details[0].boost, 3)
  assert.deepEqual(parseQuery('fox~1'), q.fuzzy('body', 'fox', { maxEdits: 1 }))
  for (const query of [
    '(',
    ')',
    '()',
    'a AND',
    'a OR',
    'a AND OR b',
    'x:',
    '"a',
    'a\\',
    'a^',
    'a~9',
    'a^x',
    'a?',
    '*bc',
    'a*b',
    'a**',
    'a~1.5',
    'a^-2',
    '('.repeat(70) + 'a' + ')'.repeat(70),
  ])
    assert.throws(() => r.search(query), undefined, query)
})

test('top-k, stable ties, offset and search-after pagination', () => {
  const r = build(
    Array.from({ length: 70 }, (_, i) => 'a '.repeat(1 + (i % 7)) + 'b'),
    { maxBufferedDocs: 4 },
  )
  const all = r.search('a', { limit: 100 })
  assert.equal(all.totalHits, 70)
  assert.equal(new Set(all.hits.map((h) => h.docId)).size, 70)
  for (const [i, hit] of all.hits.entries()) {
    if (i)
      assert.ok(
        hit.score < all.hits[i - 1].score ||
          (hit.score === all.hits[i - 1].score && hit.docId > all.hits[i - 1].docId),
      )
    assert.equal(r.explain('a', hit.id).score, hit.score)
  }
  const pages = []
  for (let i = 0; i < 70; i += 9) {
    const page = r.search('a', { limit: 9, after: pages.at(-1) })
    assert.deepEqual(page, r.search('a', { offset: i, limit: 9 }))
    pages.push(...page.hits)
  }
  assert.deepEqual(pages, all.hits)
  assert.deepEqual(r.search('a', { limit: 0 }), { totalHits: 70, hits: [] })
  assert.equal(r.search('a', { offset: 100 }).hits.length, 0)
  assert.throws(() => r.search('a', { offset: 1, after: all.hits[0] }))
  assert.throws(() => r.search('a', { limit: -1 }))
  assert.throws(() => r.search(q.boost(q.all(), NaN)))
  assert.deepEqual(IndexReader.deserialize(r.serialize()).search('a'), r.search('a'))
})

test('sparse and dense prefixes deduplicate postings across bit boundaries', () => {
  const r = build(
    Array.from({ length: 160 }, (_, i) => ({
      id: String(i),
      body: i === 31 || i === 64 ? 'rare rarely' : 'fox foxes',
      title: i === 0 ? 'other' : '',
    })),
  )
  assert.deepEqual(ids(r, 'rar*'), ['31', '64'])
  assert.equal(r.count('fo*'), 158)
  assert.equal(r.count('title:(*)'), 1)
  assert.equal(r.count('body:(*)'), 160)
  assert.equal(r.explain('rar*', '64').matched, true)
  assert.equal(r.explain('rar*', '32').matched, false)
  assert.throws(() => r.count('**'), SyntaxError)
  assert.throws(() => r.count('*:word'), SyntaxError)
  assert.throws(() => r.count(q.boost(q.term('body', 'rare'), 3e38)), /weight/)
})

test('score explanations match the collector across nested queries and reject overflow', () => {
  const r = build(['red green green blue', 'red blue', 'green', 'red yellow', 'green red'])
  const red = q.term('body', 'red')
  const green = q.term('body', 'green')
  const required = q.boolean({
    must: [red, green],
    should: [q.phrase('body', 'red green')],
    filter: [q.prefix('body', 'b')],
  })
  const optional = q.boolean({ should: [required, q.boost(green, 2), red], minimumShouldMatch: 2 })
  for (const query of [
    required,
    optional,
    q.all(),
    q.none(),
    q.boolean({ mustNot: [red], must: [q.all()] }),
  ]) {
    const { hits } = r.search(query)
    for (const doc of r.documents()) {
      const hit = hits.find((h) => h.id === doc.id)
      const explanation = r.explain(query, doc.id)
      assert.equal(explanation.matched, !!hit)
      assert.equal(explanation.score, hit?.score ?? 0)
    }
    assert.equal(r.explain(query, 'missing').matched, false)
  }
  const huge = q.boost(q.all(), 3e38)
  assert.throws(() => r.search(q.boolean({ should: [huge, huge] })), /score/)
  assert.throws(() => r.search({ type: 'bogus', field: 'body', term: 'fox' }), /Unknown/)
  assert.throws(() => new IndexSearcher({}), /Invalid index reader/)
})

test('stored ID ties give the same page across document replacements, merges and reopen', () => {
  const writer = new IndexWriter({ maxBufferedDocs: 2, mergeFactor: 0 })
  const expected = ['A', 'a', 'a\0', '\uFEFFcold', '\uFFFF', '\u{10000}', '🧊']
  for (const id of [...expected].reverse()) writer.addDocument({ id, body: 'cold door' })
  const original = writer.commit()
  assert.deepEqual(ids(original, 'cold'), [...expected].reverse())
  const first = original.search('cold', { limit: 3, tieBreak: 'id' })
  assert.deepEqual(
    first.hits.map((h) => h.id),
    expected.slice(0, 3),
  )
  for (const id of ['a', '🧊', 'A']) writer.updateDocument({ id, body: 'cold door' })
  const updated = writer.commit()
  writer.forceMerge()
  const merged = writer.commit()
  for (const reader of [original, updated, merged, IndexReader.deserialize(merged.serialize())]) {
    for (const query of [
      q.term('body', 'cold'),
      q.prefix('body', 'co'),
      q.phrase('body', 'cold door'),
      q.all(),
    ]) {
      const page = reader.search(query, { limit: 3, tieBreak: 'id' })
      const next = reader.search(query, { after: page.hits.at(-1), tieBreak: 'id' })
      assert.deepEqual(
        [...page.hits, ...next.hits].map((h) => h.id),
        expected,
      )
      assert.equal(next.totalHits, expected.length)
      assert.deepEqual(ids(reader, query, { tieBreak: 'id', offset: 3 }), expected.slice(3))
      assert.equal(reader.count(query), expected.length)
    }
    assert.equal(reader.count(q.term('id', 'missing')), 0)
    assert.deepEqual(reader.search('cold', { limit: 0 }), { totalHits: expected.length, hits: [] })
  }
  assert.throws(() => original.search('cold', { tieBreak: 'invalid' }), /tieBreak/)
  assert.throws(() => original.search('cold', { tieBreak: 'id', after: { docId: 1, score: 0 } }), /after.id/)
})

test('direct term collection agrees with the public match iterator over live postings', () => {
  const writer = new IndexWriter({ maxBufferedDocs: 13, mergeFactor: 0 })
  for (let i = 0; i < 199; i++)
    writer.addDocument({ id: 'x' + (199 - i), body: ('cold '.repeat(i % 5) + 'door '.repeat(i % 3)).trim() })
  const prior = writer.commit()
  for (let i = 2; i < 199; i += 7) writer.deleteDocument('x' + i)
  for (const reader of [prior, writer.commit()]) {
    const searcher = new IndexSearcher(reader, { k1: 1.4 })
    for (const query of [
      'cold',
      q.boost(q.term('body', 'DOOR'), 3),
      q.phrase('body', ['cold']),
      q.term('id', 'x71'),
    ]) {
      const all = Array.from(searcher.matches(query))
      for (const tieBreak of ['docId', 'id']) {
        const sorted = all.toSorted(
          (a, b) => b.score - a.score || (tieBreak === 'id' ? (a.id < b.id ? -1 : 1) : a.docId - b.docId),
        )
        for (const limit of [0, 1, 13, 93, 500]) {
          assert.deepEqual(searcher.search(query, { limit, tieBreak }), {
            totalHits: all.length,
            hits: sorted.slice(0, limit),
          })
          if (sorted.length > 6)
            assert.deepEqual(
              searcher.search(query, { limit, tieBreak, after: sorted[5] }).hits,
              sorted.slice(6, 6 + limit),
            )
        }
      }
    }
  }
})
