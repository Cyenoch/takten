import type { EntityId, World } from "@takten/ecs";
import { markSceneOwned } from "@takten/scene/runtime";
import { entrants, Match, Member, Squad, type modes } from "./match";

export type Entry = (typeof modes)[number];
export interface Party {
  readonly members: readonly string[];
  readonly mode: Entry;
}
export function pool(mode: Entry) {
  return mode === "solo" ? "solo" : "duos";
}

/** Reserve a vacancy for the odd willing single before issuing any tickets. */
export function planRoster<T extends Party>(mode: Entry, requests: readonly T[]) {
  const accepted: T[] = [];
  const deferred: T[] = [];
  const seen = new Set<string>();
  let willing = 0;
  let count = 0;
  for (const request of requests) {
    const { members, mode: entry } = request;
    if (
      pool(mode) !== pool(entry) ||
      (members.length !== 1 && !(members.length === 2 && entry === "duos"))
    )
      throw new Error("Invalid Frostline party");
    for (const member of members) {
      if (seen.has(member)) throw new Error("Duplicate Frostline participant");
      seen.add(member);
    }
    const singles = willing + Number(entry === "duos" && members.length === 1);
    if (count + members.length + (singles % 2) > entrants) {
      deferred.push(request);
      continue;
    }
    accepted.push(request);
    count += members.length;
    willing = singles;
  }
  return { accepted, deferred, count };
}

interface Place {
  squad: number;
  entry: Entry;
  seat: number;
}
export function roster(
  mode: Entry,
  parties: readonly Party[],
  seats: readonly { playerId: string; seat: number }[],
) {
  const { count, deferred } = planRoster(mode, parties);
  if (!count || deferred.length || seats.length !== count)
    throw new Error("Incomplete Frostline roster");
  const places: Place[] = [];
  const assigned = new Map(seats.map((p) => [p.playerId, p.seat]));
  let squads = 0;
  let single = 0;
  function nextPair() {
    const id = single || ++squads;
    single = single ? 0 : id;
    return id;
  }
  for (const { members, mode: entry } of parties) {
    const squad = entry === "duos" && members.length === 1 ? nextPair() : ++squads;
    for (const member of members) {
      const seat = assigned.get(member);
      if (!seat || seat > entrants || places[seat - 1])
        throw new Error("Missing or duplicate seat for " + member);
      places[seat - 1] = { squad, entry, seat };
    }
  }
  const entry = pool(mode);
  for (let slot = 0; slot < entrants; slot++) {
    places[slot] ??= { squad: entry === "solo" ? ++squads : nextPair(), entry, seat: 0 };
  }
  return places;
}

export function freezeRoster(world: World, match: EntityId, places: readonly Place[]) {
  const { roster: actors, phase } = world.get(match, Match);
  if (phase !== "loading") throw new Error("Frostline roster already locked");
  const squads: EntityId[] = [];
  for (const [slot, actor] of actors.entries()) {
    const { squad: id, entry, seat } = places[slot]!;
    let squad = squads[id];
    if (squad === undefined) {
      squad = world.spawn();
      markSceneOwned(world, squad);
      world.add(squad, Squad, { match, id });
      squads[id] = squad;
    }
    world.set(actor, Member, {
      squad,
      entry,
      seat,
      controller: seat ? "human" : "bot",
      generation: 1,
    });
  }
  world.set(match, Match, {
    mode: pool(places[0]!.entry),
    phase: "active",
    phaseStart: world.tick,
  });
}
