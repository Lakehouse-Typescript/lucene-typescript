# Lucene TypeScript

Full-text search for Node.js and browsers. Index documents, search an immutable snapshot and inspect why each result ranked where it did. The ESM library includes TypeScript declarations and runs with zero runtime dependencies.

Node.js 20+ · [Quick start](#run-locally) · [Install from source](#install-from-source) · [Add semantic matches](#add-semantic-matches) · [Persist a commit](#persist-a-commit) · [Compatibility](#compatibility) · [Guide](https://github.com/Lakehouse-Typescript/lucene-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [License](#license)

```ts
import { IndexWriter } from 'lucene-typescript'

const writer = new IndexWriter()
writer.addDocuments([
  { id: 'a', body: 'An inverted index maps words to documents.' },
  { id: 'b', body: 'An inverted positional index also stores locations.' },
  { id: 'c', body: 'A search engine ranks documents.' },
])

const reader = writer.commit()
const page = reader.search('"inverted index"~1')

console.log(page.hits.map(hit => hit.id)) // ['a', 'b']
console.log(reader.postings('body', 'inverted'))
console.log(reader.explain('"inverted index"~1', 'b'))
```

The first hit contains the exact phrase. The second uses the one intervening position allowed by `~1`. On a single word, the same suffix allows one edit, as in `serach~1`.

## Run locally

Use Node.js 20 or later and npm from this directory.

```sh
npm ci
npm test
npm run demo
npm run demo -- 'title:search OR "inverted index"~1'
```

[Install from source](#install-from-source) to use this checkout in another project.

## What the engine does

| Component | Implementation |
| --- | --- |
| Inverted index | Each indexed field maps terms to sorted document IDs, frequencies and token positions. Stored fields can be selected independently. |
| Term dictionary | A minimal acyclic finite-state transducer maps Unicode terms to posting list ordinals. Shared output prefixes and equivalent suffix states reduce duplication. |
| Ranking | BM25 uses field statistics across segments, Lucene byte-length norms and 32-bit scoring. A bounded heap collects the best hits. |
| Phrase search | Exact phrases intersect positions. Sloppy phrases score by proximity and track distinct occurrences of repeated terms. |
| Fuzzy search | A banded edit-distance calculation traverses the transducer, prunes branches and selects competitive terms across all segments. |
| Index lifecycle | Readers keep a stable view as writers flush, update, delete and merge. Merges remap postings directly, including fields stored only in the index. |

## Persist a commit

```ts
import { IndexReader, IndexWriter } from 'lucene-typescript'
import { FSDirectory } from 'lucene-typescript/node'

const directory = new FSDirectory('./articles-index')
const writer = IndexWriter.open(directory, {
  fields: { title: { boost: 2 }, topic: { type: 'keyword' } },
})
writer.updateDocument({
  id: 'segments',
  title: 'Immutable segments',
  body: 'Search an earlier snapshot during an update.',
  topic: 'indexing',
})
writer.close()

const reader = IndexReader.open(directory)
console.log(reader.search('title:segments AND topic:indexing'))
```

The core entry point works in browsers. Save `reader.serialize()` as a `Uint8Array` and reopen it with `IndexReader.deserialize(bytes)`. The Node entry point uses a dedicated local directory for incremental commits.

## Compatibility

This is an independent TypeScript implementation of the search features above. It uses its own versioned index format and a focused query language. The Java comparison suite runs [Apache Lucene 10.6.1](https://repo.maven.apache.org/maven2/org/apache/lucene/lucene-core/10.6.1/) as a reference and compares token text, positions, offsets, hit order and score bits. The runtime executes in JavaScript.

The [guide](GUIDE.md) covers field configuration, query examples, ranking, file layout, snapshots and local verification. [The runnable example](examples/search.mjs) combines queries with updates to the index.

## Add semantic matches

Use the same document IDs for text hits and a [FAISS vector index](https://github.com/Lakehouse-Typescript/faiss-typescript). The [LakeFlow search example](https://github.com/Lakehouse-Typescript/lakeflow-typescript/blob/main/docs/search.md) combines the two ranked lists and explains how each document earned its score.

## Install from source

Run these commands from the repository root to test the package in a temporary project. The final command prints `IndexWriter`, confirming that the installed package exports it.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
(cd "$app" && node --input-type=module -e "import { IndexWriter } from 'lucene-typescript'; console.log(IndexWriter.name)")
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for attribution.
