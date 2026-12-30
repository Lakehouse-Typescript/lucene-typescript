import {
  type Document,
  type TermVectorDocument,
  type TermVectorResponse,
  type Query,
  type SearchHit,
  type SearchOptions,
  type FieldStatistics,
  type Directory,
  IndexWriter,
  IndexReader,
  IndexSearcher,
  FST,
  MemoryDirectory,
  q,
  parseQuery,
} from 'lucene-typescript'
import { FSDirectory } from 'lucene-typescript/node'

export function useIndex(directory: Directory = new MemoryDirectory()): readonly SearchHit[] {
  const writer = IndexWriter.open(directory, { fields: { tag: { type: 'keyword' }, title: { boost: 2 } } })
  const doc: Document = {
    id: '1',
    title: 'Full text search',
    body: 'Immutable segments',
    tag: ['TS', 'Java'],
    year: 2026,
  }
  writer.addDocument(doc)
  const reader = writer.commit()
  const queries: Query[] = [
    q.phrase('title', 'full text', 1),
    q.fuzzy('title', 'search', { maxEdits: 1, transpositions: true }),
    { type: 'term', field: 'tag', term: 'TS' },
    parseQuery('body:segments'),
  ]
  const result = new IndexSearcher(reader, { k1: 1.4 }).search(q.boolean({ should: queries }), { limit: 3 })
  const page = reader.search(queries[0], { limit: 1, tieBreak: 'id' })
  const after = page.hits.at(-1)
  if (after) reader.search(queries[0], { after, tieBreak: 'id' })
  const stats: FieldStatistics = reader.fieldStats('title')
  const fst = FST.build([['term', stats.docCount]])
  if (fst.get('term') !== 1) throw new Error('Unexpected term')
  return result.hits
}
export const load = (path: string) => IndexReader.open(new FSDirectory(path))
export const roundTrip = (reader: IndexReader) => IndexReader.deserialize(reader.serialize())

// @ts-expect-error Each document has a stable string id.
const bad: Document = { body: 'missing id' }
// @ts-expect-error Edit limits are numeric.
q.fuzzy('body', 'colour', { maxEdits: 'two' })
void bad
// @ts-expect-error Tie rules use the stored ID or internal document number.
const unsupported: SearchOptions = { tieBreak: 'title' }
void unsupported

export function importVectors(response: TermVectorResponse, update: TermVectorDocument) {
  const writer = new IndexWriter()
  writer.addTermVectors(response)
  writer.updateTermVectors(update)
  return writer.commit().postings('body', 'red')
}
