import { check, Decoder, Encoder } from './codec.js'
import { compareTerms, integer, lowerBound, string } from './util.js'

export interface EditOptions {
  readonly maxEdits?: number
  readonly prefixLength?: number
  readonly transpositions?: boolean
}

export interface FuzzyMatch {
  readonly term: string
  readonly output: number
  readonly distance: number
}

type Arc = { label: number; target: number; output: number }
type Pending = { arcs: Arc[]; output: number }
type Cursor = { state: number; value: number; key: string }
type Frame = Cursor & { next: number }

class PackedStates {
  readonly offsets: Uint32Array
  readonly finals: Float64Array
  readonly labels: Uint32Array
  readonly targets: Uint32Array
  readonly outputs: Uint32Array
  constructor(offsets: number[], finals: number[], labels: number[], targets: number[], outputs: number[]) {
    this.offsets = Uint32Array.from(offsets)
    this.finals = Float64Array.from(finals)
    this.labels = Uint32Array.from(labels)
    this.targets = Uint32Array.from(targets)
    this.outputs = Uint32Array.from(outputs)
  }
}

class Compiler {
  private readonly states = new Map<string, number>()
  private readonly offsets = [0]
  private readonly finals: number[] = []
  private readonly labels: number[] = []
  private readonly targets: number[] = []
  private readonly outputs: number[] = []
  private readonly path: Pending[] = [{ arcs: [], output: -1 }]
  private previous: number[] = []
  size = 0

  // Push each subtree's common output to its incoming arc before interning.
  // Only the last key's path can still change in a sorted input stream.
  private seal(node: Pending): { target: number; output: number } {
    let output = node.output
    for (const arc of node.arcs) if (output < 0 || arc.output < output) output = arc.output
    if (output < 0) output = 0
    const final = node.output < 0 ? -1 : node.output - output
    let signature = String(final)
    for (const arc of node.arcs) signature += '|' + arc.label + ',' + arc.target + ',' + (arc.output - output)
    let target = this.states.get(signature)
    if (target === undefined) {
      target = this.finals.length
      this.states.set(signature, target)
      this.finals.push(final)
      for (const arc of node.arcs) {
        this.labels.push(arc.label)
        this.targets.push(arc.target)
        this.outputs.push(arc.output - output)
      }
      this.offsets.push(this.labels.length)
    }
    return { target, output }
  }
  private closeTo(length: number) {
    while (this.path.length > length + 1) {
      const child = this.seal(this.path.pop()!)
      const depth = this.path.length - 1
      this.path[depth].arcs.push({ label: this.previous[depth], ...child })
    }
  }
  add(key: string, value: number) {
    string(key, 'FST key')
    integer(value, 'FST output', 0, 0xffffffff)
    const next = Array.from(key, (c) => c.codePointAt(0)!)
    let shared = 0
    while (shared < next.length && next[shared] === this.previous[shared]) shared++
    if (this.size && (shared === next.length || next[shared] < this.previous[shared]))
      throw new RangeError('FST keys must be unique and sorted in Unicode scalar order')
    this.closeTo(shared)
    for (let i = shared; i < next.length; i++) this.path.push({ arcs: [], output: -1 })
    this.path[next.length].output = value
    this.previous = next
    this.size++
  }
  finish() {
    this.closeTo(0)
    const root = this.seal(this.path[0])
    return {
      initial: root.output,
      data: new PackedStates(this.offsets, this.finals, this.labels, this.targets, this.outputs),
    }
  }
}

type Row = { start: number; cells: number[] }
function cost(row: Row, col: number): number {
  return row.cells[col - row.start] ?? Infinity
}

export function editOptions(options: EditOptions): Required<EditOptions> {
  const { maxEdits = 2, prefixLength = 0, transpositions = true } = options
  integer(maxEdits, 'maxEdits', 0, 2)
  integer(prefixLength, 'prefixLength')
  if (typeof transpositions !== 'boolean') throw new TypeError('Expected boolean transpositions')
  return { maxEdits, prefixLength, transpositions }
}

/** Minimal acyclic subsequential transducer with additive unsigned integer outputs. */
export class FST {
  readonly #data: PackedStates
  readonly #initial: number
  readonly size: number
  private constructor(data: PackedStates, initial: number, size: number) {
    this.#data = data
    this.#initial = initial
    this.size = size
    Object.freeze(this)
  }

  static build(entries: Iterable<readonly [string, number]>): FST {
    return FST.fromSorted(Array.from(entries).sort(([a], [b]) => compareTerms(a, b)))
  }

  static fromSorted(entries: Iterable<readonly [string, number]>): FST {
    const compiler = new Compiler()
    for (const [key, value] of entries) compiler.add(key, value)
    const { data, initial } = compiler.finish()
    return new FST(data, initial, compiler.size)
  }

  get stateCount(): number {
    return this.#data.finals.length
  }
  get arcCount(): number {
    return this.#data.labels.length
  }

  private follow(key: string): Cursor | undefined {
    string(key, 'FST key')
    const { offsets, labels, outputs, targets } = this.#data
    let state = this.stateCount - 1,
      value = this.#initial
    for (const char of key) {
      const label = char.codePointAt(0)!
      const end = offsets[state + 1]
      const i = lowerBound(labels, label, offsets[state], end)
      if (i === end || labels[i] !== label) return undefined
      value += outputs[i]
      state = targets[i]
    }
    return { key, state, value }
  }

  get(key: string): number | undefined {
    const cursor = this.follow(key)
    if (!cursor) return undefined
    const final = this.#data.finals[cursor.state]
    return final < 0 ? undefined : cursor.value + final
  }

  private child(parent: Cursor, arc: number): Cursor {
    const { targets, labels, outputs } = this.#data
    return {
      state: targets[arc],
      value: parent.value + outputs[arc],
      key: parent.key + String.fromCodePoint(labels[arc]),
    }
  }

  *entries(prefix = ''): Generator<readonly [string, number]> {
    const cursor = this.follow(prefix)
    if (!cursor) return
    const { offsets, finals } = this.#data
    const stack: Frame[] = [{ ...cursor, next: -1 }]
    while (stack.length) {
      const node = stack[stack.length - 1]
      if (node.next === -1) {
        node.next = offsets[node.state]
        const final = finals[node.state]
        if (final >= 0) yield [node.key, node.value + final]
      } else if (node.next === offsets[node.state + 1]) stack.pop()
      else stack.push({ ...this.child(node, node.next++), next: -1 })
    }
  }

  seekCeil(key: string): readonly [string, number] | undefined {
    string(key, 'FST key')
    if (!this.size) return undefined
    const { offsets, labels, finals } = this.#data
    let node: Cursor = { key: '', state: this.stateCount - 1, value: this.#initial }
    let successor: Cursor | undefined
    for (const ch of key) {
      const label = ch.codePointAt(0)!
      const end = offsets[node.state + 1]
      const i = lowerBound(labels, label, offsets[node.state], end)
      if (i === end) {
        if (!successor) return undefined
        node = successor
        break
      }
      if (labels[i] !== label) {
        node = this.child(node, i)
        break
      }
      if (i + 1 < end) successor = this.child(node, i + 1)
      node = this.child(node, i)
    }
    while (finals[node.state] < 0) node = this.child(node, offsets[node.state])
    return [node.key, node.value + finals[node.state]]
  }

  /** Intersect the FST with a banded edit-distance automaton, in key order. */
  *fuzzy(term: string, options: EditOptions = {}): Generator<FuzzyMatch> {
    string(term, 'fuzzy term')
    const { maxEdits: k, prefixLength, transpositions } = editOptions(options)
    const chars = Array.from(term)
    const prefix = chars.slice(0, prefixLength).join('')
    const cursor = this.follow(prefix)
    if (!cursor) return
    const pattern = chars.slice(prefixLength).map((c) => c.codePointAt(0)!)
    const n = pattern.length
    const { offsets, labels, finals } = this.#data
    const zero: Row = { start: 0, cells: Array.from({ length: Math.min(n, k) + 1 }, (_, i) => i) }
    const stack: (Frame & { row: Row; label: number })[] = [{ ...cursor, next: -1, row: zero, label: -1 }]
    while (stack.length) {
      const depth = stack.length
      const node = stack[depth - 1]
      if (node.next === -1) {
        node.next = offsets[node.state]
        const distance = cost(node.row, n)
        if (finals[node.state] >= 0 && distance <= k)
          yield { term: node.key, output: node.value + finals[node.state], distance }
      }
      if (node.next === offsets[node.state + 1] || depth > n + k) {
        stack.pop()
        continue
      }
      const arc = node.next++,
        label = labels[arc]
      const start = Math.max(0, depth - k)
      const row: Row = { start, cells: [] }
      let min = Infinity
      for (let j = start; j <= Math.min(n, depth + k); j++) {
        let d = Math.min(
          cost(node.row, j) + 1,
          cost(row, j - 1) + 1,
          cost(node.row, j - 1) + (pattern[j - 1] === label ? 0 : 1),
        )
        if (
          transpositions &&
          depth > 1 &&
          j >= 2 &&
          pattern[j - 2] === label &&
          pattern[j - 1] === node.label
        )
          d = Math.min(d, cost(stack[depth - 2].row, j - 2) + 1)
        row.cells.push(d)
        min = Math.min(min, d)
      }
      if (min <= k) stack.push({ ...this.child(node, arc), next: -1, label, row })
    }
  }

  serialize(): Uint8Array {
    const out = new Encoder('FST1')
    const { offsets, labels, targets, outputs, finals } = this.#data
    out.uint(this.#initial)
    out.uint(this.stateCount)
    for (let state = 0; state < this.stateCount; state++) {
      const count = offsets[state + 1] - offsets[state]
      out.uint(2 * count + (finals[state] >= 0 ? 1 : 0))
      if (finals[state] >= 0) out.uint(finals[state])
      let previous = 0
      for (let i = offsets[state]; i < offsets[state + 1]; i++) {
        out.uint(labels[i] - previous)
        out.uint(state - targets[i])
        out.uint(outputs[i])
        previous = labels[i]
      }
    }
    return out.finish()
  }

  static deserialize(bytes: Uint8Array): FST {
    const input = new Decoder(bytes, 'FST1')
    const initial = input.uint(),
      states = input.count()
    check(states > 0)
    const offsets = [0],
      finals: number[] = [],
      labels: number[] = [],
      targets: number[] = [],
      outputs: number[] = []
    const maxOutputs: number[] = [],
      sizes: number[] = []
    for (let s = 0; s < states; s++) {
      const header = input.uint()
      const final = header & 1 ? input.uint() : -1
      let max = final,
        size = final >= 0 ? 1 : 0,
        label = 0
      finals.push(final)
      for (let j = 0; j < header >>> 1; j++) {
        const delta = input.uint()
        label += delta
        const target = s - input.uint(),
          output = input.uint()
        check((j === 0 || delta > 0) && label <= 0x10ffff && (label < 0xd800 || label > 0xdfff))
        check(target >= 0 && target < s)
        labels.push(label)
        targets.push(target)
        outputs.push(output)
        max = Math.max(max, output + maxOutputs[target])
        size += sizes[target]
      }
      check((size > 0 || states === 1) && size <= 0xffffffff && max + initial <= 0xffffffff)
      offsets.push(labels.length)
      sizes.push(size)
      maxOutputs.push(max)
    }
    input.end()
    return new FST(new PackedStates(offsets, finals, labels, targets, outputs), initial, sizes[states - 1])
  }
}
