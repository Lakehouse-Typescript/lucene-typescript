import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CommitConflictError, readManifest, type Directory, type DirectoryData } from './directory.js'

function missing(error: unknown): boolean {
  return (error as { code?: string })?.code === 'ENOENT'
}
function writeSynced(path: string, data: Uint8Array) {
  const fd = openSync(path, 'wx')
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function remove(path: string) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (!missing(error)) throw error
  }
}

/** Local, single-publisher directory. Readers hold independent in-memory snapshots. */
export class FSDirectory implements Directory {
  readonly path: string
  constructor(path: string) {
    this.path = resolve(path)
    mkdirSync(this.path, { recursive: true })
  }
  private file(id: number): string {
    return join(this.path, 'segment-' + id + '.lts')
  }
  private get manifest(): string {
    return join(this.path, 'index.lts')
  }
  private current(): Buffer | undefined {
    try {
      return readFileSync(this.manifest)
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
  }
  private syncDirectory() {
    if (process.platform === 'win32') return
    const fd = openSync(this.path, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  read(): DirectoryData | undefined {
    // An intervening merge may retire a file between reading the manifest and opening it.
    for (let attempt = 0; attempt < 8; attempt++) {
      const manifest = this.current()
      if (!manifest) return undefined
      const { files } = readManifest(manifest)
      try {
        return { manifest, segments: new Map(files.map(({ id }) => [id, readFileSync(this.file(id))])) }
      } catch (error) {
        if (!missing(error) || this.current()?.equals(manifest)) throw error
      }
    }
    throw new CommitConflictError('Index changed repeatedly during open')
  }

  publish(expectedGeneration: number, data: DirectoryData): void {
    const lock = join(this.path, 'write.lock')
    let fd: number
    try {
      fd = openSync(lock, 'wx')
    } catch (error) {
      if ((error as { code?: string }).code === 'EEXIST')
        throw new CommitConflictError('Another writer holds write.lock')
      throw error
    }
    const temp = join(this.path, '.pending-' + randomUUID())
    try {
      const previous = this.current()
      const old = previous && readManifest(previous)
      if ((old?.generation ?? 0) !== expectedGeneration) throw new CommitConflictError()
      const next = readManifest(data.manifest)
      if (next.generation !== expectedGeneration + 1) throw new Error('Invalid commit generation')
      const existing = new Map(old?.files.map(({ id, crc }) => [id, crc]))
      for (const { id, crc } of next.files) {
        if (existing.has(id)) {
          if (existing.get(id) !== crc) throw new Error('Immutable segment changed')
          existing.delete(id)
          continue
        }
        const bytes = data.segments.get(id)
        if (!bytes) throw new Error('Missing segment ' + id)
        writeSynced(temp, bytes)
        renameSync(temp, this.file(id))
      }
      this.syncDirectory()
      writeSynced(temp, data.manifest)
      renameSync(temp, this.manifest)
      this.syncDirectory()
      // The new manifest is visible. Retired files are safe to reclaim now.
      for (const id of existing.keys()) {
        try {
          remove(this.file(id))
        } catch {
          /* A reader can still hold an open file on Windows. */
        }
      }
    } finally {
      try {
        remove(temp)
      } finally {
        closeSync(fd)
        remove(lock)
      }
    }
  }
}
