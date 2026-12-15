/** Groups of bodies, by entity slot, that touch each other or are joined (disjoint sets). */
export class Islands {
  private readonly parent: Uint16Array;

  constructor(maxEntities: number) {
    this.parent = new Uint16Array(maxEntities + 1);
  }

  /** Puts `slot` into an island of its own. */
  reset(slot: number): void {
    this.parent[slot] = slot;
  }

  find(slot: number): number {
    const { parent } = this;
    let s = slot;
    while (parent[s] !== s) {
      parent[s] = parent[parent[s]!]!;
      s = parent[s]!;
    }
    return s;
  }

  join(a: number, b: number): void {
    const p = this.find(a);
    const q = this.find(b);
    if (p < q) this.parent[q] = p;
    else this.parent[p] = q;
  }
}
