import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IndexWriter, IndexReader, MemoryDirectory, q } from 'lucene-typescript'

const at = (...positions) => ({
  term_freq: positions.length,
  tokens: positions.map((position) => ({ position })),
})
const vector = (_id, terms) => ({ _id, found: true, term_vectors: { body: { terms } } })

test('positional vectors and raw documents produce the same postings, phrase matches and BM25 scores', () => {
  const directory = new MemoryDirectory()
  const options = {
    fields: { body: { stopWords: ['the'], positionGap: 7, stored: false } },
    maxBufferedDocs: 1,
  }
  const writer = IndexWriter.open(directory, options)
  const one = vector('one', { fox: at(11), red: at(0, 12), star: at(2) })
  writer.addTermVectors({ docs: [one, vector('two', { fox: at(1), red: at(0) })] })
  writer.addTermVectors(vector('three', { red: at(1), fox: at(0) }))
  writer.addDocument({ id: 'four', body: 'red the fox' })
  one.term_vectors.body.terms.fox.tokens[0].position = 1
  const source = new IndexWriter(options)
  source.addDocuments([
    { id: 'one', body: ['red the star the', 'fox red'] },
    { id: 'two', body: 'red fox' },
    { id: 'three', body: 'fox red' },
    { id: 'four', body: 'red the fox' },
  ])
  const expected = source.commit()
  const first = writer.commit()
  writer.forceMerge()
  writer.commit()
  for (const reader of [first, IndexReader.open(directory), IndexReader.deserialize(first.serialize())]) {
    assert.deepEqual(reader.getDocument('one'), { id: 'one' })
    assert.deepEqual(reader.fieldStats('body'), expected.fieldStats('body'))
    for (const word of ['fox', 'star', 'red']) {
      assert.deepEqual(reader.postings('body', word), expected.postings('body', word))
    }
    for (const query of [
      q.term('body', 'red'),
      q.phrase('body', 'red fox'),
      q.phrase('body', 'red the fox'),
      q.phrase('body', 'red fox', 2),
      q.phrase('body', 'star fox', 7),
      q.phrase('body', 'star fox', 8),
    ]) {
      assert.deepEqual(reader.search(query).hits, expected.search(query).hits)
    }
  }
  writer.updateTermVectors(vector('one', { blue: at(3) }))
  assert.equal(writer.commit().count('blue'), 1)
  assert.equal(first.count('blue'), 0)
})

test('vectors retain exact terms, reserved property names and sparse positions without reanalysis', () => {
  const writer = new IndexWriter({ fields: { tag: { type: 'keyword' } } })
  writer.addTermVectors({
    _id: 'x',
    term_vectors: {
      tag: { terms: { 'Great Lakes': at(0) } },
      body: { terms: { ['__proto__']: at(0), 'not a token': at(1_000_000), '': at(1_000_001) } },
    },
  })
  writer.addTermVectors({ _id: 'empty', term_vectors: {} })
  const reader = IndexReader.deserialize(writer.commit().serialize())
  assert.equal(reader.count(q.term('tag', 'Great Lakes')), 1)
  assert.equal(reader.count(q.term('tag', 'great lakes')), 0)
  assert.equal(reader.count(q.term('id', 'empty')), 1)
  assert.deepEqual(reader.postings('body', 'not a token')[0].positions, [1_000_000])
  assert.equal(reader.docFreq('body', '__proto__'), 1)
  assert.equal(reader.docFreq('body', ''), 1)
})

test('invalid documents leave pending changes and live records intact even across a flush threshold', () => {
  const writer = new IndexWriter({ maxBufferedDocs: 1, fields: { note: { type: 'stored' } } })
  writer.addDocument({ id: 'existing', body: 'kept' })
  writer.commit()
  const valid = vector('later', { red: at(0) })
  for (const invalid of [
    {},
    { _id: 'bad' },
    { ...valid, _id: undefined },
    { ...valid, found: false },
    { ...valid, error: { type: 'failed' } },
    { _id: 'bad', term_vectors: [] },
    { _id: 'bad', term_vectors: { id: { terms: {} } } },
    { _id: 'bad', term_vectors: { note: { terms: {} } } },
    vector('bad', null),
    vector('bad', { Red: at(0) }),
    vector('bad', { red: { term_freq: 1 } }),
    vector('bad', { red: { ...at(0), term_freq: 2 } }),
    vector('bad', { red: { ...at(0), score: 1.2 } }),
    vector('bad', { red: at(-1) }),
    vector('bad', { red: at(1.5) }),
    vector('bad', { red: at(2 ** 31) }),
    vector('bad', { red: at(2, 1) }),
    vector('bad', { red: at(1, 1) }),
    vector('bad', { red: at(0), fox: at(0) }),
    vector('bad', { red: at() }),
  ]) {
    assert.throws(() => writer.addTermVectors({ docs: [valid, invalid] }))
    assert.throws(() =>
      writer.updateTermVectors({
        ...invalid,
        _id: 'existing',
        ...(invalid._id === undefined ? { term_vectors: undefined } : {}),
      }),
    )
    assert.equal(writer.numDocs, 1)
    assert.equal(writer.hasUncommittedChanges, false)
  }
  assert.throws(() => writer.addTermVectors({ docs: [valid, valid] }), /Duplicate/)
  assert.throws(() => writer.addTermVectors({ docs: [valid, vector('existing', {})] }), /Duplicate/)
  assert.throws(() => writer.addTermVectors({ docs: {} }), /documents/)
  assert.equal(writer.commit().count('kept'), 1)
  writer.close()
  assert.throws(() => writer.addTermVectors(valid), /closed/)
  assert.throws(() => writer.updateTermVectors(valid), /closed/)
})
