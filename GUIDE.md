# Search guide

[Project overview](README.md) · [Quick start](README.md#run-locally)

[Index a collection](#index-a-collection) · [Build a query](#build-a-query) · [Understand scores and pages](#understand-scores-and-pages) · [Inspect a dictionary](#inspect-a-dictionary) · [Work with snapshots](#work-with-snapshots) · [Verify locally](#verify-locally)

## Index a collection

A document has a unique, nonempty string `id` and named fields. The ID is stored and indexed as a case-sensitive keyword. Strings and arrays of strings use text analysis by default. Numbers, booleans and null are stored as metadata. A reader returns immutable copies of stored values.

```ts
import { IndexWriter, q } from 'lucene-typescript'

const writer = new IndexWriter({
  defaultField: 'body',
  fields: {
    title: { boost: 2 },
    body: { stopWords: ['the'], positionGap: 100, stored: false },
    tag: { type: 'keyword', lowercase: true },
    note: { type: 'stored' },
  },
  maxBufferedDocs: 1024,
  mergeFactor: 8,
})

writer.addDocument({
  id: 'intro',
  title: 'Search basics',
  body: ['Follow the index', 'Read the postings'],
  tag: ['Search', 'How To'],
  note: 'First edition',
  year: 2026,
})

const reader = writer.commit()
const results = reader.search(q.boolean({
  must: [q.phrase('body', 'follow the index')],
  filter: [q.term('tag', 'how to')],
  should: [q.term('title', 'search')],
}))
```

`addDocument` requires a new ID. `addDocuments` validates the full batch before staging it. Use `updateDocument` to replace all fields for an ID or add a new ID. Replacement gives the document a new position in insertion order. `deleteDocument(id)` returns whether a live document was removed. `deleteDocuments(query)` returns the number removed.

### Field configuration

| Option | Default | Effect |
| --- | --- | --- |
| `type` | `'text'` | Text splits into tokens, keyword emits one token per value and stored retains only the submitted value. |
| `stored` | `true` | `false` keeps only postings and norms for a searchable field. |
| `lowercase` | `true` for text | Applies simple Unicode lowercase mapping to tokens and lookup terms. |
| `stopWords` | `[]` | Skips these normalized tokens while preserving their positions. |
| `positionGap` | `0` | Adds positions between adjacent array values. Use a gap greater than the allowed slop to keep phrases within each value. |
| `boost` | `1` | Multiplies scores for this field at query time. |

`analyze(text, fieldOptions)` returns tokens with a zero-based position and a half-open UTF-16 offset range. Array offsets include a one-unit separator between values. Text uses a Unicode scanner with the StandardTokenizer tables and a 255-unit token window. Keyword fields preserve spaces and punctuation. The first commit stores the schema. Subsequent writers can reopen the directory with `IndexWriter.open(directory)`.

## Build a query

`reader.search` accepts a query object or a string. Use the `q` helpers for programmatic inputs, including user-supplied text that should be interpreted literally. The parser supports the following forms.

| Query string | Programmatic form | Meaning |
| --- | --- | --- |
| `blue sky` | `q.match('body', 'blue sky')` | Either analyzed token |
| `blue AND sky` | `q.match('body', 'blue sky', 'and')` | Both tokens |
| `"blue sky"` | `q.phrase('body', 'blue sky')` | Consecutive terms |
| `"blue sky"~2` | `q.phrase('body', 'blue sky', 2)` | Two positions of slop |
| `title:serach~1` | `q.fuzzy('title', 'serach', { maxEdits: 1 })` | One edit, including transposition |
| `title:sea*` | `q.prefix('title', 'sea')` | Terms starting with the prefix, scored once per document |
| `title:search^3` | `q.boost(q.term('title', 'search'), 3)` | Multiply the title score by three |
| `*:*` | `q.all()` | All live documents |

Use uppercase `AND`, `OR` and `NOT`. AND binds more tightly than OR. Adjacent clauses use OR. Parentheses group clauses and propagate a field name, as in `title:(search OR ranking) AND body:index`. A leading plus requires a clause and a leading minus excludes it. Combine a negative clause with a positive one, for example `*:* -tag:archived`. Escape reserved punctuation with a backslash. Wildcards are supported as trailing prefixes. `parseQuery(input, defaultField)` returns the parsed query tree.

`q.term(field, term)` looks up one normalized term. `q.match` and string phrases tokenize their inputs. Pass explicit phrase terms and strictly increasing positions to express holes, as in `q.phrase('body', ['red', 'fox'], 0, [0, 2])`. Leading position offsets are relative to the first term. A neighboring transposition costs two units of phrase slop.

`q.boolean` combines scoring `must` and `should` clauses, required `filter` clauses and excluded `mustNot` clauses. Set `minimumShouldMatch` to require more optional clauses. A query containing only optional positive clauses requires at least one of them. A query containing only exclusions matches zero documents.

### Fuzzy matching

```ts
const query = q.fuzzy('title', 'segemnts', {
  maxEdits: 2,
  prefixLength: 2,
  transpositions: true,
  maxExpansions: 50,
})
```

The example keeps the first two Unicode code points fixed. The remaining suffix uses optimal string alignment distance with adjacent transpositions. Set `transpositions` to `false` for Levenshtein distance. Edit limits range from zero through two, with two as the default.

Expansion collects up to 50 terms by default, capped at 1,024. Only terms with at least one live document count toward `maxExpansions`. For example, with a limit of one, deleting the last document containing `cat` lets a fuzzy search for `cat` find `cot` immediately, even before a merge.

Similarity uses the edit distance divided by the shorter term length, subtracted from one. Equal similarities favor the earlier term in Unicode scalar order. Selected terms share the largest document frequency among the expansions. Very short matches can contribute zero score while still matching, as in the Java reference run.

## Understand scores and pages

```ts
import { IndexSearcher } from 'lucene-typescript'

const searcher = new IndexSearcher(reader, { k1: 1.2, b: 0.75 })
const first = searcher.search('title:search', { limit: 10, tieBreak: 'id' })
const last = first.hits.at(-1)
if (last) {
  const next = searcher.search('title:search', { limit: 10, tieBreak: 'id', after: last })
  console.log(next.totalHits, searcher.explain('title:search', last.id))
}
```

Results sort by descending score. By default, equal scores use ascending snapshot-local `docId`. Set `tieBreak: 'id'` to order ties by the stored string ID in Unicode scalar order. The same IDs with equal scores then keep their order across rebuilds and merges. Pass the full last hit as `after` so the cursor includes both IDs. Use the same reader, query, scoring options and tie rule for all pages.

`offset` supports direct page access. The default limit is ten. `totalHits` counts all matching live documents, including earlier pages. Use `reader.count(query)` for a count and `searcher.matches(query)` to stream matches in document order.

For a field with `N` indexed documents and document frequency `df`, the inverse document frequency is `log(1 + (N - df + 0.5) / (df + 0.5))`. The score is the boost times IDF times the following frequency factor.

```text
frequency / (frequency + k1 * (1 - b + b * length / averageLength))
```

The implementation follows Lucene's single-precision rounding and byte-encoded length norms. Lengths through 39 round-trip exactly. Phrases sum term IDFs and use the sum of match weights as frequency. Exact occurrences contribute one and sloppy windows contribute `1 / (1 + width)`. The width is the spread of matched positions after subtracting query offsets.

`reader.fieldStats(field)` and `reader.docFreq(field, term)` expose the statistics used for ranking. Retained segments include deleted postings in these statistics until compaction. `reader.postings`, `reader.terms`, `reader.documents` and search results show the live view. Merging away deleted postings can change scores.

## Inspect a dictionary

```ts
import { FST } from 'lucene-typescript'

const fst = FST.build([['cat', 4], ['cog', 7], ['dat', 14], ['dog', 17]])
console.log(fst.get('dog'))                 // 17
console.log([...fst.entries('c')])          // [['cat', 4], ['cog', 7]]
console.log(fst.seekCeil('cow'))            // ['dat', 14]
console.log([...fst.fuzzy('cot', { maxEdits: 1 })])
const copy = FST.deserialize(fst.serialize())
```

`FST.build` sorts unique keys. `FST.fromSorted` accepts a strictly increasing stream in Unicode scalar order, equivalent to unsigned UTF-8 byte order. Outputs are unsigned 32-bit integers. As each key arrives, the compiler seals the previous key's finished suffix, factors out the minimum output and interns equivalent states. Runtime arrays hold transition labels, targets, outputs and final values. Search dictionaries use posting list ordinals as outputs.

## Work with snapshots

| Operation | Visibility |
| --- | --- |
| `writer.flush()` | Converts buffered documents to a new immutable segment. |
| `writer.getReader()` | Includes staged changes and retains the last published generation number. |
| `writer.commit()` | Publishes the next generation when needed and returns its reader. |
| `writer.rollback()` | Restores the last commit and keeps the writer open. |
| `writer.forceMerge(n)` | Compacts to at most `n` segments, default one, and removes deleted postings. Publish with `commit()`. |
| `writer.close()` | Commits pending changes and closes the writer. |

A reader keeps its own set of deletion masks. Its stored documents and query results stay stable during subsequent changes. Use `IndexWriter.fromReader(reader)` for an independent writable copy. `new MemoryDirectory()` shares published generations between instances in one process.

The writer flushes at 1,024 buffered documents by default. The default merge factor is eight. A factor of zero selects manual merging. Automatic compaction merges adjacent runs of similar size with a logarithmic segment budget for uneven batches. Each merge builds a live document ID map and merges sorted term streams. Positions transfer directly from the previous postings.

### File storage

`FSDirectory` provides synchronous commits in a dedicated local folder. Readers load the current segments into memory. Size the process for the live index, retained readers and temporary merge buffers. Run indexing on a worker when the application needs a responsive event loop.

Each `segment-<id>.lts` file stores documents, field transducers and delta-encoded posting lists. The `index.lts` manifest records the generation, schema, segment identities, checksums and deletion masks. Files carry version tags and CRC32 checksums. Portable bytes from `reader.serialize()` include the manifest and all required segments in one snapshot.

During publication a writer acquires `write.lock`, checks the base generation, syncs new files and atomically renames the manifest. Existing in-memory readers stay usable when retired files are removed. A conflicting publisher receives `CommitConflictError`. Open the latest commit and replay the intended changes. After a process crash, confirm that all publishers have stopped before clearing a leftover `write.lock`. The last published manifest determines the visible generation.

## Verify locally

| Command | Check |
| --- | --- |
| `npm test` | Compile and run unit, randomized, persistence and cross-process tests. |
| `npm run typecheck` | Compile a strict TypeScript consumer of the public API. |
| `npm run coverage` | Display local V8 coverage with Node.js 24. |
| `npm run test:package` | Pack and install in a temporary project, compile a consumer and exercise both entry points. |
| `npm run test:browser` | Load the built core as native browser modules in headless Chrome. Set `CHROME_BIN` to choose the executable. |
| `npm run test:reference` | Compare against Java Lucene 10.6.1 using a JDK 21 or newer. The first run downloads the checksum-verified core jar from Maven Central into `.reference`. |
| `npm run benchmark -- 15000` | Measure indexing, merging, snapshot size, reopening and query latency on a deterministic synthetic collection. |

The reference suite also checks results across commits, deletions and force merges. It uses exact floating-point bit comparisons for scores and checks every returned document in order. The scanner tables can be reproduced after the reference run with `java -cp .reference/lucene-core-10.6.1.jar reference/Tables.java > src/token-data.ts`.
