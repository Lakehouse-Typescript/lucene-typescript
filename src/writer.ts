import { type Document, type Prepared, Schema, type SchemaOptions } from './analysis.js'
import { decode, type Directory, encode, type Snapshot } from './directory.js'
import type { Query } from './query.js'
import { IndexReader, IndexSearcher, snapshotOf } from './reader.js'
import { Segment } from './segment.js'
import { prepareTermVectors, type TermVectorDocument, type TermVectorResponse } from './term-vectors.js'
import { integer, string } from './util.js'

export interface WriterOptions extends SchemaOptions {
  readonly maxBufferedDocs?: number
  /** Set to zero for explicit merges only. */
  readonly mergeFactor?: number
}

type MutableLeaf = { segment: Segment; deleted: Set<number> }
type Location = { leaf: MutableLeaf; index: number }

export class IndexWriter {
  readonly #directory: Directory | undefined
  readonly #bufferSize: number
  readonly #factor: number
  readonly #pending = new Map<string, Prepared>()
  readonly #locations = new Map<string, Location>()
  #base: Snapshot
  #leaves: MutableLeaf[] = []
  #nextId = 1
  #dirty = false
  #closed = false

  constructor(options: WriterOptions = {}, directory?: Directory) {
    this.#bufferSize = integer(options.maxBufferedDocs ?? 1024, 'maxBufferedDocs', 1)
    this.#factor = integer(options.mergeFactor ?? 8, 'mergeFactor')
    if (this.#factor === 1) throw new RangeError('mergeFactor must be zero or at least two')
    this.#directory = directory
    const data = directory?.read()
    this.#base = data ? decode(data) : { generation: 0, nextId: 1, schema: new Schema(options), leaves: [] }
    if (data && (options.defaultField !== undefined || options.fields !== undefined)) {
      const schema = new Schema({ ...this.#base.schema.options, ...options })
      const current = this.#base.schema.options
      if (
        schema.options.defaultField !== current.defaultField ||
        Object.keys(schema.options.fields).length !== Object.keys(current.fields).length ||
        Object.entries(schema.options.fields).some(
          ([name, config]) => JSON.stringify(current.fields[name]) !== JSON.stringify(config),
        )
      )
        throw new Error('Schema differs from the committed index')
    }
    this.restore(this.#base)
  }
  static open(directory: Directory, options: WriterOptions = {}): IndexWriter {
    return new IndexWriter(options, directory)
  }
  static fromReader(
    reader: IndexReader,
    options: Pick<WriterOptions, 'maxBufferedDocs' | 'mergeFactor'> = {},
  ): IndexWriter {
    const writer = new IndexWriter(options)
    writer.restore(snapshotOf(reader))
    return writer
  }
  private restore(snapshot: Snapshot) {
    this.#base = snapshot
    this.#pending.clear()
    this.#locations.clear()
    this.#nextId = snapshot.nextId
    this.#leaves = snapshot.leaves.map(({ segment, deleted }) => ({ segment, deleted: new Set(deleted) }))
    this.#leaves.forEach((leaf) => this.register(leaf))
    this.#dirty = false
  }
  private register(leaf: MutableLeaf) {
    leaf.segment.documents.forEach(({ id }, index) => {
      if (!leaf.deleted.has(index)) this.#locations.set(id, { leaf, index })
    })
  }
  private ensureOpen() {
    if (this.#closed) throw new Error('Writer is closed')
  }
  get numDocs(): number {
    return this.#locations.size + this.#pending.size
  }
  get hasUncommittedChanges(): boolean {
    return this.#dirty
  }
  get generation(): number {
    return this.#base.generation
  }

  addDocument(input: Document): void {
    this.ensureOpen()
    const prepared = this.#base.schema.prepare(input)
    const id = prepared.document.id
    if (this.#pending.has(id) || this.#locations.has(id)) throw new Error('Duplicate document id: ' + id)
    this.stage(prepared)
  }
  /** Validate the entire batch before admitting any document. */
  addDocuments(inputs: Iterable<Document>): void {
    this.addBatch(inputs, (input) => this.#base.schema.prepare(input))
  }
  /** Import positional termvectors or a complete mtermvectors batch without the source documents. */
  addTermVectors(response: TermVectorResponse): void {
    const inputs = 'docs' in response ? response.docs : [response]
    if (!Array.isArray(inputs)) {
      throw new TypeError('Expected term vector documents')
    }
    this.addBatch(inputs, (input) => prepareTermVectors(this.#base.schema, input))
  }
  private addBatch<T>(inputs: Iterable<T>, prepare: (input: T) => Prepared): void {
    this.ensureOpen()
    const batch: Prepared[] = [],
      ids = new Set<string>()
    for (const input of inputs) {
      const prepared = prepare(input)
      const id = prepared.document.id
      if (ids.has(id) || this.#pending.has(id) || this.#locations.has(id))
        throw new Error('Duplicate document id: ' + id)
      ids.add(id)
      batch.push(prepared)
    }
    for (const prepared of batch) this.stage(prepared)
  }
  private stage(prepared: Prepared) {
    this.#pending.set(prepared.document.id, prepared)
    this.#dirty = true
    if (this.#pending.size >= this.#bufferSize) this.flush()
  }
  updateDocument(input: Document): void {
    this.ensureOpen()
    this.replace(this.#base.schema.prepare(input))
  }
  /** Replace one document after validating its vectors. */
  updateTermVectors(input: TermVectorDocument): void {
    this.ensureOpen()
    this.replace(prepareTermVectors(this.#base.schema, input))
  }
  private replace(prepared: Prepared): void {
    this.deleteDocument(prepared.document.id)
    this.stage(prepared)
  }
  deleteDocument(id: string): boolean {
    this.ensureOpen()
    string(id, 'document id', false)
    const at = this.#locations.get(id)
    if (at) {
      at.leaf.deleted.add(at.index)
      this.#locations.delete(id)
    } else if (!this.#pending.delete(id)) return false
    this.#dirty = true
    return true
  }
  deleteDocuments(query: Query | string): number {
    const searcher = new IndexSearcher(this.getReader())
    // Finish query evaluation before changing any deletion masks.
    const ids = Array.from(searcher.matches(query), (hit) => hit.id)
    for (const id of ids) this.deleteDocument(id)
    return ids.length
  }
  private merge(start: number, count: number) {
    const merged = Segment.merge(this.#nextId++, this.#leaves.slice(start, start + count))
    const leaf = { segment: merged, deleted: new Set<number>() }
    this.#leaves.splice(start, count, leaf)
    this.register(leaf)
    this.#dirty = true
  }
  flush(): void {
    this.ensureOpen()
    this.#leaves = this.#leaves.filter((leaf) => leaf.deleted.size < leaf.segment.documents.length)
    if (!this.#pending.size) return
    const segment = Segment.build(this.#nextId++, Array.from(this.#pending.values()))
    const leaf = { segment, deleted: new Set<number>() }
    this.#leaves.push(leaf)
    this.register(leaf)
    this.#pending.clear()
    // Compact a run of adjacent similarly sized segments, preserving doc order.
    const factor = this.#factor
    if (!factor) return
    const tier = (n: number) => Math.floor(Math.log(n) / Math.log(factor) + 1e-10)
    const budget = (factor - 1) * (1 + tier(this.numDocs))
    const size = (leaf: MutableLeaf) => leaf.segment.documents.length - leaf.deleted.size
    while (this.#leaves.length >= factor) {
      const start = this.#leaves.length - factor
      const group = this.#leaves.slice(start)
      const level = tier(size(group[0]))
      if (group.every((l) => tier(size(l)) === level)) {
        this.merge(start, factor)
        continue
      }
      if (this.#leaves.length <= budget) break
      // Alternating flush sizes can prevent any same-tier run from forming.
      // Bound the segment count by merging the cheapest adjacent window.
      let best = start,
        cost = group.reduce((n, leaf) => n + size(leaf), 0),
        smallest = cost
      for (let i = start - 1; i >= 0; i--) {
        cost += size(this.#leaves[i]) - size(this.#leaves[i + factor])
        if (cost < smallest) {
          smallest = cost
          best = i
        }
      }
      this.merge(best, factor)
    }
  }
  forceMerge(maxSegments = 1): void {
    this.ensureOpen()
    integer(maxSegments, 'maxSegments', 1)
    this.flush()
    let groups = Math.min(maxSegments, this.#leaves.length)
    for (let i = 0; groups > 0; i++, groups--) {
      const count = Math.ceil((this.#leaves.length - i) / groups)
      if (count > 1 || this.#leaves[i].deleted.size) this.merge(i, count)
    }
  }
  private snapshot(generation: number): Snapshot {
    return {
      generation,
      schema: this.#base.schema,
      nextId: this.#nextId,
      leaves: this.#leaves.map(({ segment, deleted }) => ({ segment, deleted: new Set(deleted) })),
    }
  }
  getReader(): IndexReader {
    this.flush()
    return IndexReader.fromSnapshot(this.snapshot(this.generation))
  }
  commit(): IndexReader {
    this.flush()
    if (this.#dirty || !this.generation) {
      const next = this.snapshot(this.generation + 1)
      this.#directory?.publish(this.generation, encode(next))
      this.#base = next
      this.#dirty = false
    }
    return IndexReader.fromSnapshot(this.#base)
  }
  rollback(): void {
    this.ensureOpen()
    this.restore(this.#base)
  }
  close(): void {
    if (this.#closed) return
    this.commit()
    this.#closed = true
  }
}
