import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { delimiter } from 'node:path'
import { analyze, IndexWriter, IndexSearcher, q } from 'lucene-typescript'

const version = '10.6.1'
const jar = '.reference/lucene-core-' + version + '.jar'
mkdirSync('.reference', { recursive: true })
const cached = existsSync(jar)
async function download() {
  const path =
    'https://repo.maven.apache.org/maven2/org/apache/lucene/lucene-core/' +
    version +
    '/lucene-core-' +
    version +
    '.jar'
  const response = await fetch(path, { signal: AbortSignal.timeout(60000) })
  if (!response.ok) throw new Error('Maven Central returned HTTP ' + response.status)
  return new Uint8Array(await response.arrayBuffer())
}
const data = cached ? readFileSync(jar) : await download()
assert.equal(
  createHash('sha256').update(data).digest('hex'),
  '13a83b0285b887009bc9f5c02bef91638bf762dc43a74b612cb0cbcc8fe9606c',
)
if (!cached) writeFileSync(jar, data)
execFileSync('javac', ['-cp', jar, '-d', '.reference', 'reference/Reference.java'], { stdio: 'inherit' })
const commands = [],
  checks = []
const encode = (s) => Buffer.from(s).toString('base64')
function send(...args) {
  commands.push(args.join('\t'))
}
const bits = new DataView(new ArrayBuffer(4))
function floatBits(score) {
  bits.setFloat32(0, score)
  return bits.getInt32(0)
}
function analysis(text) {
  send('A', encode(text))
  checks.push({
    label: 'analysis ' + text,
    want: [
      'A',
      ...analyze(text).map((t) => [encode(t.term), t.position, t.startOffset, t.endOffset].join(',')),
    ],
  })
}
const writer = new IndexWriter({ mergeFactor: 0 })
let searcher
function add(id, body) {
  writer.addDocument({ id, body })
  send('I', id, encode(body))
}
function commit() {
  writer.commit()
  send('C')
}
function refresh(k1 = 1.2, b = 0.75) {
  searcher = new IndexSearcher(writer.getReader(), { k1, b })
  send('R', k1, b)
}
function check(query, ...spec) {
  send(...spec)
  for (const tieBreak of ['docId', 'id']) {
    const { hits } = searcher.search(query, { limit: writer.numDocs, tieBreak })
    checks.push({
      label: commands.length + ' ' + tieBreak + ' ' + spec.join(' '),
      want: ['Q', ...hits.map((h) => h.id + ',' + floatBits(h.score))],
    })
  }
}
function phrase(value, slop, positions = value.split(' ').map((_, i) => i)) {
  check(q.phrase('body', value.split(' '), slop, positions), 'P', value, slop, positions.join(','))
}
function fuzzy(value, maxEdits = 2, prefixLength = 0, maxExpansions = 50, transpositions = true) {
  check(
    q.fuzzy('body', value, { maxEdits, prefixLength, maxExpansions, transpositions }),
    'F',
    value,
    maxEdits,
    prefixLength,
    maxExpansions,
    transpositions,
  )
}
function exercise() {
  for (const word of ['red', 'green', 'blue', 'fox', 'lucene', '東京', '不存在', 'a', '123.45', '😀'])
    check(q.term('body', word), 'T', word)
  for (const prefix of ['g', 're', 'ca', 'x']) check(q.prefix('body', prefix), 'X', prefix)
  for (const term of [
    'brown',
    'bronw',
    'luecne',
    'lucene',
    'ab',
    'abcd',
    'a',
    'aa',
    '😀',
    'café',
    'fox',
    'foxx',
  ]) {
    fuzzy(term)
    fuzzy(term, 1, 1, 3, false)
    fuzzy(term, 2, 0, 2, true)
    fuzzy(term, 0)
  }
  for (const value of [
    'red green',
    'blue blue',
    'blue green blue',
    'red red red',
    'red green blue',
    'green red red',
    'red blue green red',
    'quick brown fox',
  ]) {
    for (const slop of [0, 1, 2, 3, 5]) phrase(value, slop)
  }
  phrase('red blue', 1, [2, 5])
  phrase('red red blue', 3, [0, 2, 3])
  check(
    q.boolean({
      should: [q.boost(q.term('body', 'red'), 2.75), q.term('body', 'blue')],
      mustNot: [q.term('body', 'fox')],
    }),
    'B',
    'red',
    'blue',
    'fox',
  )
}

for (const value of [
  '',
  "Café O'Neill 123.45 2,333 a_b http://example.org:80/foo",
  '👨‍👨‍👧‍👧 🚀 🇩🇪 ❤️ 1️⃣ 👏🏾',
  '東京 カタカナ 한글 こんにちは résumé İ ΟΣ',
  'e\u0301 ABC\u0000DEF 34-85 © 2025',
  'a'.repeat(525),
  'أهلا بالعالم ภาษาไทย नमस्ते שלום',
  'x'.repeat(254) + '😀abc',
])
  analysis(value)
const docs = [
  'quick brown fox red green blue',
  'quick fox red red red red red',
  'café caff cafe cafes',
  'quick red brown fox',
  'the quick brown fox',
  'lucene lucent lumen lucene lucnene',
  'abc ab abcd a b baa cab',
  '😀 😃 🎉',
  '',
  '123.45 東京',
  'red '.repeat(43),
  'green '.repeat(247),
  'blue '.repeat(483),
  'red '.repeat(1820),
  'blue red '.repeat(400),
]
let seed = 1947
const random = (n) => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 8) % n
const words = ['red', 'green', 'blue', 'green', 'blue', 'red', 'red', 'a', 'cat', 'car', 'bat', 'café', 'fox']
for (let i = 0; i < 120; i++)
  docs.push(Array.from({ length: random(24) + 1 }, () => words[random(words.length)]).join(' '))
docs.forEach((body, i) => {
  add(String(i), body)
  if (i % 20 === 19) commit()
})
commit()
refresh()
exercise()
for (let i = 0; i < 160; i++)
  phrase(Array.from({ length: random(4) + 2 }, () => words[random(3)]).join(' '), random(7))
for (const [k, b] of [
  [0, 0],
  [0.75, 1],
  [2.1, 0.38],
]) {
  refresh(k, b)
  for (const word of ['red', 'blue', 'green']) check(q.term('body', word), 'T', word)
}
for (const id of ['0', '1', '7', '19', '26', '78', '124']) {
  writer.deleteDocument(id)
  send('D', id)
}
commit()
refresh()
exercise()
writer.forceMerge()
send('M')
commit()
refresh()
exercise()

// Dense neighborhoods exercise truncation, equal boosts and edit-distance pruning
// as the most competitive expansions move between segments.
const abc = 'abcde'
const typo = () => Array.from({ length: 3 + random(4) }, () => abc[random(abc.length)]).join('')
for (let i = 0; i < 90; i++) {
  const text = Array.from({ length: 12 }, typo).join(' ')
  add(String(docs.length), text)
  docs.push(text)
  if (i % 15 === 14) commit()
}
refresh()
for (let i = 0; i < 140; i++) fuzzy(typo(), 1 + random(2), random(4), [1, 3, 10, 50][random(4)], !!random(2))
for (const [term, edits, prefix] of [
  ['cafe', 1, 8],
  ['abc', 2, 3],
  ['café', 2, 4],
  ['😀', 1, 1],
])
  fuzzy(term, edits, prefix)
for (let i = 0; i < 40; i++) {
  const letters = Array.from('AÀÄßΣ.東京한あ한글123_ 👨‍👩‍👦éıİ,+:!’?👩🏽‍🔬🇺🇸')
  analysis(Array.from({ length: 30 + random(60) }, () => letters[random(letters.length)]).join(''))
}

// Sorting UTF-8 IDs by doc values exercises scalar order beyond the BMP.
for (const id of ['🧊', '\uE000', 'é', 'e\u0301', '\uFEFFice', 'ice', 'a\0b']) {
  add(id, 'cold')
  docs.push('cold')
}
commit()
refresh()
check(q.term('body', 'cold'), 'T', 'cold')

const lines = execFileSync('java', ['-cp', '.reference' + delimiter + jar, 'Reference'], {
  input: commands.join('\n') + '\n',
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
})
  .trimEnd()
  .split(/\r?\n/)
assert.equal(lines.length, checks.length)
let failed = 0,
  hits = 0
for (const [index, line] of lines.entries()) {
  const { label, want } = checks[index],
    actual = line.split('\t')
  const wrong = want.findIndex((item, i) => actual[i] !== item)
  if (actual[0] === 'Q') hits += actual.length - 1
  if (wrong === -1 && actual.length === want.length) continue
  const at = wrong < 0 ? want.length : wrong
  if (failed++ < 10)
    console.error({
      label,
      at,
      java: actual.slice(at, at + 3),
      typescript: want.slice(at, at + 3),
      counts: [actual.length - 1, want.length - 1],
    })
}
console.log({ lucene: version, documents: docs.length, checks: checks.length, hits, failed })
assert.equal(failed, 0, 'Lucene comparison failures')
