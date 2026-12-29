import type { Gate, Page, Step } from "./definition";

type NamedStep = Step<string, unknown, unknown>;
function problem(path: string, description: string): never {
  throw new Error(`[story] ${path}: ${description}`);
}

function key(path: string, value: string) {
  if (!value.trim() || value.includes("/")) problem(path, "expected a non-empty name without /");
}

function reachable(start: Iterable<string>, edges: ReadonlyMap<string, readonly string[]>) {
  const seen = new Set(start);
  for (const node of seen) for (const target of edges.get(node) ?? []) seen.add(target);
  return seen;
}

function pagesOf(step: NamedStep) {
  const edges = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  const exits = new Set<string>();
  const outcomes = new Set<string>();
  if (!Object.hasOwn(step.pages, "start")) problem(step.id, "missing start page");
  for (const [name, page] of Object.entries(step.pages)) {
    const path = step.id + "/" + name;
    key(path, name);
    if (!page.lines.length || page.lines.some(([who, text]) => !who.trim() || !text.trim())) {
      problem(path, "each page needs a speaker and text");
    }
    const targets: string[] = [];
    for (const [i, choice] of page.choices.entries()) {
      const line = path + "/choices/" + i;
      if (!choice.label.trim()) problem(line, "missing choice label");
      const transitions =
        Number(choice.next !== undefined) +
        Number(choice.end !== undefined) +
        Number(choice.leave === true);
      if (transitions !== 1 || (choice.action !== undefined && choice.end === undefined))
        problem(line, "expected one transition (next, end or leave) and actions only on end");
      if (choice.next !== undefined) {
        if (!Object.hasOwn(step.pages, choice.next)) problem(line, "unknown page " + choice.next);
        targets.push(choice.next);
        const sources = incoming.get(choice.next) ?? [];
        sources.push(name);
        incoming.set(choice.next, sources);
      } else {
        exits.add(name);
        if (choice.end !== undefined) {
          key(line, choice.end);
          outcomes.add(choice.end);
        }
      }
    }
    edges.set(name, targets);
  }
  const seen = reachable(["start"], edges);
  const finishes = reachable(exits, incoming);
  for (const name of edges.keys())
    if (!seen.has(name)) problem(step.id + "/" + name, "unreachable page");
  for (const name of edges.keys())
    if (!finishes.has(name)) problem(step.id + "/" + name, "page has no exit");
  return outcomes;
}

function validateLinks(steps: readonly NamedStep[], endings: Map<string, Set<string>>) {
  const dependents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const roots: string[] = [];
  for (const step of steps) {
    const dependencies = new Set<string>();
    function check(gate: Gate<unknown>, path: string) {
      const required = new Map<string, string>();
      for (const { id, outcome } of gate.after ?? []) {
        dependencies.add(id);
        const available = endings.get(id);
        if (!available) problem(path, "missing step " + id);
        if (!available.size) problem(path, "step cannot complete: " + id);
        if (outcome !== undefined) {
          if (!available.has(outcome)) problem(path, `unknown outcome ${id}/${outcome}`);
          if (required.has(id) && required.get(id) !== outcome)
            problem(path, "conflicting outcomes for " + id);
          required.set(id, outcome);
        }
      }
    }
    check(step, step.id);
    for (const [page, content] of Object.entries(step.pages)) {
      for (const [i, choice] of content.choices.entries()) {
        check(
          { after: [...(step.after ?? []), ...(choice.after ?? [])] },
          step.id + "/" + page + "/choices/" + i,
        );
      }
    }
    remaining.set(step.id, dependencies.size);
    if (!dependencies.size) roots.push(step.id);
    for (const id of dependencies) {
      const list = dependents.get(id) ?? [];
      list.push(step.id);
      dependents.set(id, list);
    }
  }
  for (const id of roots) {
    remaining.delete(id);
    for (const next of dependents.get(id) ?? []) {
      const count = remaining.get(next)! - 1;
      remaining.set(next, count);
      if (!count) roots.push(next);
    }
  }
  if (remaining.size)
    problem([...remaining.keys()].join(", "), "cyclic prerequisites (dependency cycle)");
}

export interface OpenPage<A extends string, R, E> {
  readonly key: string;
  readonly anchor: A;
  readonly step: Step<A, R, E>;
  readonly page: Page<R, E>;
}

export function indexStory<A extends string, R, E>(
  anchors: Readonly<Record<string, unknown>>,
  steps: readonly Step<A, R, E>[],
) {
  if (!steps.length) problem("steps", "empty story");
  const endings = new Map<string, Set<string>>();
  const pages = new Map<string, OpenPage<A, R, E>>();
  const byAnchor = new Map<A, Step<A, R, E>[]>();
  const byId = new Map<string, Step<A, R, E>>();
  const results: string[] = [];
  for (const step of steps) {
    key("step", step.id);
    if (byId.has(step.id)) problem(step.id, "duplicate step");
    if (!step.title.trim()) problem(step.id, "missing title");
    if (!step.at.length) problem(step.id, "missing location");
    const outcomes = pagesOf(step);
    byId.set(step.id, step);
    endings.set(step.id, outcomes);
    for (const outcome of outcomes) results.push(step.id + "/" + outcome);
    for (const anchor of step.at) {
      key(step.id, anchor);
      if (!Object.hasOwn(anchors, anchor)) problem(step.id, "unknown anchor " + anchor);
      const list = byAnchor.get(anchor) ?? [];
      if (list.includes(step)) problem(step.id, "duplicate anchor " + anchor);
      list.push(step);
      byAnchor.set(anchor, list);
      for (const [name, page] of Object.entries(step.pages)) {
        const key = step.id + "/" + name + "/" + anchor;
        pages.set(key, { key, anchor, step, page });
      }
    }
  }
  validateLinks(steps, endings);
  const indices = new Map([...byId.keys()].sort().map((id, i) => [id, i]));
  return { pages, byAnchor, byId, indices, results: results.sort() };
}
