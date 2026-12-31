import { copyDocument, type Document, type Prepared } from './analysis.js'
import { encodeNorm } from './bm25.js'
import { check, Decoder, Encoder } from './codec.js'
import { FST } from './fst.js'
import { compareTerms, lowerBound, mergeSorted } from './util.js'

export class Postings {
  constructor(
    readonly docs: Uint32Array,
    readonly starts: Uint32Array,
    readonly positions: Uint32Array,
  ) {}
  get docFreq(): number {
    return this.docs.length
  }
  hasLiveDocs(deleted: ReadonlySet<number>): boolean {
    return this.docFreq > deleted.size || this.docs.some((doc) => !deleted.has(doc))
  }
  freq(i: number): number {
    return this.starts[i + 1] - this.starts[i]
  }
  at(i: number): Uint32Array {
    return this.positions.subarray(this.starts[i], this.starts[i + 1])
  }
  find(doc: number, from = 0): number {
    return this.docs[from] === doc ? from : lowerBound(this.docs, doc, from)
  }
}

class PostingBuilder {
  readonly docs: number[] = []
  private readonly starts: number[] = []
  private readonly positions: number[] = []
  add(doc: number, position: number) {
    if (this.docs[this.docs.length - 1] !== doc) {
      this.docs.push(doc)
      this.starts.push(this.positions.length)
    }
    this.positions.push(position)
  }
  finish(): Postings {
    this.starts.push(this.positions.length)
    return new Postings(
      Uint32Array.from(this.docs),
      Uint32Array.from(this.starts),
      Uint32Array.from(this.positions),
    )
  }
}

export class FieldIndex {
  readonly norms: Uint8Array
  readonly docCount: number
  readonly totalTermFreq: number
  constructor(
    readonly dictionary: FST,
    readonly lists: Postings[],
    maxDoc: number,
  ) {
    const lengths = new Uint32Array(maxDoc)
    let total = 0,
      count = 0
    for (const list of lists) {
      total += list.positions.length
      for (let i = 0; i < list.docFreq; i++) {
        const doc = list.docs[i]
        if (!lengths[doc]) count++
        lengths[doc] += list.freq(i)
      }
    }
    this.totalTermFreq = total
    this.docCount = count
    this.norms = Uint8Array.from(lengths, encodeNorm)
  }
  postings(term: string): Postings | undefined {
    const ordinal = this.dictionary.get(term)
    return ordinal === undefined ? undefined : this.lists[ordinal]
  }
  static build(entries: Iterable<readonly [string, Postings]>, maxDoc: number): FieldIndex {
    const lists: Postings[] = []
    function* ordinals(): Generator<[string, number]> {
      for (const [term, list] of entries) {
        yield [term, lists.length]
        lists.push(list)
      }
    }
    return new FieldIndex(FST.fromSorted(ordinals()), lists, maxDoc)
  }
}

export interface Leaf {
  readonly segment: Segment
  readonly deleted: ReadonlySet<number>
}

export class Segment {
  constructor(
    readonly id: number,
    readonly documents: readonly Document[],
    readonly fields: ReadonlyMap<string, FieldIndex>,
  ) {}

  static build(id: number, batch: Prepared[]): Segment {
    const pending = new Map<string, Map<string, PostingBuilder>>()
    const documents = batch.map(({ document, fields }, doc) => {
      for (const [name, tokens] of fields) {
        let terms = pending.get(name)
        if (!terms) pending.set(name, (terms = new Map()))
        for (const { term, position } of tokens) {
          let postings = terms.get(term)
          if (!postings) terms.set(term, (postings = new PostingBuilder()))
          postings.add(doc, position)
        }
      }
      return document
    })
    const indexes = new Map<string, FieldIndex>()
    for (const [name, terms] of pending) {
      function* sorted(): Generator<[string, Postings]> {
        for (const term of Array.from(terms.keys()).sort(compareTerms))
          yield [term, terms.get(term)!.finish()]
      }
      indexes.set(name, FieldIndex.build(sorted(), documents.length))
    }
    return new Segment(id, documents, indexes)
  }

  // Remap live doc IDs once. A k-way term merge copies positions directly,
  // which also preserves fields that have no stored representation.
  static merge(id: number, leaves: readonly Leaf[]): Segment {
    const documents: Document[] = []
    const names = new Set<string>()
    const remaps = leaves.map(({ segment, deleted }) => {
      for (const field of segment.fields.keys()) names.add(field)
      return Int32Array.from(segment.documents, (doc, i) => (deleted.has(i) ? -1 : documents.push(doc) - 1))
    })
    const fields = new Map<string, FieldIndex>()
    for (const name of names) {
      function* stream(leaf: Leaf, index: number) {
        const field = leaf.segment.fields.get(name)
        if (!field) return
        for (const [term, ord] of field.dictionary.entries())
          yield { term, list: field.lists[ord], remap: remaps[index] }
      }
      function* entries(): Generator<[string, Postings]> {
        let current = '',
          builder = new PostingBuilder()
        for (const { term, list, remap } of mergeSorted(leaves.map(stream), (a, b) =>
          compareTerms(a.term, b.term),
        )) {
          if (term !== current) {
            if (builder.docs.length) yield [current, builder.finish()]
            current = term
            builder = new PostingBuilder()
          }
          for (let i = 0; i < list.docFreq; i++) {
            const doc = remap[list.docs[i]]
            if (doc >= 0)
              for (let j = list.starts[i]; j < list.starts[i + 1]; j++) builder.add(doc, list.positions[j])
          }
        }
        if (builder.docs.length) yield [current, builder.finish()]
      }
      const field = FieldIndex.build(entries(), documents.length)
      if (field.docCount) fields.set(name, field)
    }
    return new Segment(id, documents, fields)
  }

  serialize(): Uint8Array {
    const out = new Encoder('SEG1')
    out.uint(this.id)
    out.uint(this.documents.length)
    for (const doc of this.documents) out.text(JSON.stringify(doc))
    out.uint(this.fields.size)
    for (const [name, field] of this.fields) {
      out.text(name)
      out.bytes(field.dictionary.serialize())
      out.uint(field.lists.length)
      for (const list of field.lists) {
        out.uint(list.docFreq)
        out.uint(list.positions.length)
        let previous = -1
        for (let i = 0; i < list.docFreq; i++) {
          const doc = list.docs[i]
          out.uint(doc - previous - 1)
          out.uint(list.freq(i) - 1)
          previous = doc
          let last = -1
          for (let j = list.starts[i]; j < list.starts[i + 1]; j++) {
            out.uint(list.positions[j] - last - 1)
            last = list.positions[j]
          }
        }
      }
    }
    return out.finish()
  }

  static deserialize(bytes: Uint8Array): Segment {
    const input = new Decoder(bytes, 'SEG1')
    const id = input.uint()
    const documents = Array.from({ length: input.count() }, () => copyDocument(JSON.parse(input.text())))
    const fields = new Map<string, FieldIndex>()
    const fieldCount = input.count()
    for (let f = 0; f < fieldCount; f++) {
      const name = input.text()
      check(name && !fields.has(name))
      const dictionary = FST.deserialize(input.bytes())
      const count = input.count(5)
      check(count && dictionary.size === count)
      let expected = 0
      for (const [, ordinal] of dictionary.entries()) check(ordinal === expected++)
      const lists: Postings[] = []
      for (let j = 0; j < count; j++) {
        const df = input.count(3),
          tf = input.count()
        check(df && df <= documents.length && tf >= df)
        const docs = new Uint32Array(df),
          starts = new Uint32Array(df + 1),
          positions = new Uint32Array(tf)
        let doc = -1,
          cursor = 0
        for (let i = 0; i < df; i++) {
          doc += input.uint() + 1
          const freq = input.uint() + 1
          check(doc < documents.length && cursor + freq <= tf)
          docs[i] = doc
          starts[i] = cursor
          let position = -1
          for (let p = 0; p < freq; p++) {
            position += input.uint() + 1
            check(position <= 0x7fffffff)
            positions[cursor++] = position
          }
        }
        check(cursor === tf)
        starts[df] = tf
        lists.push(new Postings(docs, starts, positions))
      }
      fields.set(name, new FieldIndex(dictionary, lists, documents.length))
    }
    input.end()
    const ids = fields.get('id')
    check(ids && ids.totalTermFreq === documents.length && ids.docCount === documents.length)
    for (let i = 0; i < documents.length; i++) {
      const postings = ids.postings(documents[i].id)
      check(postings && postings.docs[postings.find(i)] === i)
    }
    return new Segment(id, documents, fields)
  }
}
