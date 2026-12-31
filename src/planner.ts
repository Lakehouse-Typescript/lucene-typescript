import type { Analyzer } from './analysis.js'
import { type BM25Similarity, decodeNorm } from './bm25.js'
import type { Snapshot } from './directory.js'
import { editOptions } from './fst.js'
import { phraseMatcher } from './phrase.js'
import { q, type FuzzyOptions, type Query } from './query.js'
import type { FieldIndex, Leaf, Postings } from './segment.js'
import { compareTerms, Heap, integer, mergeSorted, nonnegative, string } from './util.js'

export interface FieldStatistics {
  readonly docCount: number
  readonly totalTermFreq: number
  readonly averageLength: number
}

export interface ScoreDetail {
  readonly type: 'term' | 'phrase' | 'prefix' | 'all'
  readonly score: number
  readonly boost: number
  readonly field?: string
  readonly terms?: readonly string[]
  readonly frequency?: number
  readonly length?: number
  readonly averageLength?: number
  readonly docCount?: number
  readonly docFreqs?: readonly number[]
  readonly idf?: number
  readonly k1?: number
  readonly b?: number
}

export interface Row {
  doc: number
  score: number
  details?: ScoreDetail[]
}

interface TermPlan {
  field: string
  term: string
  scorer: (frequency: number, norm: number) => number
}

type Collector = (leaf: Leaf, accept?: (doc: number, score: number) => void) => number
type Plan = ((leaf: Leaf, target?: number) => Iterable<Row>) & {
  singleTerm?: TermPlan
  /** Collect directly from postings without allocating a row and generator result per hit. */
  collect?: Collector
}
const empty: Plan = () => []
const byDoc = (a: Row, b: Row) => a.doc - b.doc

export function fieldStats(snapshot: Snapshot, name: string): FieldStatistics {
  let docCount = 0,
    totalTermFreq = 0
  for (const { segment } of snapshot.leaves) {
    const field = segment.fields.get(name)
    if (field) {
      docCount += field.docCount
      totalTermFreq += field.totalTermFreq
    }
  }
  return { docCount, totalTermFreq, averageLength: docCount ? totalTermFreq / docCount : 0 }
}
export function docFreq(snapshot: Snapshot, name: string, term: string): number {
  let count = 0
  for (const { segment } of snapshot.leaves) count += segment.fields.get(name)?.postings(term)?.docFreq ?? 0
  return count
}

function union(plans: Plan[], min: number): Plan {
  if (!plans.length || min > plans.length) return empty
  if (plans.length === 1) return plans[0]
  return function* (leaf, target) {
    let current: Row | undefined,
      count = 0
    for (const row of mergeSorted(
      plans.map((plan) => plan(leaf, target)),
      byDoc,
    )) {
      if (!current || current.doc !== row.doc) {
        if (current && count >= min) {
          current.score = nonnegative(Math.fround(current.score), 'combined score')
          yield current
        }
        current = row
        count = 1
      } else {
        count++
        current.score += row.score
        if (row.details) (current.details ??= []).push(...row.details)
      }
    }
    if (current && count >= min) {
      current.score = nonnegative(Math.fround(current.score), 'combined score')
      yield current
    }
  }
}

function iterator(plan: Plan, leaf: Leaf, target?: number) {
  const it = plan(leaf, target)[Symbol.iterator]()
  let current = it.next()
  return (doc: number): Row | undefined => {
    while (!current.done && current.value.doc < doc) current = it.next()
    return current.done ? undefined : current.value
  }
}

// A term can be rare in one segment and common in another. Choose the shortest
// posting list per segment, but keep the original clause order for scoring.
function intersectTerms(terms: TermPlan[], scoringTerms: number): Collector {
  return ({ segment, deleted }, accept) => {
    const lists: Postings[] = []
    const norms: Uint8Array[] = []
    let anchor = 0
    for (const term of terms) {
      const field = segment.fields.get(term.field)
      const list = field?.postings(term.term)
      if (!field || !list) {
        return 0
      }
      if (lists.length && list.docFreq < lists[anchor].docFreq) {
        anchor = lists.length
      }
      lists.push(list)
      norms.push(field.norms)
    }

    const lead = lists[anchor]
    const cursors = new Uint32Array(lists.length)
    let count = 0
    outer: for (let i = 0; i < lead.docFreq; i++) {
      const doc = lead.docs[i]
      if (deleted.size && deleted.has(doc)) {
        continue
      }
      cursors[anchor] = i
      for (let j = 0; j < lists.length; j++) {
        if (j === anchor) {
          continue
        }
        const list = lists[j]
        let at = cursors[j]
        // Dense lists usually only need one step. Seek across larger gaps.
        if (list.docs[at] < doc) {
          at = list.find(doc, at + 1)
          if (at === list.docFreq) {
            return count
          }
          cursors[j] = at
        }
        if (list.docs[at] !== doc) {
          continue outer
        }
      }
      count++
      if (accept) {
        let score = 0
        for (let j = 0; j < scoringTerms; j++) {
          score += terms[j].scorer(lists[j].freq(cursors[j]), norms[j][doc])
        }
        accept(doc, nonnegative(Math.fround(score), 'combined score'))
      }
    }
    return count
  }
}

function booleanPlan(must: Plan[], filter: Plan[], should: Plan[], mustNot: Plan[], min: number): Plan {
  const required = must.concat(
    filter.map(
      (plan) =>
        function* (leaf: Leaf, target?: number) {
          for (const { doc } of plan(leaf, target)) yield { doc, score: 0 }
        },
    ),
  )
  const optional = required.length && min === 0 && should.length ? union(should, 1) : undefined
  if (!required.length || min > 0) required.push(union(should, Math.max(1, min)))
  const excluded = mustNot.length ? union(mustNot, 1) : undefined
  if (required.length === 1 && !optional && !excluded) return required[0]
  const plan: Plan = function* (leaf, target) {
    const others = required.slice(1).map((plan) => iterator(plan, leaf, target))
    const extra = optional && iterator(optional, leaf, target)
    const banned = excluded && iterator(excluded, leaf, target)
    outer: for (const row of required[0](leaf, target)) {
      if (banned?.(row.doc)?.doc === row.doc) continue
      for (const next of others) {
        const match = next(row.doc)
        if (!match) return
        if (match.doc !== row.doc) continue outer
        row.score += match.score
        if (match.details) (row.details ??= []).push(...match.details)
      }
      const also = extra?.(row.doc)
      if (also?.doc === row.doc) {
        row.score += also.score
        if (also.details) (row.details ??= []).push(...also.details)
      }
      row.score = nonnegative(Math.fround(row.score), 'combined score')
      yield row
    }
  }
  if (!should.length && !mustNot.length && min === 0) {
    const clauses = must.concat(filter)
    if (clauses.includes(empty) && clauses.every((clause) => clause === empty || clause.singleTerm)) {
      return empty
    }
    // Filters participate in the intersection but only the leading must clauses score.
    const terms = clauses.map((clause) => clause.singleTerm)
    if (terms.every((term) => term !== undefined)) {
      plan.collect = intersectTerms(terms, must.length)
    }
  }
  return plan
}

// Sparse prefixes only visit their posting lists. Switch to a bit set for
// broad prefixes so repeated matches cost one bit per document.
function* prefixDocs(field: FieldIndex, term: string, target?: number): Generator<number> {
  const sparse: number[] = []
  let bits: Uint32Array | undefined
  for (const [, ordinal] of field.dictionary.entries(term)) {
    const list = field.lists[ordinal]
    if (target !== undefined) {
      if (list.docs[list.find(target)] === target) {
        yield target
        return
      }
      continue
    }
    if (!bits && sparse.length + list.docFreq > field.norms.length / 32) {
      bits = new Uint32Array(Math.ceil(field.norms.length / 32))
      for (const doc of sparse) bits[doc >>> 5] |= 1 << (doc & 31)
    }
    if (bits) for (const doc of list.docs) bits[doc >>> 5] |= 1 << (doc & 31)
    else for (const doc of list.docs) sparse.push(doc)
  }
  if (bits) {
    for (let i = 0; i < bits.length; i++) {
      let mask = bits[i]
      while (mask) {
        yield i * 32 + 31 - Math.clz32(mask & -mask)
        mask &= mask - 1
      }
    }
  } else {
    sparse.sort((a, b) => a - b)
    for (let i = 0; i < sparse.length; i++) if (sparse[i] !== sparse[i - 1]) yield sparse[i]
  }
}

interface Expansion {
  term: string
  similarity: number
}
function competitive(a: Expansion, b: Expansion) {
  return a.similarity - b.similarity || compareTerms(b.term, a.term)
}

export class Planner {
  constructor(
    private readonly snapshot: Snapshot,
    private readonly similarity: BM25Similarity,
  ) {}

  private expansions(name: string, term: string, options: FuzzyOptions): Expansion[] {
    const edits = editOptions(options)
    const max = Math.min(1024, integer(options.maxExpansions ?? 50, 'maxExpansions', 1))
    if (edits.maxEdits === 0) return [{ term, similarity: 1 }]
    // Check each segment before deduplication. A term can be deleted here but live in another segment.
    function* live({ segment, deleted }: Leaf) {
      const field = segment.fields.get(name)
      if (!field) {
        return
      }
      for (const match of field.dictionary.fuzzy(term, edits)) {
        if (field.lists[match.output].hasLiveDocs(deleted)) {
          yield match
        }
      }
    }
    const matches = this.snapshot.leaves.map(live)
    const top = new Heap<Expansion>(competitive)
    const length = Array.from(term).length
    let last: string | undefined
    for (const candidate of mergeSorted(matches, (a, b) => compareTerms(a.term, b.term))) {
      if (candidate.term === last) continue
      last = candidate.term
      const shortest = Math.min(length, Array.from(last).length)
      const similarity =
        candidate.distance === 0 ? 1 : Math.fround(1 - Math.fround(candidate.distance / shortest))
      const entry = { term: last, similarity }
      if (top.size < max) top.push(entry)
      else if (competitive(entry, top.top) > 0) top.replace(entry)
    }
    const selected: Expansion[] = []
    while (top.size) selected.push(top.pop())
    return selected.sort((a, b) => compareTerms(a.term, b.term))
  }

  private positional(
    name: string,
    terms: string[],
    offsets: number[],
    slop: number,
    boost: number,
    needsScores: boolean,
    blended?: number,
  ): Plan {
    if (!terms.length) return empty
    const stats = fieldStats(this.snapshot, name)
    const dfs = terms.map((term) => blended ?? docFreq(this.snapshot, name, term))
    if (!stats.docCount || dfs.includes(0)) return empty
    const idf = Math.fround(dfs.reduce((sum, df) => sum + this.similarity.idf(df, stats.docCount), 0))
    const { k1, b } = this.similarity
    const scorer = this.similarity.scorer(idf, stats.averageLength, boost)
    const plan: Plan = function* (leaf, target) {
      const field = leaf.segment.fields.get(name)
      if (!field) return
      const lists: Postings[] = []
      let anchor = 0
      for (const term of terms) {
        const list = field.postings(term)
        if (!list) return
        if (lists.length && list.docFreq < lists[anchor].docFreq) anchor = lists.length
        lists.push(list)
      }
      const lead = lists[anchor]
      const cursors = new Uint32Array(lists.length)
      const match = terms.length > 1 ? phraseMatcher(lists, offsets, terms, slop, needsScores) : undefined
      outer: for (let i = target === undefined ? 0 : lead.find(target); i < lead.docFreq; i++) {
        const doc = lead.docs[i]
        if (target !== undefined && doc !== target) return
        if (leaf.deleted.has(doc)) continue
        let frequency: number
        if (match) {
          cursors[anchor] = i
          for (let j = 0; j < lists.length; j++) {
            if (j === anchor) continue
            const list = lists[j]
            const at = (cursors[j] = list.find(doc, cursors[j]))
            if (at === list.docFreq) return
            if (list.docs[at] !== doc) continue outer
          }
          frequency = match(cursors)
          if (!frequency) continue
        } else {
          frequency = lead.freq(i)
        }
        const norm = field.norms[doc]
        const row: Row = { doc, score: needsScores ? scorer(frequency, norm) : 0 }
        if (needsScores && target !== undefined) {
          row.details = [
            {
              type: terms.length === 1 ? 'term' : 'phrase',
              field: name,
              terms,
              score: row.score,
              boost,
              frequency,
              length: decodeNorm(norm),
              averageLength: stats.averageLength,
              docCount: stats.docCount,
              docFreqs: dfs,
              idf,
              k1,
              b,
            },
          ]
        }
        yield row
      }
    }
    if (terms.length === 1) {
      plan.singleTerm = { field: name, term: terms[0], scorer }
      plan.collect = ({ segment, deleted }, accept) => {
        const field = segment.fields.get(name)
        const list = field?.postings(terms[0])
        if (!list || !field) return 0
        if (!accept && !deleted.size) return list.docFreq
        let count = 0
        for (let i = 0; i < list.docFreq; i++) {
          const doc = list.docs[i]
          if (deleted.size && deleted.has(doc)) continue
          count++
          if (accept) accept(doc, scorer(list.freq(i), field.norms[doc]))
        }
        return count
      }
    }
    return plan
  }

  private phrase(
    field: string,
    analyzer: Analyzer,
    query: Extract<Query, { type: 'phrase' }>,
    boost: number,
    needsScores: boolean,
  ): Plan {
    const slop = integer(query.slop ?? 0, 'slop')
    let terms: string[], offsets: number[]
    if (typeof query.text === 'string') {
      if (query.positions !== undefined) throw new TypeError('Explicit positions require an array of terms')
      const tokens = analyzer.analyze(query.text)
      terms = tokens.map((t) => t.term)
      offsets = tokens.map((t) => t.position - tokens[0].position)
    } else {
      if (!Array.isArray(query.text)) throw new TypeError('Expected phrase text or terms')
      terms = Array.from(query.text, (t) => analyzer.normalize(t))
      offsets = query.positions ? Array.from(query.positions) : terms.map((_, i) => i)
      if (offsets.length !== terms.length) throw new RangeError('Expected a position for each term')
      offsets.forEach((p, i) => integer(p, 'position', i ? offsets[i - 1] + 1 : 0))
      offsets = offsets.map((p) => p - offsets[0])
    }
    return this.positional(field, terms, offsets, slop, boost, needsScores)
  }

  compile(query: Query, needsScores: boolean, parentBoost = 1, depth = 0): Plan {
    if (depth > 64) throw new RangeError('Query nesting exceeds 64')
    if (!query || typeof query !== 'object') throw new TypeError('Invalid query')
    const factor = nonnegative(query.boost ?? 1, 'boost')
    let boost = Math.fround(nonnegative(parentBoost * factor, 'boost'))
    if (query.type === 'none') return empty
    if (query.type === 'all')
      return function* (leaf, target) {
        for (let doc = target ?? 0; doc < leaf.segment.documents.length; doc++) {
          if (target !== undefined && target !== doc) break
          if (leaf.deleted.has(doc)) continue
          const row: Row = { doc, score: boost }
          if (target !== undefined) row.details = [{ type: 'all', boost, score: boost }]
          yield row
        }
      }
    if (query.type === 'boolean') {
      const sub = (child: Query) => this.compile(child, needsScores, boost, depth + 1)
      const unscored = (child: Query) => this.compile(child, false, boost, depth + 1)
      return booleanPlan(
        (query.must ?? []).map(sub),
        (query.filter ?? []).map(unscored),
        (query.should ?? []).map(sub),
        (query.mustNot ?? []).map(unscored),
        integer(query.minimumShouldMatch ?? 0, 'minimumShouldMatch'),
      )
    }
    if (!('field' in query)) throw new TypeError('Unknown query type')
    const name = query.field
    const analyzer = this.snapshot.schema.field(name)
    if (query.type === 'match') {
      string(query.text, 'match text')
      if (query.operator !== undefined && query.operator !== 'or' && query.operator !== 'and')
        throw new TypeError('Unknown match operator')
      const terms = analyzer.analyze(query.text).map((t) => q.term(name, t.term))
      return this.compile(
        q.boolean(query.operator === 'and' ? { must: terms } : { should: terms }),
        needsScores,
        boost,
        depth + 1,
      )
    }
    boost = Math.fround(nonnegative(boost * analyzer.options.boost, 'boost'))
    if (query.type === 'phrase') return this.phrase(name, analyzer, query, boost, needsScores)
    const term = analyzer.normalize(query.term)
    if (query.type === 'term') return this.positional(name, [term], [0], 0, boost, needsScores)
    if (query.type === 'prefix')
      return function* (leaf, target) {
        const field = leaf.segment.fields.get(name)
        if (!field) return
        for (const doc of prefixDocs(field, term, target)) {
          if (leaf.deleted.has(doc)) continue
          const row: Row = { doc, score: boost }
          if (target !== undefined)
            row.details = [{ type: 'prefix', field: name, terms: [term], boost, score: boost }]
          yield row
        }
      }
    if (query.type === 'fuzzy') {
      const matches = this.expansions(name, term, query)
      const df = matches.reduce((largest, m) => Math.max(largest, docFreq(this.snapshot, name, m.term)), 0)
      return union(
        matches.map((m) =>
          this.positional(
            name,
            [m.term],
            [0],
            0,
            Math.fround(boost * Math.max(0, m.similarity)),
            needsScores,
            df,
          ),
        ),
        1,
      )
    }
    throw new TypeError('Unknown query type')
  }
}
