import * as tables from './token-data.js'
import { integer, nonnegative, string } from './util.js'

export type FieldValue = string | readonly string[] | number | boolean | null
export interface Document {
  readonly id: string
  readonly [field: string]: FieldValue
}

export interface FieldOptions {
  readonly type?: 'text' | 'keyword' | 'stored'
  readonly stored?: boolean
  readonly lowercase?: boolean
  readonly stopWords?: readonly string[]
  readonly positionGap?: number
  readonly boost?: number
}

export interface SchemaOptions {
  readonly defaultField?: string
  readonly fields?: Readonly<Record<string, FieldOptions>>
}

export interface Token {
  readonly term: string
  readonly position: number
  readonly startOffset: number
  readonly endOffset: number
}

function unpack(data: string): Int32Array {
  const values: number[] = []
  for (const part of data.split(',')) {
    const dot = part.indexOf('.')
    const count = dot < 0 ? 1 : parseInt(part.slice(0, dot), 36)
    const value = parseInt(part.slice(dot + 1), 36)
    for (let i = 0; i < count; i++) values.push(value)
  }
  return Int32Array.from(values)
}

const pages = unpack(tables.pages),
  classes = unpack(tables.classes)
const rows = unpack(tables.rows),
  transitions = unpack(tables.transitions),
  actions = unpack(tables.actions)

// Longest accepting run of the StandardTokenizer DFA. Offsets count UTF-16 units.
function* standard(input: string): Generator<[number, number]> {
  for (let start = 0; start < input.length;) {
    let state = 0,
      end = start,
      action = 0
    for (let i = start; i < input.length;) {
      const cp = input.codePointAt(i)!
      i += cp > 65535 ? 2 : 1
      if (i - start > 255) break
      const cls = classes[pages[cp >>> 8] + (cp & 255)]
      state = transitions[rows[state] + cls]
      if (state < 0) break
      if (actions[state]) {
        end = i
        action = actions[state]
      }
    }
    if (action > 1) yield [start, end]
    start = end > start ? end : start + 1
  }
}

// Simple case mapping keeps one code point per character, including Greek sigma.
function lowercase(value: string): string {
  if (/^[\x00-\x7f]*$/.test(value)) return value.toLowerCase()
  let result = ''
  for (const c of value) result += c === '\u0130' ? 'i' : c.toLowerCase()
  return result
}

function fieldOptions(options: FieldOptions): Required<FieldOptions> {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Invalid field options')
  const {
    type = 'text',
    stored = true,
    lowercase = type === 'text',
    positionGap = 0,
    boost = 1,
    stopWords = [],
  } = options
  if (!['stored', 'keyword', 'text'].includes(type)) throw new TypeError('Invalid field type')
  if (typeof stored !== 'boolean' || typeof lowercase !== 'boolean')
    throw new TypeError('Expected boolean field option')
  if (type === 'stored' && !stored) throw new TypeError('Stored fields require storage')
  integer(positionGap, 'positionGap')
  nonnegative(boost, 'boost')
  if (!Array.isArray(stopWords)) throw new TypeError('Expected stopWords array')
  const words = Array.from(stopWords, (w) => {
    string(w, 'stop word')
    return w
  })
  return Object.freeze({ type, stored, lowercase, positionGap, boost, stopWords: Object.freeze(words) })
}

export class Analyzer {
  private readonly stop: Set<string>
  readonly options: Required<FieldOptions>
  constructor(options: FieldOptions = {}) {
    this.options = fieldOptions(options)
    this.stop = new Set(this.options.stopWords.map((w) => this.normalize(w)))
  }
  normalize(term: string): string {
    string(term, 'term')
    return this.options.lowercase ? lowercase(term) : term
  }
  analyze(value: string | readonly string[]): Token[] {
    const values = typeof value === 'string' ? [value] : value
    if (!Array.isArray(values)) throw new TypeError('Expected string or string array')
    const tokens: Token[] = []
    let position = 0,
      offset = 0
    for (let i = 0; i < values.length; i++) {
      const text = values[i]
      string(text, 'field value')
      if (this.options.type === 'stored') continue
      if (i) position += this.options.positionGap
      const parts: Iterable<readonly [number, number]> =
        this.options.type === 'keyword' ? [[0, text.length]] : standard(text)
      for (const [start, end] of parts) {
        const term = this.normalize(text.slice(start, end))
        if (!this.stop.has(term)) {
          integer(position, 'position')
          tokens.push({ term, position, startOffset: offset + start, endOffset: offset + end })
        }
        position++
      }
      offset += text.length + 1
    }
    return tokens
  }
}

export function analyze(text: string | readonly string[], options: FieldOptions = {}): Token[] {
  return new Analyzer(options).analyze(text)
}

export function copyDocument(doc: Document): Document {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Object.hasOwn(doc, 'id'))
    throw new TypeError('Expected a document with an id')
  // Capture identity once, even for an accessor or a non-enumerable ID.
  const id = doc.id
  string(id, 'document id', false)
  const fields: [string, FieldValue][] = [['id', id]]
  for (const key of Object.keys(doc)) {
    if (key === 'id') continue
    string(key, 'field name', false)
    let value = doc[key]
    if (typeof value === 'string') string(value, 'field value')
    else if (Array.isArray(value)) {
      const items = Array.from(value)
      for (const item of items) string(item, 'array field value')
      value = Object.freeze(items)
    } else if (typeof value !== 'boolean' && value !== null && !Number.isFinite(value))
      throw new TypeError('Invalid field value for ' + key)
    fields.push([key, value])
  }
  return Object.freeze(Object.fromEntries(fields)) as Document
}

export interface Prepared {
  readonly document: Document
  readonly fields: Map<string, Pick<Token, 'term' | 'position'>[]>
}

const defaultAnalyzer = new Analyzer()
const idAnalyzer = new Analyzer({ type: 'keyword' })

export class Schema {
  readonly options: Required<SchemaOptions>
  private readonly analyzers = new Map<string, Analyzer>()
  constructor({ defaultField = 'body', fields = {} }: SchemaOptions = {}) {
    string(defaultField, 'default field', false)
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new TypeError('Invalid fields')
    for (const [name, config] of Object.entries(fields)) {
      string(name, 'field name', false)
      if (name === 'id') throw new TypeError('id is a reserved keyword field')
      this.analyzers.set(name, new Analyzer(config))
    }
    this.options = Object.freeze({
      defaultField,
      fields: Object.freeze(
        Object.fromEntries(Array.from(this.analyzers, ([name, analyzer]) => [name, analyzer.options])),
      ),
    })
  }
  field(name: string): Analyzer {
    string(name, 'field name', false)
    return name === 'id' ? idAnalyzer : (this.analyzers.get(name) ?? defaultAnalyzer)
  }
  prepare(input: Document): Prepared {
    const doc = copyDocument(input)
    const fields = new Map<string, Token[]>()
    let stored: Record<string, FieldValue> | undefined
    for (const [key, value] of Object.entries(doc)) {
      const analyzer = this.field(key)
      if (!analyzer.options.stored) {
        stored ??= { ...doc }
        delete stored[key]
      }
      if (typeof value === 'string' || Array.isArray(value)) {
        const tokens = analyzer.analyze(value)
        if (tokens.length) fields.set(key, tokens)
      }
    }
    return { document: stored ? (Object.freeze(stored) as Document) : doc, fields }
  }
}
