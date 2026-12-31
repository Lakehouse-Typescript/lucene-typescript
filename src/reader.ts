import type { Document, SchemaOptions } from './analysis.js'
import { BM25Similarity, type BM25Options } from './bm25.js'
import { decode, type Directory, pack, type Snapshot, unpack } from './directory.js'
import { docFreq, fieldStats, type FieldStatistics, Planner, type ScoreDetail } from './planner.js'
import { parseQuery, type Query } from './query.js'
import type { Leaf } from './segment.js'
import { compareTerms, Heap, integer, mergeSorted, nonnegative, string } from './util.js'

export interface SegmentInfo {
  readonly id: number
  readonly maxDoc: number
  readonly numDocs: number
  readonly deletedDocs: number
  readonly fields: readonly string[]
}

export interface Posting {
  readonly id: string
  readonly docId: number
  readonly frequency: number
  readonly positions: readonly number[]
}

export interface ScoreDoc {
  readonly id?: string
  readonly score: number
  readonly docId: number
}

export interface SearchHit extends ScoreDoc {
  readonly id: string
  readonly document: Document
}

export interface SearchOptions {
  readonly limit?: number
  readonly offset?: number
  readonly after?: ScoreDoc
  /** Use Unicode scalar order of the stored ID for score ties across snapshots. */
  readonly tieBreak?: 'docId' | 'id'
}

export interface SearchResult {
  readonly totalHits: number
  readonly hits: readonly SearchHit[]
}

export interface Explanation {
  readonly matched: boolean
  readonly score: number
  readonly details: readonly ScoreDetail[]
}

const snapshots = new WeakMap<IndexReader, Snapshot>()
export function snapshotOf(reader: IndexReader): Snapshot {
  const snapshot = snapshots.get(reader)
  if (!snapshot) throw new TypeError('Invalid index reader')
  return snapshot
}

function locate(snapshot: Snapshot, id: string): { leaf: Leaf; doc: number } | undefined {
  string(id, 'document id', false)
  for (const leaf of snapshot.leaves) {
    const list = leaf.segment.fields.get('id')!.postings(id)
    if (list) for (const doc of list.docs) if (!leaf.deleted.has(doc)) return { leaf, doc }
  }
  return undefined
}

export class IndexReader {
  readonly generation: number
  readonly numDocs: number
  readonly maxDoc: number
  readonly segments: readonly SegmentInfo[]
  readonly schema: Required<SchemaOptions>
  private constructor(snapshot: Snapshot) {
    snapshots.set(this, snapshot)
    this.generation = snapshot.generation
    this.schema = snapshot.schema.options
    this.segments = Object.freeze(
      snapshot.leaves.map(({ segment, deleted }) =>
        Object.freeze({
          id: segment.id,
          maxDoc: segment.documents.length,
          numDocs: segment.documents.length - deleted.size,
          deletedDocs: deleted.size,
          fields: Object.freeze(Array.from(segment.fields.keys())),
        }),
      ),
    )
    this.numDocs = this.segments.reduce((n, s) => n + s.numDocs, 0)
    this.maxDoc = this.segments.reduce((n, s) => n + s.maxDoc, 0)
    Object.freeze(this)
  }
  /** @internal */
  static fromSnapshot(snapshot: Snapshot): IndexReader {
    return new IndexReader(snapshot)
  }
  static open(directory: Directory): IndexReader {
    const data = directory.read()
    if (!data) throw new Error('Directory has no committed index')
    return new IndexReader(decode(data))
  }
  serialize(): Uint8Array {
    return pack(snapshotOf(this))
  }
  static deserialize(bytes: Uint8Array): IndexReader {
    return new IndexReader(unpack(bytes))
  }
  getDocument(id: string): Document | undefined {
    const location = locate(snapshotOf(this), id)
    return location?.leaf.segment.documents[location.doc]
  }
  *documents(): Generator<Document> {
    for (const { segment, deleted } of snapshotOf(this).leaves) {
      for (let i = 0; i < segment.documents.length; i++) if (!deleted.has(i)) yield segment.documents[i]
    }
  }
  fieldStats(field: string): FieldStatistics {
    return fieldStats(snapshotOf(this), field)
  }
  docFreq(field: string, term: string): number {
    const snapshot = snapshotOf(this)
    return docFreq(snapshot, field, snapshot.schema.field(field).normalize(term))
  }
  *terms(field: string, prefix = ''): Generator<string> {
    const snapshot = snapshotOf(this)
    const normalized = snapshot.schema.field(field).normalize(prefix)
    function* live({ segment, deleted }: Leaf) {
      const index = segment.fields.get(field)
      if (!index) return
      for (const [term, ordinal] of index.dictionary.entries(normalized)) {
        if (!deleted.size || index.lists[ordinal].docs.some((doc) => !deleted.has(doc))) yield term
      }
    }
    let previous: string | undefined
    for (const key of mergeSorted(snapshot.leaves.map(live), compareTerms)) {
      if (key !== previous) yield key
      previous = key
    }
  }
  postings(field: string, term: string): Posting[] {
    const snapshot = snapshotOf(this)
    const key = snapshot.schema.field(field).normalize(term)
    const result: Posting[] = []
    let base = 0
    for (const { segment, deleted } of snapshot.leaves) {
      const list = segment.fields.get(field)?.postings(key)
      if (list)
        for (let i = 0; i < list.docFreq; i++) {
          const doc = list.docs[i]
          if (!deleted.has(doc))
            result.push({
              id: segment.documents[doc].id,
              docId: base + doc,
              frequency: list.freq(i),
              positions: Array.from(list.at(i)),
            })
        }
      base += segment.documents.length
    }
    return result
  }
  search(query: Query | string, options?: SearchOptions): SearchResult {
    return new IndexSearcher(this).search(query, options)
  }
  count(query: Query | string): number {
    return new IndexSearcher(this).count(query)
  }
  explain(query: Query | string, id: string): Explanation {
    return new IndexSearcher(this).explain(query, id)
  }
}

function order(a: ScoreDoc, b: ScoreDoc, byId: boolean): number {
  return b.score - a.score || (byId ? compareTerms(a.id!, b.id!) : a.docId - b.docId)
}

export class IndexSearcher {
  readonly #snapshot: Snapshot
  readonly #planner: Planner
  constructor(
    readonly reader: IndexReader,
    options: BM25Options = {},
  ) {
    this.#snapshot = snapshotOf(reader)
    this.#planner = new Planner(this.#snapshot, new BM25Similarity(options))
  }
  private plan(input: Query | string, needsScores = true) {
    return this.#planner.compile(
      typeof input === 'string' ? parseQuery(input, this.reader.schema.defaultField) : input,
      needsScores,
    )
  }
  /** Iterate matches in increasing, snapshot-local document order. */
  *matches(input: Query | string): Generator<SearchHit> {
    const plan = this.plan(input)
    let base = 0
    for (const leaf of this.#snapshot.leaves) {
      for (const { doc, score } of plan(leaf)) {
        const document = leaf.segment.documents[doc]
        yield { id: document.id, document, docId: base + doc, score }
      }
      base += leaf.segment.documents.length
    }
  }
  search(
    input: Query | string,
    { limit = 10, offset = 0, after, tieBreak = 'docId' }: SearchOptions = {},
  ): SearchResult {
    if (tieBreak !== 'docId' && tieBreak !== 'id') throw new TypeError('Expected tieBreak to be docId or id')
    const byId = tieBreak === 'id'
    integer(limit, 'limit')
    integer(offset, 'offset')
    if (after !== undefined) {
      integer(after.docId, 'after.docId')
      nonnegative(after.score, 'after.score')
      if (byId) string(after.id, 'after.id', false)
      if (offset) throw new RangeError('Choose after or offset')
    }
    let totalHits = 0
    const keep = limit ? Math.min(this.reader.numDocs, limit + offset) : 0
    const top = new Heap<SearchHit>((a, b) => order(b, a, byId))
    const plan = this.plan(input, keep > 0)
    let base = 0
    for (const leaf of this.#snapshot.leaves) {
      const documents = leaf.segment.documents
      const accept = (doc: number, score: number) => {
        // Visits follow increasing docId, so a later tie cannot displace a docId winner.
        if (top.size === keep && (score < top.top.score || (!byId && score === top.top.score))) return
        const document = documents[doc]
        const hit = { id: document.id, document, docId: base + doc, score }
        if (after && order(hit, after, byId) <= 0) return
        if (top.size < keep) top.push(hit)
        else if (order(hit, top.top, byId) < 0) top.replace(hit)
      }
      if (plan.collect) totalHits += plan.collect(leaf, keep ? accept : undefined)
      else
        for (const { doc, score } of plan(leaf)) {
          totalHits++
          if (keep) accept(doc, score)
        }
      base += documents.length
    }
    const hits: SearchHit[] = []
    while (top.size > offset) hits.push(top.pop())
    return { totalHits, hits: hits.reverse() }
  }
  count(input: Query | string): number {
    return this.search(input, { limit: 0 }).totalHits
  }
  explain(input: Query | string, id: string): Explanation {
    const plan = this.plan(input)
    const location = locate(this.#snapshot, id)
    if (location)
      for (const row of plan(location.leaf, location.doc)) {
        return { matched: true, score: row.score, details: row.details ?? [] }
      }
    return { matched: false, score: 0, details: [] }
  }
}
