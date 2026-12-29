import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IndexReader, IndexWriter, MemoryDirectory, CommitConflictError } from 'lucene-typescript'
import { FSDirectory } from 'lucene-typescript/node'

function directory(t) {
  const path = fs.mkdtempSync(join(tmpdir(), 'lucene-directory-'))
  t.after(() => fs.rmSync(path, { recursive: true, force: true }))
  return new FSDirectory(path)
}

// Force exact interleavings in this test process instead of relying on timing.
function intercept(method, run, check) {
  const original = fs[method]
  fs[method] = (...args) => run(original, ...args)
  syncBuiltinESMExports()
  try {
    check()
  } finally {
    fs[method] = original
    syncBuiltinESMExports()
  }
}

test('a concurrent replacement between manifest and segment reads restarts the open', (t) => {
  const dir = directory(t)
  const writer = IndexWriter.open(dir)
  writer.addDocument({ id: 'a', body: 'first' })
  writer.commit()
  let swaps = 0
  const replace = (read, path, ...args) => {
    if (path === join(dir.path, 'segment-1.lts')) {
      swaps++
      writer.updateDocument({ id: 'a', body: 'second' })
      writer.commit()
    }
    return read(path, ...args)
  }
  intercept('readFileSync', replace, () => {
    const reader = IndexReader.open(dir)
    assert.equal(reader.generation, 2)
    assert.equal(reader.getDocument('a').body, 'second')
  })
  assert.equal(swaps, 1)
})

test('rapid replacement eventually reports contention, then a later open succeeds', (t) => {
  const dir = directory(t)
  const writer = IndexWriter.open(dir)
  writer.addDocument({ id: 'a', body: 'first' })
  writer.commit()
  const replace = (read, path, ...args) => {
    if (path.startsWith(join(dir.path, 'segment-'))) {
      writer.updateDocument({ id: 'a', body: 'generation ' + (writer.generation + 1) })
      writer.commit()
    }
    return read(path, ...args)
  }
  intercept('readFileSync', replace, () => assert.throws(() => IndexReader.open(dir), CommitConflictError))
  assert.equal(IndexReader.open(dir).generation, writer.generation)
})

test('an interrupted manifest rename retains the old commit and permits a retry', (t) => {
  const dir = directory(t)
  const writer = IndexWriter.open(dir)
  writer.addDocument({ id: 'a', body: 'first' })
  writer.commit()
  writer.updateDocument({ id: 'a', body: 'second' })
  const fail = (rename, from, to) => {
    if (to === join(dir.path, 'index.lts')) throw new Error('interrupted rename')
    rename(from, to)
  }
  intercept('renameSync', fail, () => assert.throws(() => writer.commit(), /interrupted rename/))
  assert.equal(IndexReader.open(dir).count('first'), 1)
  assert.ok(fs.readdirSync(dir.path).every((name) => name.endsWith('.lts')))
  assert.equal(writer.commit().generation, 2)
  assert.equal(IndexReader.open(dir).count('second'), 1)
})

test('failure to reclaim a busy retired file leaves the published commit readable', (t) => {
  const dir = directory(t)
  const writer = IndexWriter.open(dir)
  writer.addDocument({ id: 'a', body: 'old' })
  writer.commit()
  writer.updateDocument({ id: 'a', body: 'current' })
  const busy = (unlink, path) => {
    if (path === join(dir.path, 'segment-1.lts'))
      throw Object.assign(new Error('file busy'), { code: 'EBUSY' })
    unlink(path)
  }
  intercept('unlinkSync', busy, () => writer.commit())
  assert.equal(IndexReader.open(dir).count('current'), 1)
  assert.ok(fs.existsSync(join(dir.path, 'segment-1.lts')))
})

test('publication validates generations, segment identities and lock creation failures', (t) => {
  const dir = directory(t)
  const reference = new MemoryDirectory()
  const alternate = IndexWriter.open(reference)
  alternate.addDocument({ id: 'other' })
  alternate.commit()
  const first = reference.read()
  const incomplete = { ...first, segments: new Map() }
  assert.throws(() => dir.publish(0, incomplete), /Missing segment/)
  const writer = IndexWriter.open(dir)
  writer.addDocument({ id: 'one' })
  writer.commit()
  assert.throws(() => dir.publish(1, first), /generation/)
  alternate.addDocument({ id: 'second' })
  alternate.commit()
  assert.throws(() => dir.publish(1, reference.read()), /Immutable/)
  assert.equal(IndexReader.open(dir).getDocument('one').id, 'one')
  const gone = directory(t)
  fs.rmdirSync(gone.path)
  assert.throws(() => gone.publish(0, first), /ENOENT/)
})
