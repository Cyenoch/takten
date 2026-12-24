import { currentSceneContext } from "@takten/scene/runtime";
import type { EntityId, World } from "@takten/ecs";
import { Damage, DamageRecap } from "./events";
import { Life, Match, Member, Squad } from "./match";

export type Participant = { entity: EntityId; actor: number; squad: EntityId };
export type Loss = ReturnType<typeof Damage.factory>;

/** The room supplies the authenticated binding, never a seat selected by a read request. */
export type Recipient = { match: number; seat: number; actor: number };

export function createRecap(world: World, match: EntityId, roster: readonly Participant[]) {
  const id = world.getField(match, Match, "id");
  const rows = world.query(DamageRecap);
  const [row] = rows.cursors;
  // The index contains only Arena handles. Rebuild it on a new binding or after rollback.
  const index = new Map<string, EntityId>();
  let version = -1;
  function key(
    actor: number,
    life: number,
    other: number,
    direction: string,
    cause: string,
    zone: string,
  ) {
    return [actor, life, other, direction, cause, zone].join(":");
  }

  function add(
    actor: number,
    life: number,
    other: number,
    direction: "incoming" | "outgoing",
    loss: Loss,
  ) {
    const { cause, zone, step } = loss;
    const damage = loss.health + loss.shield + loss.knockdown;
    if (version !== world.restoreCount) {
      index.clear();
      rows.each((entity, entry) => {
        index.set(
          key(entry.actor, entry.life, entry.other, entry.direction, entry.cause, entry.zone),
          entity,
        );
      });
      version = world.restoreCount;
    }
    const identity = key(actor, life, other, direction, cause, zone);
    const existing = index.get(identity);
    if (existing) {
      world.mutate(existing, DamageRecap, (entry) => {
        entry.hits++;
        entry.damage += damage;
        entry.lastStep = step;
      });
      return;
    }
    const entity = currentSceneContext(world)?.spawn() ?? world.spawn();
    world.add(entity, DamageRecap, {
      actor,
      life,
      other,
      direction,
      cause,
      zone,
      damage,
      hits: 1,
      lastStep: step,
    });
    index.set(identity, entity);
  }

  function record(loss: Loss, source?: Participant) {
    world.events.emit(Damage, (event) => Object.assign(event, loss));
    add(loss.victim, loss.victimLife, loss.actor, "incoming", loss);
    if (
      !source ||
      loss.actor === loss.victim ||
      world.getField(source.squad, Squad, "status") !== "competing"
    )
      return;
    world.mutate(source.entity, Member, (attacker) => {
      attacker.damage += loss.health + loss.shield + loss.knockdown;
    });
    // A released grenade can still injure someone after its owner's life log has closed.
    if (
      world.getField(source.entity, Life, "life") === loss.life &&
      world.getField(source.entity, Life, "phase") !== "eliminated"
    ) {
      add(loss.actor, loss.life, loss.victim, "outgoing", loss);
    }
  }

  function credit(victim: Participant, killer: number, kind: "knocks" | "kills") {
    const source = roster.find((p) => p.actor === killer);
    if (
      !source ||
      source.squad === victim.squad ||
      world.getField(source.squad, Squad, "status") !== "competing"
    )
      return;
    world.mutate(source.entity, Member, (stats) => stats[kind]++);
    if (kind !== "kills") return;
    const partner = roster.find((p) => p.squad === source.squad && p.actor !== killer);
    if (!partner) return;
    const life = world.getField(victim.entity, Life, "life");
    for (let i = rows.count() - 1; i >= 0; i--) {
      rows.seek(i);
      if (
        row.direction === "incoming" &&
        row.actor === victim.actor &&
        row.life === life &&
        row.other === partner.actor &&
        world.tick - row.lastStep <= 600
      ) {
        world.mutate(partner.entity, Member, (stats) => stats.assists++);
        return;
      }
    }
  }

  function authorize(owner: Recipient) {
    if (owner.match !== id || owner.seat === 0 || world.getField(match, Match, "id") !== id) return;
    return roster.find(
      (p) => p.actor === owner.actor && world.getField(p.entity, Member, "seat") === owner.seat,
    );
  }

  /** Squad and Member are the frozen result in the Arena. Retries read the same binding. */
  function summary(owner: Recipient) {
    const participant = authorize(owner);
    if (!participant) return;
    const { status, placement, settledAt } = world.get(participant.squad, Squad);
    if (status === "competing") return;
    const members = roster
      .filter((p) => p.squad === participant.squad)
      .map(({ entity }) => {
        const { actor, kills, knocks, assists, damage, survivalSteps } = world.get(entity, Member);
        return { actor, kills, knocks, assists, damage, survivalSteps };
      });
    return { match: id, status, placement, settledAt, members };
  }

  function recap(owner: Recipient, life: number, disclose: (other: number) => boolean, offset = 0) {
    const participant = authorize(owner);
    if (
      !participant ||
      !Number.isInteger(life) ||
      life < 1 ||
      life > world.getField(participant.entity, Life, "life")
    )
      return;
    const entries = [];
    let incoming = 0;
    let outgoing = 0;
    let total = 0;
    for (let i = 0, count = rows.count(); i < count; i++) {
      rows.seek(i);
      if (row.actor !== owner.actor || row.life !== life) continue;
      if (row.direction === "incoming") incoming += row.damage;
      else outgoing += row.damage;
      if (total++ < offset || entries.length === 32) continue;
      entries.push({
        other: row.other === 0 || disclose(row.other) ? row.other : null,
        direction: row.direction,
        cause: row.cause,
        zone: row.zone,
        damage: row.damage,
        hits: row.hits,
        head: row.zone === "head" ? row.hits : 0,
        body: row.zone === "head" || row.zone === "none" ? 0 : row.hits,
      });
    }
    return { life, total, incoming, outgoing, entries };
  }
  return { record, credit, recap, summary };
}
