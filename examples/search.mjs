// Run `npm run demo` from the repository root.

import { IndexWriter, IndexReader, q } from 'lucene-typescript'

const writer = new IndexWriter({
  fields: { title: { boost: 2 }, topic: { type: 'keyword' } },
})

writer.addDocuments([
  {
    id: 'text',
    title: 'Full text search',
    body: 'An inverted index maps each term to the documents that contain it.',
    topic: 'indexing',
  },
  {
    id: 'disk',
    title: 'Immutable segments',
    body: 'The search engine merges small segments into a larger index.',
    topic: 'indexing',
  },
])
const first = writer.commit()
writer.addDocuments([
  {
    id: 'score',
    title: 'BM25 ranking',
    body: 'Search results reflect term frequency and document length.',
    topic: 'ranking',
  },
  {
    id: 'phrase',
    title: 'Phrase search',
    body: 'An inverted positional index records where each term occurs.',
    topic: 'queries',
  },
])

const split = writer.commit()
writer.forceMerge()
const reader = IndexReader.deserialize(writer.commit().serialize())
console.log('Documents in the first snapshot', first.numDocs)
console.log('Segments before and after merging', split.segments.length, reader.segments.length)
const input = process.argv.slice(2).join(' ')
const queries = input
  ? [input]
  : [
      '"inverted index"~1',
      'serach~1',
      'title:search^2 OR body:search',
      q.boolean({
        must: [q.term('body', 'index')],
        filter: [q.term('topic', 'indexing')],
      }),
    ]
for (const query of queries) {
  console.log('\nQuery', typeof query === 'string' ? query : JSON.stringify(query))
  const { hits, totalHits } = reader.search(query)
  console.log('Matches', totalHits)
  for (const hit of hits) console.log(hit.score.toFixed(5), hit.id, hit.document.title)
}
