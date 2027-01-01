import type { Prepared, Schema } from './analysis.js'
import { integer, string } from './util.js'

interface TermVectorEntry {
  readonly term_freq: number
  readonly doc_freq?: number
  readonly ttf?: number
  readonly score?: number
  readonly tokens?: readonly {
    readonly position: number
    readonly start_offset?: number
    readonly end_offset?: number
    readonly payload?: string
  }[]
}

export interface TermVectorField {
  readonly terms: Readonly<Record<string, TermVectorEntry>>
  readonly field_statistics?: unknown
}

/** Structural subset of an Elasticsearch termvectors response or one mtermvectors item. */
export interface TermVectorDocument {
  readonly _id?: string
  readonly _index?: string
  readonly _version?: number
  readonly took?: number
  readonly found?: boolean
  readonly error?: unknown
  readonly term_vectors?: Readonly<Record<string, TermVectorField>>
}

export type TermVectorResponse = TermVectorDocument | { readonly docs: readonly TermVectorDocument[] }

function requireObject(value: unknown, label: string): asserts value is object {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected ' + label)
  }
}

export function prepareTermVectors(schema: Schema, input: TermVectorDocument): Prepared {
  if (input.error !== undefined || input.found === false) {
    throw new Error('Term vector document unavailable')
  }
  const id = input._id
  string(id, 'term vector document id', false)
  const prepared = schema.prepare({ id })
  const fields = input.term_vectors
  requireObject(fields, 'term_vectors')
  for (const [name, field] of Object.entries(fields)) {
    if (name === 'id') {
      throw new TypeError('id is a reserved keyword field')
    }
    const analyzer = schema.field(name)
    if (analyzer.options.type === 'stored') {
      throw new TypeError('Cannot index a stored-only field: ' + name)
    }
    requireObject(field.terms, 'terms for ' + name)
    const tokens = []
    const occupied = new Set<number>()
    for (const [term, vector] of Object.entries(field.terms)) {
      if (term !== analyzer.normalize(term)) {
        throw new TypeError('Configure lowercase as false for mixed-case terms in ' + name)
      }
      if (vector.score !== undefined) {
        throw new TypeError('Expected unfiltered term vectors for ' + name)
      }
      const frequency = integer(vector.term_freq, 'term_freq', 1)
      if (!Array.isArray(vector.tokens) || vector.tokens.length !== frequency) {
        throw new TypeError('Expected one token position per occurrence in ' + name)
      }
      let previous = -1
      for (const token of vector.tokens) {
        const position = integer(token.position, 'token position')
        if (position <= previous) {
          throw new RangeError('Term positions must increase in ' + name)
        }
        // Segment length norms count tokens. Stacked synonyms need overlap-aware norms.
        if (occupied.has(position)) {
          throw new RangeError('Overlapping token positions in ' + name)
        }
        occupied.add(position)
        tokens.push({ term, position })
        previous = position
      }
    }
    if (tokens.length) {
      prepared.fields.set(name, tokens)
    }
  }
  return prepared
}
