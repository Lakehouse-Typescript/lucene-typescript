import { integer, nonnegative } from './util.js'

export interface BM25Options {
  readonly k1?: number
  readonly b?: number
}

export interface BM25Input {
  readonly frequency: number
  readonly length: number
  readonly averageLength: number
  readonly docCount: number
  readonly docFreq: number
  readonly boost?: number
}

const f = Math.fround

// The first 24 values are reserved, followed by a four-significant-bit float.
export function encodeNorm(length: number): number {
  integer(length, 'length')
  if (length < 40) return length
  const n = length - 24
  const shift = 28 - Math.clz32(n)
  return 24 + ((shift + 1) << 3) + ((n >>> shift) & 7)
}

export function decodeNorm(code: number): number {
  integer(code, 'norm', 0, 255)
  if (code < 40) return code
  const n = code - 24
  return 24 + ((n & 7) | 8) * 2 ** ((n >>> 3) - 1)
}

export class BM25Similarity {
  readonly k1: number
  readonly b: number
  constructor({ k1 = 1.2, b = 0.75 }: BM25Options = {}) {
    this.k1 = nonnegative(k1, 'k1')
    this.b = nonnegative(b, 'b')
    if (b > 1) throw new RangeError('b must be between 0 and 1')
    Object.freeze(this)
  }
  idf(docFreq: number, docCount: number): number {
    integer(docCount, 'docCount', 1)
    integer(docFreq, 'docFreq', 0, docCount)
    return f(Math.log(1 + (docCount - docFreq + 0.5) / (docFreq + 0.5)))
  }
  score({ frequency, length, averageLength, docCount, docFreq, boost = 1 }: BM25Input): number {
    nonnegative(frequency, 'frequency')
    nonnegative(boost, 'boost')
    const scorer = this.scorer(this.idf(docFreq, docCount), averageLength, boost)
    return scorer(frequency, encodeNorm(length))
  }
  /** @internal */
  scorer(idf: number, averageLength: number, boost: number): (frequency: number, norm: number) => number {
    if (typeof averageLength !== 'number' || !Number.isFinite(f(averageLength)) || f(averageLength) <= 0)
      throw new RangeError('Expected positive averageLength')
    const b = f(this.b),
      k = f(this.k1),
      avg = f(averageLength)
    const weight = nonnegative(f(f(idf) * f(boost)), 'BM25 weight')
    const cache = new Float32Array(256)
    return (frequency, norm) => {
      if (!frequency) return 0
      // Match the float rounding points of Lucene's monotone BM25 calculation.
      const inv =
        cache[norm] || (cache[norm] = f(1 / f(k * f(f(1 - b) + f(f(b * f(decodeNorm(norm))) / avg)))))
      return f(weight - f(weight / f(1 + f(f(frequency) * inv))))
    }
  }
}
