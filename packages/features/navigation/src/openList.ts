/**
 * The open list of A* and Dijkstra: a binary heap of node numbers with decrease-key. Ordered by estimate, then by
 * the larger cost so far, then by number. That is a total order, so searches do not depend on insertion order.
 */
export class OpenList {
  private readonly estimate: Float64Array;
  private readonly heap: Int32Array;
  /** Position of a node in `heap`, or -1. */
  private readonly at: Int32Array;
  private cost: Float64Array;
  size = 0;

  constructor(maxNodes: number) {
    this.estimate = new Float64Array(maxNodes);
    this.heap = new Int32Array(maxNodes);
    this.at = new Int32Array(maxNodes);
    this.cost = this.estimate;
  }

  /** Empties the list for a search over nodes `0..nodes-1` whose costs so far are kept in `cost`. */
  reset(nodes: number, cost: Float64Array): void {
    this.at.fill(-1, 0, nodes);
    this.cost = cost;
    this.size = 0;
  }

  /** Like `reset`, for a search that calls `forget` for every node before it first adds it. */
  restart(cost: Float64Array): void {
    this.cost = cost;
    this.size = 0;
  }

  forget(node: number): void {
    this.at[node] = -1;
  }

  /** Adds a node, or moves it up after its cost went down. */
  push(node: number, estimate: number): void {
    const { heap, at } = this;
    this.estimate[node] = estimate;
    let i = at[node] as number;
    if (i < 0) i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const parent = heap[p] as number;
      if (!this.before(node, parent)) break;
      heap[i] = parent;
      at[parent] = i;
      i = p;
    }
    heap[i] = node;
    at[node] = i;
  }

  pop(): number {
    const { heap, at } = this;
    const top = heap[0] as number;
    at[top] = -1;
    const size = --this.size;
    if (size === 0) return top;
    const last = heap[size] as number;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= size) break;
      if (c + 1 < size && this.before(heap[c + 1] as number, heap[c] as number)) c++;
      const child = heap[c] as number;
      if (!this.before(child, last)) break;
      heap[i] = child;
      at[child] = i;
      i = c;
    }
    heap[i] = last;
    at[last] = i;
    return top;
  }

  private before(a: number, b: number): boolean {
    const ea = this.estimate[a] as number;
    const eb = this.estimate[b] as number;
    if (ea !== eb) return ea < eb;
    const ca = this.cost[a] as number;
    const cb = this.cost[b] as number;
    return ca !== cb ? ca > cb : a < b;
  }
}
