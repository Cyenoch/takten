import { COST_DIAGONAL, COST_STRAIGHT } from "./search";
import type { GridLink, GridView } from "./view";

/** The steps and links between cells, for whoever may use these areas and layers. */
export class GridSteps {
  constructor(
    readonly view: GridView,
    readonly costs: Float64Array,
    readonly layers: number,
  ) {}

  costOf(cell: number): number {
    return this.costs[this.view.cells[cell] as number] as number;
  }

  isOpen(l: GridLink): boolean {
    return (l.link.layers & this.layers) !== 0 && this.costOf(l.from) > 0 && this.costOf(l.to) > 0;
  }

  eachBeside(cell: number, visit: (cell: number) => void): void {
    const { cols, rows } = this.view;
    const col = cell % cols;
    const row = ((cell - col) / cols) % rows;
    const base = cell - row * cols - col;
    for (let r = Math.max(row - 1, 0); r <= Math.min(row + 1, rows - 1); r++) {
      for (let c = Math.max(col - 1, 0); c <= Math.min(col + 1, cols - 1); c++) {
        if (r !== row || c !== col) visit(base + r * cols + c);
      }
    }
  }

  /** The cells one step away, with what the step costs in either direction. */
  eachStep(cell: number, visit: (cell: number, cost: number) => void): void {
    const here = this.costOf(cell);
    if (!(here > 0)) return;
    const { cols } = this.view;
    const col = cell % cols;
    this.eachBeside(cell, (n) => {
      const there = this.costOf(n);
      if (!(there > 0)) return;
      const dx = (n % cols) - col;
      const dy = (n - cell - dx) / cols;
      if (dx === 0 || dy === 0) return visit(n, (COST_STRAIGHT / 2) * (here + there));
      if (!(this.costOf(cell + dx) > 0 && this.costOf(cell + dy * cols) > 0)) return;
      visit(n, (COST_DIAGONAL / 2) * (here + there));
    });
  }

  /** Every step and link that leads on from a cell. */
  eachWay(cell: number, visit: (to: number, cost: number, link: number) => void): void {
    this.eachStep(cell, (n, cost) => visit(n, cost, -1));
    for (const i of this.view.linksFrom.get(cell) ?? []) {
      const l = this.view.links[i] as GridLink;
      if (this.isOpen(l)) visit(l.to, l.stepCost, i);
    }
  }
}
