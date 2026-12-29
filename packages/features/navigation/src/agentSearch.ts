import {
  NULL_ENTITY,
  defineBinaryResource,
  eid,
  f64,
  bool,
  u32,
  u16,
  type Cursor,
  type EntityId,
} from "@takten/ecs";

import { PathBuffer, type NavigationDevice, type PathSearch } from "./contract";

/** The path search that has not finished: for whom it is, how many nodes it has looked at, and what it looks for. */
export const NavAgentSearch = defineBinaryResource("NavAgentSearch", {
  agent: eid(),
  nodes: u32(0),
  fromX: f64(0),
  fromY: f64(0),
  floor: u16(0),
  toX: f64(0),
  toY: f64(0),
  goalFloor: u16(0),
  radius: f64(0),
  layers: u32(0),
  partial: bool(false),
});

type SearchCursor = Cursor<(typeof NavAgentSearch)["schema"]>;
const idle = { floor: 0, goalX: 0, goalY: 0, goalFloor: 0, radius: 0, layers: 0, partial: false };

/**
 * Path searches of agents, one after another. One that needs more nodes than a step has left goes on in the next one. What
 * it has found so far is outside the Arena: after a rollback, the search is repeated up to the same node.
 */
export class AgentSearch {
  readonly path = new PathBuffer();
  /** Nodes of this step. */
  nodes = 0;
  /** Nodes of this step that an earlier one has looked at and paid for, because the rollback has lost what it found. */
  repeated = 0;
  private run: PathSearch | undefined;
  /** What `run` looks for. */
  private runs: readonly number[] = [];
  /** Nodes of the current search that earlier steps have paid for. */
  private paid = 0;

  constructor(
    private readonly device: NavigationDevice,
    /** What is asked for; only valid while there is an `agent`. */
    readonly current: SearchCursor,
    private readonly budget: number,
  ) {}

  beginStep(mapChanged: boolean): void {
    this.nodes = 0;
    this.repeated = 0;
    // On another map it is repeated, up to where it was and then on, or a map that keeps changing would hold it up forever.
    this.paid = mapChanged ? 0 : this.current.nodes;
  }

  get hasNodes(): boolean {
    return this.nodes < this.budget;
  }

  get agent(): EntityId {
    return this.current.agent;
  }

  begin(agent: EntityId, fromX: number, fromY: number, order: typeof idle): void {
    const { floor, goalX: toX, goalY: toY, goalFloor, layers, radius, partial } = order;
    Object.assign(this.current, {
      agent,
      nodes: 0,
      fromX,
      fromY,
      floor,
      toX,
      toY,
      goalFloor,
      radius,
      layers,
      partial,
    });
    this.run = undefined;
    this.paid = 0;
  }

  /** Goes on with the search. Undefined when the nodes of this step do not suffice, else whether there is a `path`. */
  advance(): boolean | undefined {
    const { current, budget } = this;
    const { agent, nodes, fromX, fromY, floor, toX, toY, goalFloor, radius, layers, partial } =
      current;
    const sought = [
      agent,
      fromX,
      fromY,
      floor,
      toX,
      toY,
      goalFloor,
      radius,
      layers,
      partial ? 1 : 0,
    ];
    let { run } = this;
    if (run?.nodes !== nodes || run.lost || sought.some((v, i) => v !== this.runs[i])) {
      const options = { layers, radius, partial, maxCost: Infinity, floor, goalFloor };
      run = this.device.beginSearch(fromX, fromY, toX, toY, options, this.path);
      this.runs = sought;
      this.repeated += this.paid;
    }
    const found = run.advance(nodes + budget - this.nodes);
    this.nodes += run.nodes - this.paid;
    this.run = run;
    if (found === undefined) current.nodes = run.nodes;
    else this.drop();
    return found;
  }

  /** Nobody needs it any more. */
  drop(): void {
    this.begin(NULL_ENTITY, 0, 0, idle);
  }
}
