import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const dir = mkdtempSync(join(tmpdir(), 'lucene-typescript-'))
try {
  const [pkg] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', dir], {
      encoding: 'utf8',
    }),
  )
  const paths = pkg.files.map((f) => f.path)
  for (const file of [
    'dist/index.js',
    'dist/index.d.ts',
    'dist/node.js',
    'dist/node.d.ts',
    'README.md',
    'LICENSE',
    'NOTICE',
  ])
    assert.ok(paths.includes(file), file)
  assert.ok(!paths.some((file) => file.includes('node_modules') || file.endsWith('.jar')))
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}')
  execFileSync(
    'npm',
    ['install', '--offline', '--no-audit', '--ignore-scripts', '--no-fund', './' + pkg.filename],
    { cwd: dir },
  )
  copyFileSync('test/consumer.ts', join(dir, 'consumer.ts'))
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        lib: ['ES2022'],
        types: [],
        strict: true,
        exactOptionalPropertyTypes: true,
      },
      include: ['consumer.ts'],
    }),
  )
  execFileSync(resolve('node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], { cwd: dir, stdio: 'inherit' })
  writeFileSync(
    join(dir, 'verify.mjs'),
    [
      "import { useIndex, load, roundTrip } from './consumer.js'",
      "import assert from 'node:assert/strict'",
      "import { FSDirectory } from 'lucene-typescript/node'",
      "assert.equal(useIndex()[0].id, '1')",
      "assert.equal(useIndex(new FSDirectory('files'))[0].id, '1')",
      "assert.equal(roundTrip(load('files')).count('title:search'), 1)",
    ].join('\n'),
  )
  execFileSync(process.execPath, ['verify.mjs'], { cwd: dir, stdio: 'inherit' })
  console.log(pkg.filename, paths.length + ' files', pkg.size + ' bytes', 'installed, compiled and searched')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
