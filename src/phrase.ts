import type { Postings } from './segment.js'
import { lowerBound } from './util.js'

type Matcher = (cursors: Uint32Array) => number

// Use absolute indices into each posting list. The exclusive ends keep every
// seek inside the current document without creating a subarray for each term.
function exactMatcher(lists: Postings[], offsets: number[], needsScores: boolean): Matcher {
  const indices = new Uint32Array(lists.length)
  const ends = new Uint32Array(lists.length)
  return (cursors) => {
    let anchor = 0
    for (let i = 0; i < lists.length; i++) {
      const starts = lists[i].starts
      indices[i] = starts[cursors[i]]
      ends[i] = starts[cursors[i] + 1]
      if (ends[i] - indices[i] < ends[anchor] - indices[anchor]) {
        anchor = i
      }
    }

    // The shortest list bounds candidate starts, even for a frequent leading term.
    const positions = lists[anchor].positions
    let hits = 0
    outer: for (let pos = indices[anchor]; pos < ends[anchor]; pos++) {
      const start = positions[pos] - offsets[anchor]
      if (start < 0) {
        continue
      }
      for (let i = 0; i < lists.length; i++) {
        if (i === anchor) {
          continue
        }
        const target = start + offsets[i]
        const list = lists[i].positions
        let index = indices[i]
        if (list[index] < target) {
          // Consecutive hits usually need just one step.
          index++
          if (index < ends[i] && list[index] < target) {
            index = lowerBound(list, target, index + 1, ends[i])
          }
          if (index === ends[i]) {
            return hits
          }
          indices[i] = index
        }
        if (list[index] !== target) {
          continue outer
        }
      }
      if (!needsScores) {
        return 1
      }
      hits++
    }
    return hits
  }
}

// One matcher per segment. Only the document bounds and cursors change between hits.
export function phraseMatcher(
  lists: Postings[],
  offsets: number[],
  terms: string[],
  slop: number,
  needsScores: boolean,
): Matcher {
  if (slop === 0) {
    return exactMatcher(lists, offsets, needsScores)
  }
  const size = lists.length
  const indices = new Uint32Array(size)
  const ends = new Uint32Array(size)
  const next = new Int32Array(size).fill(-1)
  const skip = new Uint32Array(size)
  const last = new Map<string, number>()
  for (let i = 0; i < size; i++) {
    const previous = last.get(terms[i])
    if (previous !== undefined) {
      next[previous] = i
      skip[i] = skip[previous] + 1
    }
    last.set(terms[i], i)
  }

  // Only the terms advanced in a window need their relative positions recomputed.
  const aligned = new Int32Array(size)
  let high: number
  function align(i: number) {
    const position = lists[i].positions[indices[i]] - offsets[i]
    aligned[i] = position
    high = Math.max(high, position)
  }

  // Repeated terms share a posting list and must consume different occurrences.
  // Propagate collisions by advancing the later occurrence in the repeat group.
  function advance(i: number): boolean {
    while (true) {
      if (++indices[i] === ends[i]) {
        return false
      }
      align(i)
      const other = next[i]
      if (other === -1 || indices[other] !== indices[i]) {
        return true
      }
      i = other
    }
  }

  return (cursors) => {
    high = -Infinity
    for (let i = 0; i < size; i++) {
      const starts = lists[i].starts
      const start = starts[cursors[i]] + skip[i]
      ends[i] = starts[cursors[i] + 1]
      if (start >= ends[i]) {
        return 0
      }
      indices[i] = start
      align(i)
    }
    let frequency = 0
    while (true) {
      let lead = 0,
        second = Infinity
      for (let i = 1; i < size; i++) {
        const value = aligned[i]
        if (value < aligned[lead]) {
          second = aligned[lead]
          lead = i
        } else {
          second = Math.min(second, value)
        }
      }
      let width = high - aligned[lead]
      // Only scoring needs the tightest window before the lead passes its successor.
      let more: boolean
      while (true) {
        if (!needsScores && width <= slop) {
          return 1
        }
        more = advance(lead)
        if (!more || aligned[lead] > second) {
          break
        }
        width = Math.min(width, high - aligned[lead])
      }
      if (width <= slop) {
        frequency = Math.fround(frequency + Math.fround(1 / (1 + width)))
      }
      if (!more) {
        return frequency
      }
    }
  }
}
