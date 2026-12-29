import { lowerBound } from './util.js'

// Intersect position lists after subtracting query offsets. The shortest list
// bounds candidate starts, even when the leading term occurs very often.
function exact(lists: Uint32Array[], offsets: number[]): number {
  let anchor = 0,
    hits = 0
  for (let i = 1; i < lists.length; i++) if (lists[i].length < lists[anchor].length) anchor = i
  const indices = new Uint32Array(lists.length)
  outer: for (const pos of lists[anchor]) {
    const start = pos - offsets[anchor]
    if (start < 0) continue
    for (let i = 0; i < lists.length; i++) {
      if (i === anchor) continue
      const target = start + offsets[i]
      const list = lists[i]
      if (list[indices[i]] < target) indices[i] = lowerBound(list, target, indices[i] + 1)
      if (indices[i] === list.length) return hits
      if (list[indices[i]] !== target) continue outer
    }
    hits++
  }
  return hits
}

export function phraseFrequency(
  lists: Uint32Array[],
  offsets: number[],
  terms: string[],
  slop: number,
): number {
  if (slop === 0) return exact(lists, offsets)
  const size = lists.length
  const indices = new Uint32Array(size)
  const next = new Int32Array(size).fill(-1)
  const last = new Map<string, number>()
  let high = -Infinity
  const aligned = (i: number) => lists[i][indices[i]] - offsets[i]
  for (let i = 0; i < size; i++) {
    const previous = last.get(terms[i])
    if (previous !== undefined) {
      next[previous] = i
      indices[i] = indices[previous] + 1
      if (indices[i] >= lists[i].length) return 0
    }
    last.set(terms[i], i)
    high = Math.max(high, aligned(i))
  }
  // Repeated terms must consume different occurrences. Resolve a collision
  // by advancing the later occurrence and propagating along the repeat group.
  function advance(i: number): boolean {
    while (true) {
      if (++indices[i] === lists[i].length) return false
      high = Math.max(high, aligned(i))
      const other = next[i]
      if (other === -1 || indices[other] !== indices[i]) return true
      i = other
    }
  }
  let frequency = 0
  while (true) {
    let lead = 0,
      second = Infinity
    for (let i = 1; i < size; i++) {
      const value = aligned(i)
      if (value < aligned(lead)) {
        second = aligned(lead)
        lead = i
      } else second = Math.min(second, value)
    }
    let width = high - aligned(lead)
    // Count the tightest window before the lead passes its successor.
    let more: boolean
    while ((more = advance(lead)) && aligned(lead) <= second) width = Math.min(width, high - aligned(lead))
    if (width <= slop) frequency = Math.fround(frequency + Math.fround(1 / (1 + width)))
    if (!more) return frequency
  }
}
