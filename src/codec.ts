import { integer } from './util.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let value = i
  for (let j = 0; j < 8; j++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  return value
})

export function checksum(bytes: Uint8Array): number {
  let crc = -1
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255]
  return ~crc >>> 0
}

export class Encoder {
  private data = new Uint8Array(256)
  private size = 0
  constructor(magic: string) {
    this.raw(encoder.encode(magic))
  }
  private reserve(n: number) {
    if (this.size + n <= this.data.length) return
    const copy = new Uint8Array(Math.max(this.size + n, this.data.length * 2))
    copy.set(this.data)
    this.data = copy
  }
  private raw(bytes: Uint8Array) {
    this.reserve(bytes.length)
    this.data.set(bytes, this.size)
    this.size += bytes.length
  }
  uint(n: number): void {
    integer(n, 'unsigned integer', 0, 0xffffffff)
    this.reserve(5)
    while (n >= 128) {
      this.data[this.size++] = (n & 127) | 128
      n >>>= 7
    }
    this.data[this.size++] = n
  }
  bytes(bytes: Uint8Array): void {
    this.uint(bytes.length)
    this.raw(bytes)
  }
  text(s: string): void {
    this.bytes(encoder.encode(s))
  }
  finish(): Uint8Array {
    this.reserve(4)
    new DataView(this.data.buffer).setUint32(this.size, checksum(this.data.subarray(0, this.size)), true)
    return this.data.slice(0, this.size + 4)
  }
}

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Corrupt index data')
}

export class Decoder {
  private readonly data: Uint8Array
  private at = 0
  constructor(raw: Uint8Array, magic: string) {
    check(raw instanceof Uint8Array && raw.length >= magic.length + 4)
    this.data = raw.subarray(0, -4)
    const expected = new DataView(raw.buffer, raw.byteOffset + this.data.length, 4).getUint32(0, true)
    if (checksum(this.data) !== expected) throw new Error('Index checksum mismatch')
    if (decoder.decode(this.take(magic.length)) !== magic) throw new Error('Unsupported index format')
  }
  private take(n: number): Uint8Array {
    const offset = this.at
    this.at += n
    check(this.at <= this.data.length)
    return this.data.subarray(offset, this.at)
  }
  uint(): number {
    let n = 0
    for (let shift = 0; ; shift += 7) {
      check(this.at < this.data.length)
      const byte = this.data[this.at++]
      check(shift < 28 || byte < 16)
      n |= (byte & 127) << shift
      if (byte < 128) {
        check(shift === 0 || byte !== 0)
        return n >>> 0
      }
    }
  }
  count(minBytes = 1): number {
    const n = this.uint()
    check(n * minBytes <= this.data.length - this.at)
    return n
  }
  bytes(): Uint8Array {
    return this.take(this.uint())
  }
  text(): string {
    return decoder.decode(this.bytes())
  }
  end(): void {
    check(this.at === this.data.length)
  }
}
