import { Schema } from './analysis.js'
import { check, Decoder, Encoder } from './codec.js'
import { Segment, type Leaf } from './segment.js'

export interface Snapshot {
  readonly generation: number
  readonly nextId: number
  readonly schema: Schema
  readonly leaves: readonly Leaf[]
}

export interface DirectoryData {
  readonly manifest: Uint8Array
  readonly segments: ReadonlyMap<number, Uint8Array>
}

/** Publish the whole commit atomically if the previous generation still matches. */
export interface Directory {
  read(): DirectoryData | undefined
  publish(expectedGeneration: number, data: DirectoryData): void
}

export class CommitConflictError extends Error {
  constructor(message = 'Index changed since the writer opened') {
    super(message)
    this.name = 'CommitConflictError'
  }
}

function copy(data: DirectoryData): DirectoryData {
  return {
    manifest: Uint8Array.from(data.manifest),
    segments: new Map(Array.from(data.segments, ([id, bytes]) => [id, Uint8Array.from(bytes)])),
  }
}

export class MemoryDirectory implements Directory {
  #data: DirectoryData | undefined
  read(): DirectoryData | undefined {
    return this.#data && copy(this.#data)
  }
  publish(expectedGeneration: number, data: DirectoryData): void {
    const old = this.#data ? readManifest(this.#data.manifest).generation : 0
    if (old !== expectedGeneration) throw new CommitConflictError()
    check(readManifest(data.manifest).generation === old + 1)
    this.#data = copy(data)
  }
}

function footer(bytes: Uint8Array): number {
  check(bytes.length >= 4)
  return new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, true)
}

const cached = new WeakMap<Segment, Uint8Array>()

export function encode(snapshot: Snapshot): DirectoryData {
  const manifest = new Encoder('LTS1')
  const segments = new Map<number, Uint8Array>()
  manifest.uint(snapshot.generation)
  manifest.uint(snapshot.nextId)
  manifest.text(JSON.stringify(snapshot.schema.options))
  manifest.uint(snapshot.leaves.length)
  for (const { segment, deleted } of snapshot.leaves) {
    let bytes = cached.get(segment)
    if (!bytes) {
      bytes = segment.serialize()
      cached.set(segment, bytes)
    }
    segments.set(segment.id, bytes)
    manifest.uint(segment.id)
    manifest.uint(footer(bytes))
    manifest.uint(deleted.size)
    let last = -1
    for (const doc of Array.from(deleted).sort((a, b) => a - b)) {
      manifest.uint(doc - last - 1)
      last = doc
    }
  }
  return { manifest: manifest.finish(), segments }
}

export function readManifest(bytes: Uint8Array) {
  const input = new Decoder(bytes, 'LTS1')
  const generation = input.uint(),
    nextId = input.uint()
  const schema = new Schema(JSON.parse(input.text()))
  const seen = new Set<number>()
  const files = Array.from({ length: input.count(3) }, () => {
    const id = input.uint(),
      crc = input.uint()
    check(id > 0 && id < nextId && !seen.has(id))
    seen.add(id)
    const deleted = new Set<number>()
    let last = -1
    for (let i = input.count(); i > 0; i--) {
      last += input.uint() + 1
      deleted.add(last)
    }
    return { id, crc, deleted }
  })
  input.end()
  check(nextId > 0)
  return { generation, nextId, schema, files }
}

export function decode(data: DirectoryData): Snapshot {
  const { generation, nextId, schema, files } = readManifest(data.manifest)
  const ids = new Set<string>()
  const leaves = files.map(({ id, crc, deleted }) => {
    const bytes = data.segments.get(id)
    check(bytes && footer(bytes) === crc)
    const segment = Segment.deserialize(bytes)
    check(segment.id === id)
    for (const i of deleted) check(i < segment.documents.length)
    segment.documents.forEach(({ id }, index) => {
      if (!deleted.has(index)) {
        check(!ids.has(id))
        ids.add(id)
      }
    })
    return { segment, deleted }
  })
  return { generation, nextId, schema, leaves }
}

export function pack(snapshot: Snapshot): Uint8Array {
  const data = encode(snapshot)
  const out = new Encoder('IDX1')
  out.bytes(data.manifest)
  for (const bytes of data.segments.values()) out.bytes(bytes)
  return out.finish()
}

export function unpack(bytes: Uint8Array): Snapshot {
  const input = new Decoder(bytes, 'IDX1')
  const manifest = input.bytes()
  const segments = new Map<number, Uint8Array>()
  for (const { id } of readManifest(manifest).files) segments.set(id, input.bytes())
  input.end()
  return decode({ manifest, segments })
}
