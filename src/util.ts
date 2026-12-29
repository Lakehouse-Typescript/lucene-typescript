export function integer(value: number, name: string, min = 0, max = 0x7fffffff): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(name + ' must be an integer between ' + min + ' and ' + max)
  return value
}

export function nonnegative(value: number, name: string): number {
  if (!Number.isFinite(Math.fround(value)) || typeof value !== 'number' || value < 0)
    throw new RangeError(name + ' must be finite and nonnegative')
  return value
}

export function string(value: unknown, name: string, allowEmpty = true): asserts value is string {
  if (typeof value !== 'string' || (!allowEmpty && !value.length) || /[\uD800-\uDFFF]/u.test(value))
    throw new TypeError('Invalid ' + name)
}

// Unicode scalar order agrees with the unsigned UTF-8 byte order of indexed terms.
export function compareTerms(a: string, b: string): number {
  let i = 0
  while (i < a.length && i < b.length) {
    const x = a.codePointAt(i)!
    const y = b.codePointAt(i)!
    if (x !== y) return x - y
    i += x > 65535 ? 2 : 1
  }
  return a.length - b.length
}

export function lowerBound(
  values: ArrayLike<number>,
  target: number,
  start = 0,
  end = values.length,
): number {
  while (start < end) {
    const mid = (start + end) >>> 1
    if (values[mid] < target) start = mid + 1
    else end = mid
  }
  return start
}

export class Heap<T> {
  private readonly data: T[] = []
  constructor(private readonly compare: (a: T, b: T) => number) {}
  get size(): number {
    return this.data.length
  }
  get top(): T {
    return this.data[0]
  }
  push(value: T): void {
    let i = this.data.length
    while (i > 0) {
      const parent = (i - 1) >>> 1
      if (this.compare(this.data[parent], value) <= 0) break
      this.data[i] = this.data[parent]
      i = parent
    }
    this.data[i] = value
  }
  pop(): T {
    const first = this.top
    const last = this.data.pop()!
    if (this.size) this.replace(last)
    return first
  }
  replace(value: T): void {
    let i = 0
    while (2 * i + 1 < this.size) {
      let child = 2 * i + 1
      if (child + 1 < this.size && this.compare(this.data[child + 1], this.data[child]) < 0) child++
      if (this.compare(value, this.data[child]) <= 0) break
      this.data[i] = this.data[child]
      i = child
    }
    this.data[i] = value
  }
}

// Merge sorted streams without materializing their combined vocabulary.
export function* mergeSorted<T>(streams: Iterable<T>[], compare: (a: T, b: T) => number): Generator<T> {
  const heap = new Heap<{ it: Iterator<T>; item: T; order: number }>(
    (a, b) => compare(a.item, b.item) || a.order - b.order,
  )
  streams.forEach((stream, order) => {
    const it = stream[Symbol.iterator]()
    const next = it.next()
    if (!next.done) heap.push({ it, item: next.value, order })
  })
  while (heap.size) {
    const cursor = heap.top
    yield cursor.item
    const next = cursor.it.next()
    if (next.done) heap.pop()
    else {
      cursor.item = next.value
      heap.replace(cursor)
    }
  }
}
