import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'lucene-browser-'))
try {
  cpSync('dist', join(dir, 'dist'), { recursive: true })
  const page = join(dir, 'index.html')
  writeFileSync(
    page,
    [
      '<!doctype html><meta charset="utf-8"><body>Loading<script type="module">',
      "import {IndexWriter,IndexReader,FST} from './dist/index.js'",
      'const w=new IndexWriter({maxBufferedDocs:1})',
      "w.addDocuments([{id:'doc1',body:'An inverted index'},{id:'doc2',body:'a separate segment'}])",
      'const old=w.commit()',
      "w.deleteDocument('doc2')",
      'w.forceMerge()',
      'const r=IndexReader.deserialize(w.commit().serialize())',
      "const fst=FST.build([['fox',17],['box',3]])",
      "const result=[old.numDocs,r.numDocs,r.search('invreted~1').hits[0].id,r.count('\"inverted index\"'),fst.get('box')]",
      'document.body.textContent=JSON.stringify(result)',
      '</script></body>',
    ].join('\n'),
  )
  const html = execFileSync(
    process.env.CHROME_BIN ?? 'google-chrome',
    [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--disable-background-networking',
      '--user-data-dir=' + join(dir, 'profile'),
      '--allow-file-access-from-files',
      '--dump-dom',
      pathToFileURL(page).href,
    ],
    { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  assert.ok(html.includes('<body>[2,1,"doc1",1,3]</body>'), html)
  console.log('Browser ESM, snapshots, merging, phrase search, fuzzy search and FST lookup passed')
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
