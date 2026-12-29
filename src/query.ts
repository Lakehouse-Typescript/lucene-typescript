import type { EditOptions } from './fst.js'
import { integer, nonnegative, string } from './util.js'

export interface FuzzyOptions extends EditOptions {
  readonly maxExpansions?: number
  readonly boost?: number
}
export interface BooleanClauses {
  readonly must?: readonly Query[]
  readonly should?: readonly Query[]
  readonly filter?: readonly Query[]
  readonly mustNot?: readonly Query[]
  readonly minimumShouldMatch?: number
  readonly boost?: number
}
type Field = { readonly field: string }
export type Query = { readonly boost?: number } & (
  | { readonly type: 'all' | 'none' }
  | (Field & { readonly type: 'term' | 'prefix'; readonly term: string })
  | (Field & { readonly type: 'match'; readonly text: string; readonly operator?: 'and' | 'or' })
  | (Field & {
      readonly type: 'phrase'
      readonly text: string | readonly string[]
      readonly slop?: number
      readonly positions?: readonly number[]
    })
  | (Field & FuzzyOptions & { readonly type: 'fuzzy'; readonly term: string })
  | (BooleanClauses & { readonly type: 'boolean' })
)

export const q = {
  all: (): Query => ({ type: 'all' }),
  none: (): Query => ({ type: 'none' }),
  term: (field: string, term: string): Query => ({ type: 'term', field, term }),
  match: (field: string, text: string, operator: 'and' | 'or' = 'or'): Query => ({
    type: 'match',
    field,
    text,
    operator,
  }),
  prefix: (field: string, term: string): Query => ({ type: 'prefix', field, term }),
  fuzzy: (field: string, term: string, options: FuzzyOptions = {}): Query => ({
    ...options,
    type: 'fuzzy',
    field,
    term,
  }),
  phrase: (
    field: string,
    text: string | readonly string[],
    slop = 0,
    positions?: readonly number[],
  ): Query => ({ type: 'phrase', field, text, slop, ...(positions ? { positions } : {}) }),
  boolean: (clauses: BooleanClauses): Query => ({ ...clauses, type: 'boolean' }),
  boost: (query: Query, factor: number): Query => ({
    ...query,
    boost: nonnegative(factor, 'boost') * (query.boost ?? 1),
  }),
}

type Lexeme = { kind: string; value: string; offset: number; end: number }
const symbols = '():~^*+-'
function tokenize(text: string): Lexeme[] {
  const tokens: Lexeme[] = []
  let i = 0
  while (i < text.length) {
    const offset = i
    if (/\s/u.test(text[i])) {
      i++
      continue
    }
    if (symbols.includes(text[i])) {
      tokens.push({ kind: text[i], value: text[i], offset, end: i + 1 })
      i++
      continue
    }
    const quoted = text[i] === '"'
    if (quoted) i++
    let value = '',
      escaped = false
    while (i < text.length) {
      const ch = text[i]
      if (ch === '\\') {
        escaped = true
        if (++i === text.length) throw new SyntaxError('Trailing escape at ' + (i - 1))
        value += text[i++]
      } else if (ch === '"' || (!quoted && (/\s/u.test(ch) || '():~^*'.includes(ch)))) break
      else {
        if (!quoted && ch === '?') throw new SyntaxError('Unsupported wildcard at ' + i)
        value += ch
        i++
      }
    }
    if (quoted && text[i++] !== '"') throw new SyntaxError('Unclosed quote at ' + offset)
    const kind = quoted ? 'phrase' : !escaped && ['AND', 'OR', 'NOT'].includes(value) ? value : 'word'
    tokens.push({ kind, value, offset, end: i })
  }
  tokens.push({ kind: 'end', value: '', offset: i, end: i })
  return tokens
}

type Part = { query: Query; modifier: string }
function combine(parts: Part[], operator: 'and' | 'or'): Query {
  if (parts.length === 1 && parts[0].modifier !== '-') return parts[0].query
  const must: Query[] = [],
    should: Query[] = [],
    mustNot: Query[] = []
  for (const { modifier, query } of parts) {
    if (modifier === '-') mustNot.push(query)
    else if (modifier === '+' || operator === 'and') must.push(query)
    else should.push(query)
  }
  return q.boolean({ must, should, mustNot })
}

/** Parse field groups, quoted phrases, slop, fuzzy suffixes, prefixes, boosts and Boolean clauses. */
export function parseQuery(text: string, defaultField = 'body'): Query {
  string(text, 'query')
  string(defaultField, 'default field', false)
  const tokens = tokenize(text)
  let i = 0
  function is(kind: string): boolean {
    return tokens[i].kind === kind
  }
  function eat(kind: string): boolean {
    if (!is(kind)) return false
    i++
    return true
  }
  function error(message: string): never {
    throw new SyntaxError(message + ' at ' + tokens[i].offset)
  }
  function amount(integerOnly: boolean): number {
    const s = tokens[i].value
    if (!is('word') || !(integerOnly ? /^\d+$/ : /^(?:\d+(?:\.\d*)?|\.\d+)$/).test(s))
      error('Expected number')
    i++
    return integerOnly ? integer(Number(s), 'distance') : nonnegative(Number(s), 'boost')
  }
  function atom(scope: string | undefined, depth: number): Part {
    if (depth > 64) error('Query nesting exceeds 64')
    const modifier = eat('+') ? '+' : eat('-') || eat('NOT') ? '-' : ''
    if ((is('word') || is('*')) && tokens[i + 1].kind === ':') {
      scope = tokens[i].value
      i += 2
    }
    const field = scope ?? defaultField
    if (scope === '*' && !is('*')) error('Expected *:*')
    let query: Query
    if (eat('(')) {
      query = expression(scope, depth + 1)
      if (!eat(')')) error('Expected closing parenthesis')
    } else if (eat('*')) {
      if (tokens[i - 1].end === tokens[i].offset && (is('word') || is('*')))
        error('Only trailing wildcards are supported')
      query = scope === undefined || scope === '*' ? q.all() : q.prefix(field, '')
    } else if (is('phrase')) {
      const phrase = tokens[i++].value
      query = q.phrase(field, phrase, eat('~') ? amount(true) : 0)
    } else if (is('word')) {
      const token = tokens[i++]
      if (eat('~')) {
        const tilde = tokens[i - 1]
        const edits = is('word') && tokens[i].offset === tilde.offset + 1 ? amount(true) : 2
        query = q.fuzzy(field, token.value, { maxEdits: integer(edits, 'maxEdits', 0, 2) })
      } else if (is('*') && tokens[i].offset === token.end) {
        const star = tokens[i++]
        if (tokens[i].offset === star.end && (is('word') || is('*')))
          error('Only trailing wildcards are supported')
        query = q.prefix(field, token.value)
      } else query = q.match(field, token.value)
    } else return error('Expected a query clause')
    if (eat('^')) query = q.boost(query, amount(false))
    return { modifier, query }
  }
  function expression(field: string | undefined, depth: number): Query {
    const parts: Part[] = []
    do {
      const conjunction = [atom(field, depth)]
      while (eat('AND')) conjunction.push(atom(field, depth))
      parts.push(
        conjunction.length === 1 ? conjunction[0] : { modifier: '', query: combine(conjunction, 'and') },
      )
      if (!eat('OR') && (is('end') || is(')'))) break
    } while (true)
    return combine(parts, 'or')
  }
  if (is('end')) return q.none()
  const query = expression(undefined, 0)
  if (!is('end')) error('Unexpected query token')
  return query
}
