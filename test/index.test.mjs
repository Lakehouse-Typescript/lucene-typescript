import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { CommitConflictError, IndexReader, IndexWriter, MemoryDirectory, q } from 'lucene-typescript'
import { FSDirectory } from 'lucene-typescript/node'

function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), 'lucene-ts-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
const ids = (r) => Array.from(r.documents(), (doc) => doc.id)
const hitIds = (r, query) => r.search(query, { limit: r.numDocs }).hits.map((h) => h.id)

test('commit and near-real-time readers retain their own live documents', () => {
  const dir = new MemoryDirectory()
  assert.throws(() => IndexReader.open(dir), /committed/)
  const writer = IndexWriter.open(dir, { mergeFactor: 0 })
  const empty = writer.commit()
  assert.equal(empty.generation, 1)
  assert.equal(empty.search(q.all()).totalHits, 0)
  assert.deepEqual(ids(IndexReader.deserialize(empty.serialize())), [])
  const tags = ['one', 'two']
  writer.addDocuments([
    { id: 'a', body: 'first shared', tags },
    { id: 'b', body: 'second shared' },
  ])
  tags[0] = 'modified'
  const near = writer.getReader()
  assert.equal(near.generation, 1)
  assert.equal(near.count('tags:one'), 1)
  assert.equal(IndexReader.open(dir).numDocs, 0)
  assert.throws(() => near.getDocument('a').tags.push('bad'))
  assert.throws(() => {
    near.getDocument('a').body = 'bad'
  })
  assert.throws(() => {
    near.segments.pop()
  })
  near.postings('body', 'first')[0].positions[0] = 500
  assert.equal(near.postings('body', 'first')[0].positions[0], 0)
  const first = writer.commit()
  assert.equal(first.generation, 2)
  assert.equal(writer.hasUncommittedChanges, false)
  assert.equal(writer.commit().generation, 2)
  assert.equal(writer.deleteDocument('missing'), false)
  writer.updateDocument({ id: 'a', body: 'replacement' })
  writer.updateDocument({ id: 'c', body: 'third' })
  const second = writer.commit()
  assert.deepEqual(ids(second), ['b', 'a', 'c'])
  assert.equal(second.maxDoc, 4)
  assert.equal(second.numDocs, 3)
  assert.equal(second.count('first'), 0)
  assert.equal(second.docFreq('body', 'first'), 1)
  assert.deepEqual([...second.terms('body')], ['replacement', 'second', 'shared', 'third'])
  const reopened = IndexReader.open(dir)
  assert.equal(reopened.getDocument('a').body, 'replacement')
  assert.deepEqual(ids(reopened), ids(second))
  assert.equal(writer.deleteDocuments('second OR third'), 2)
  assert.equal(writer.numDocs, 1)
  writer.forceMerge()
  assert.equal(writer.getReader().maxDoc, 1)
  writer.rollback()
  assert.equal(writer.hasUncommittedChanges, false)
  assert.equal(writer.numDocs, 3)
  writer.forceMerge()
  const merged = writer.commit()
  assert.equal(merged.maxDoc, 3)
  assert.equal(merged.docFreq('body', 'first'), 0)
  assert.equal(merged.segments.length, 1)
  for (const reader of [first, near]) {
    assert.equal(reader.getDocument('a').body, 'first shared')
    assert.equal(reader.count('shared'), 2)
  }
  assert.deepEqual(ids(empty), [])
  assert.equal(second.maxDoc, 4)
  writer.deleteDocuments(q.all())
  writer.close()
  writer.close()
  assert.deepEqual(IndexReader.open(dir).segments, [])
  assert.throws(() => writer.addDocument({ id: 'z' }), /closed/)
  assert.throws(() => writer.commit(), /closed/)
})

test('input validation precedes mutation and batches are all-or-nothing', () => {
  const w = new IndexWriter({ maxBufferedDocs: 1 })
  w.addDocument({ id: 'x', body: 'original' })
  w.commit()
  for (const doc of [
    {},
    { id: '' },
    { id: 1 },
    { id: 'x', a: NaN },
    { id: 'x', body: [1] },
    { id: 'x', body: {} },
    { id: 'x', body: undefined },
  ]) {
    assert.throws(() => w.updateDocument(doc))
  }
  assert.throws(() => w.addDocument({ id: 'x' }), /Duplicate/)
  assert.throws(() => w.addDocuments([{ id: 'a' }, { id: 'a' }]), /Duplicate/)
  assert.throws(() => w.addDocuments([{ id: 'a' }, { id: 'x' }]), /Duplicate/)
  assert.throws(() => w.addDocuments([{ id: 'a' }, { id: 'z', body: Infinity }]))
  assert.equal(w.numDocs, 1)
  assert.equal(w.hasUncommittedChanges, false)
  assert.equal(w.getReader().getDocument('x').body, 'original')
  for (const options of [
    { maxBufferedDocs: 0 },
    { mergeFactor: 1 },
    { fields: { id: {} } },
    { fields: { x: { boost: -1 } } },
    { fields: { x: { type: 'xyz' } } },
  ])
    assert.throws(() => new IndexWriter(options))
  assert.throws(() => w.forceMerge(0))
})

test('pending deletes, cloned readers and serialized snapshots have independent lifetimes', () => {
  const writer = new IndexWriter()
  writer.addDocument({ id: 'a', body: 'one' })
  assert.ok(writer.deleteDocument('a'))
  writer.addDocument({ id: 'a', body: 'two' })
  writer.updateDocument({ id: 'a', body: 'three' })
  const view = writer.getReader()
  const data = view.serialize()
  const restored = IndexReader.deserialize(data)
  data.fill(0)
  assert.equal(restored.count('three'), 1)
  assert.equal(restored.count('one'), 0)
  const other = IndexWriter.fromReader(restored)
  other.addDocument({ id: 'b', body: 'two' })
  other.deleteDocument('a')
  assert.deepEqual(ids(other.commit()), ['b'])
  assert.deepEqual(ids(view), ['a'])
  writer.rollback()
  assert.equal(writer.numDocs, 0)
  assert.equal(restored.numDocs, 1)
})

test('partial and full merges remap multi-field postings and retain unstored positions', () => {
  const schema = {
    fields: {
      private: { stored: false, stopWords: ['the'] },
      group: { type: 'keyword' },
      meta: { type: 'stored' },
    },
  }
  const writer = new IndexWriter({ ...schema, maxBufferedDocs: 2, mergeFactor: 0 })
  for (let i = 0; i < 23; i++)
    writer.addDocument({
      id: String(i),
      private: i % 2 ? 'a the b' : 'a b',
      group: 'G ' + (i % 3),
      meta: 'hidden',
    })
  const before = writer.commit()
  assert.equal(before.segments.length, 12)
  assert.equal(before.count('private:"a b"'), 12)
  assert.equal(before.getDocument('0').private, undefined)
  assert.equal(before.count('meta:hidden'), 0)
  assert.equal(before.count('group:"G 1"'), 8)
  writer.deleteDocuments(q.term('group', 'G 1'))
  writer.forceMerge(3)
  const partial = writer.commit()
  assert.equal(partial.segments.length, 3)
  assert.equal(partial.numDocs, 15)
  assert.equal(partial.maxDoc, 15)
  const postings = partial.postings('private', 'b')
  for (const [i, p] of postings.entries()) {
    assert.equal(p.docId, i)
    assert.deepEqual(p.positions, [Number(p.id) % 2 ? 2 : 1])
  }
  writer.forceMerge()
  const merged = IndexReader.deserialize(writer.commit().serialize())
  assert.deepEqual(merged.postings('private', 'b'), postings)
  assert.deepEqual(merged.search('private:"a the b"'), partial.search('private:"a the b"'))
  assert.deepEqual(merged.search('private:"a b"~1'), partial.search('private:"a b"~1'))
  assert.equal(before.numDocs, 23)
  assert.equal(merged.segments.length, 1)
})

test('automatic compaction limits runs and preserves tie ordering', () => {
  const writer = new IndexWriter({ mergeFactor: 3, maxBufferedDocs: 2 })
  const expected = Array.from({ length: 162 }, (_, i) => ({ id: String(i), body: 'x' }))
  writer.addDocuments(expected)
  const r = writer.commit()
  assert.equal(r.segments.length, 1)
  assert.deepEqual(
    hitIds(r, 'x'),
    expected.map((d) => d.id),
  )
  assert.equal(r.postings('body', 'x').length, expected.length)
})

for (const kind of ['memory', 'files'])
  test(kind + ' commits reject stale writers without losing changes', (t) => {
    const directory = kind === 'memory' ? new MemoryDirectory() : new FSDirectory(temporary(t))
    const first = IndexWriter.open(directory, { defaultField: 'text', fields: { tag: { type: 'keyword' } } })
    const stale = IndexWriter.open(directory)
    first.addDocument({ id: 'a', text: 'hello', tag: 'Hello world' })
    stale.addDocument({ id: 'b', text: 'lost' })
    first.commit()
    assert.throws(() => stale.commit(), CommitConflictError)
    assert.equal(stale.hasUncommittedChanges, true)
    assert.equal(stale.getReader().count('text:lost'), 1)
    assert.deepEqual(ids(IndexReader.open(directory)), ['a'])
    assert.throws(() => IndexWriter.open(directory, { defaultField: 'body' }), /Schema/)
    assert.throws(() => IndexWriter.open(directory, { fields: { tag: { type: 'text' } } }), /Schema/)
    const next = IndexWriter.open(directory, { maxBufferedDocs: 4 })
    next.addDocument({ id: 'b', text: 'hello', tag: 'Hello world' })
    next.close()
    const read = IndexReader.open(directory)
    assert.equal(read.count('hello'), 2)
    assert.equal(read.count('tag:"Hello world"'), 2)
    assert.equal(read.count('tag:Hello'), 0)
    const data = directory.read()
    data.manifest.fill(0)
    data.segments.values().next().value.fill(0)
    assert.equal(IndexReader.open(directory).count('hello'), 2)
  })

test('failed publish leaves previous generation visible and the staged commit retryable', () => {
  const dir = new MemoryDirectory()
  let fail = false
  const writer = IndexWriter.open({
    read: () => dir.read(),
    publish(generation, data) {
      if (fail) throw new Error('failed write')
      dir.publish(generation, data)
    },
  })
  writer.addDocument({ id: 'a', body: 'before' })
  const previous = writer.commit()
  writer.updateDocument({ id: 'a', body: 'after' })
  fail = true
  assert.throws(() => writer.commit(), /failed write/)
  assert.equal(writer.generation, 1)
  assert.equal(writer.hasUncommittedChanges, true)
  assert.deepEqual(ids(previous), ['a'])
  assert.equal(IndexReader.open(dir).count('before'), 1)
  fail = false
  assert.equal(writer.commit().generation, 2)
  assert.equal(IndexReader.open(dir).count('after'), 1)
})

test('disk commits reuse intact segment files, reject concurrent publication and reopen in another process', (t) => {
  const path = temporary(t)
  const directory = new FSDirectory(path)
  const writer = IndexWriter.open(directory)
  writer.addDocuments([
    { id: 'a', body: 'old' },
    { id: 'b', body: 'shared' },
  ])
  const r = writer.commit()
  const file = join(path, 'segment-1.lts')
  const stat = statSync(file)
  writer.deleteDocument('a')
  writer.addDocument({ id: 'c', body: 'new' })
  const lock = join(path, 'write.lock')
  writeFileSync(lock, 'in use')
  assert.throws(() => writer.commit(), CommitConflictError)
  assert.equal(IndexReader.open(directory).count('old'), 1)
  unlinkSync(lock)
  writer.commit()
  assert.equal(stat.ino, statSync(file).ino)
  assert.equal(stat.mtimeMs, statSync(file).mtimeMs)
  const source =
    "import {IndexReader} from 'lucene-typescript'; import {FSDirectory} from 'lucene-typescript/node'; console.log(IndexReader.open(new FSDirectory(process.argv[1])).search('new').hits[0].id)"
  assert.equal(
    execFileSync(process.execPath, ['--input-type=module', '-e', source, path], { encoding: 'utf8' }).trim(),
    'c',
  )
  writer.forceMerge()
  writer.commit()
  assert.deepEqual(readdirSync(path).sort(), ['index.lts', 'segment-3.lts'])
  assert.equal(r.count('old'), 1)
  assert.equal(IndexReader.open(directory).count('old'), 0)
  const bytes = readFileSync(join(path, 'segment-3.lts'))
  bytes[10] ^= 1
  writeFileSync(join(path, 'segment-3.lts'), bytes)
  assert.throws(() => IndexReader.open(directory), /checksum/)
  unlinkSync(join(path, 'segment-3.lts'))
  assert.throws(() => IndexReader.open(directory), /ENOENT/)
})

test('portable snapshot checks all bytes and supports special field names', () => {
  const writer = new IndexWriter()
  writer.addDocument(
    JSON.parse('{"id":"__proto__","constructor":"one","__proto__":"two","body":"\\ufefffox"}'),
  )
  const r = writer.commit()
  const bytes = r.serialize()
  const restored = IndexReader.deserialize(bytes)
  assert.equal(restored.count('constructor:one'), 1)
  assert.equal(restored.count('__proto__:two'), 1)
  assert.equal(restored.count('fox'), 1)
  assert.deepEqual(restored.serialize(), bytes)
  for (let i = 0; i < bytes.length; i++) {
    const copy = bytes.slice()
    copy[i] ^= 1
    assert.throws(() => IndexReader.deserialize(copy))
  }
  for (const n of [0, 1, 5, 12, bytes.length - 1])
    assert.throws(() => IndexReader.deserialize(bytes.slice(0, n)))
})

test('randomized updates, deletes, views, rollback and merge agree with an independent model', () => {
  let seed = 57210
  const rand = (n) => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 6) % n
  const words = ['red', 'blue', 'amber', 'gray', 'red', 'dog']
  let model = new Map(),
    saved = new Map()
  const dir = new MemoryDirectory()
  const opts = { maxBufferedDocs: 5, mergeFactor: 3 }
  let writer = IndexWriter.open(dir, opts)
  const views = []
  function verify(reader, expected) {
    assert.deepEqual([...reader.documents()], [...expected.values()])
    assert.equal(reader.numDocs, expected.size)
    const terms = new Set()
    for (const { body } of expected.values()) for (const t of body.split(' ')) terms.add(t)
    assert.deepEqual([...reader.terms('body')], [...terms].sort())
    for (const t of terms) {
      const matches = []
      for (const { id, body } of expected.values()) {
        const positions = body.split(' ').flatMap((word, i) => (word === t ? [i] : []))
        if (positions.length) matches.push([id, positions])
      }
      assert.deepEqual(
        reader.postings('body', t).map((p) => [p.id, p.positions]),
        matches,
      )
      assert.deepEqual(hitIds(reader, t).sort(), matches.map(([id]) => id).sort())
    }
    for (const phrase of ['red blue', 'red red', 'dog amber gray']) {
      const wanted = Array.from(expected.values())
        .filter((d) => (' ' + d.body + ' ').includes(' ' + phrase + ' '))
        .map((d) => d.id)
        .sort()
      assert.deepEqual(hitIds(reader, q.phrase('body', phrase)).sort(), wanted)
    }
  }
  for (let i = 0; i < 800; i++) {
    const id = String(rand(44))
    const op = rand(30)
    if (op < 17) {
      const doc = {
        id,
        body: Array.from({ length: rand(10) + 1 }, () => words[rand(words.length)]).join(' '),
      }
      writer.updateDocument(doc)
      model.delete(id)
      model.set(id, doc)
    } else if (op < 23) assert.equal(writer.deleteDocument(id), model.delete(id))
    else if (op < 25) writer.forceMerge(rand(4) + 1)
    else if (op < 28) {
      const r = writer.commit()
      saved = new Map(model)
      verify(IndexReader.open(dir), saved)
      if (rand(4) === 0) views.push([r, saved])
      writer = IndexWriter.open(dir, opts)
    } else if (op === 28) {
      writer.rollback()
      model = new Map(saved)
    } else verify(IndexReader.deserialize(writer.getReader().serialize()), model)
    assert.equal(writer.numDocs, model.size)
  }
  verify(writer.getReader(), model)
  for (const [reader, expected] of views) verify(reader, expected)
})

test('automatic merges bound alternating batch sizes without reordering documents', () => {
  const writer = new IndexWriter({ mergeFactor: 3 })
  const expected = []
  for (let i = 0; i < 200; i++) {
    for (let j = 0; j < (i % 2 ? 1 : 12); j++) {
      const id = i + '.' + j
      writer.addDocument({ id, body: 'same' })
      expected.push(id)
    }
    writer.commit()
  }
  const reader = writer.getReader()
  assert.ok(reader.segments.length <= 14)
  assert.deepEqual(hitIds(reader, 'same'), expected)
})

test('document identity is read exactly once and survives serialization', () => {
  const w = new IndexWriter()
  let calls = 0
  const accessor = {
    get id() {
      calls++
      return 'key-' + calls
    },
    body: 'value',
  }
  const hidden = Object.defineProperty({ body: 'hidden' }, 'id', { value: 'hidden-id' })
  w.addDocuments([accessor, hidden])
  assert.equal(calls, 1)
  const reader = IndexReader.deserialize(w.commit().serialize())
  assert.deepEqual(ids(reader), ['key-1', 'hidden-id'])
  assert.deepEqual(hitIds(reader, 'hidden'), ['hidden-id'])
  assert.equal(reader.getDocument('key-1').body, 'value')
})

test('query deletion applies only after successful evaluation', () => {
  const writer = new IndexWriter()
  writer.addDocuments([
    { id: 'one', body: 'fox' },
    { id: 'two', body: 'dog' },
  ])
  writer.commit()
  const query = q.boolean({ should: [q.boost(q.all(), 3e38), q.boost(q.prefix('body', 'dog'), 3e38)] })
  assert.throws(() => writer.deleteDocuments(query), /score/)
  assert.deepEqual(ids(writer.getReader()), ['one', 'two'])
  assert.equal(writer.hasUncommittedChanges, false)
})
