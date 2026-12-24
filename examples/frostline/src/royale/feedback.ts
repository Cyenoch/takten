import { ordnance } from "@project/tables";
import { VisualEffects, type VfxInstance } from "@takten/animation/vfx";
import { Assets } from "@takten/assets";
import { ROLLBACK_WINDOW, type App } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import { effectLimits } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import type { Team } from "../operators";
import type { CanSee } from "../sight";
import { Damage, Detonation, Outcome } from "./events";
import { Life, Member } from "./match";

const correction = { tolerance: ROLLBACK_WINDOW - 1 };
type Hit = ReturnType<typeof Damage.factory>;
type Result = ReturnType<typeof Outcome.factory>;
type Blast = ReturnType<typeof Detonation.factory>;
function actionKey(e: Hit | Result | Blast) {
  return [e.match, e.actor, e.life, e.generation, e.sequence].join("/");
}

export function combatEffects(
  app: App,
  context: SceneContext,
  team: Team,
  movementBatches: number,
) {
  const { world } = app;
  const tables = app.get(Tables);
  const assets = app.get(Assets);
  const effects = app.get(VisualEffects);
  const handles = {
    headshot: assets.asset("vfx", "headshot.vfx.json"),
    shield: assets.asset("vfx", "shield-crack.vfx.json"),
    evo: assets.asset("vfx", "evo-up.vfx.json"),
    knock: assets.asset("vfx", "knock.vfx.json"),
    revive: assets.asset("vfx", "revive.vfx.json"),
    respawn: assets.asset("vfx", "respawn.vfx.json"),
  };
  const blasts = new Map(
    tables.all(ordnance).map((row) => [row.id, assets.byPath("vfx", row.effect + ".vfx.json")]),
  );
  context.onCleanup(assets.retain([...Object.values(handles), ...blasts.values()]));
  const hits: Hit[] = [];
  const results: Result[] = [];
  const explosions: Blast[] = [];
  context.onCleanup(
    app.onceEvent(
      Damage,
      (e) => [actionKey(e), e.victim, e.victimLife, e.pellet, e.cause].join("/"),
      (e) => hits.push(e),
      correction,
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Outcome,
      (e) => [actionKey(e), e.kind, e.target, e.targetLife].join("/"),
      (e) => results.push(e),
      correction,
    ),
  );
  context.onCleanup(app.onceEvent(Detonation, actionKey, (e) => explosions.push(e), correction));
  const actors = world.query(Read(Member));
  const ids = new Map<number, EntityId>();
  const live = new Map<VfxInstance, number>();
  // A changed pellet grouping must not replay feedback for the same confirmed action.
  const shown = new Map<string, number>();
  function clear() {
    hits.length = results.length = explosions.length = 0;
    for (const instance of live.keys()) instance.cancel();
    live.clear();
    shown.clear();
  }
  context.onCleanup(clear);
  context.onCleanup(
    app.onTimelineSeek((delta) => {
      if (delta === 1 && app.executionPhase === "stepping_once") return;
      clear();
    }),
  );
  function currentLife(actor: number, life: number) {
    const id = ids.get(actor);
    if (id && world.getField(id, Life, "life") === life) return id;
    return undefined;
  }
  return (canSee: CanSee) => {
    for (const play of live.keys()) if (play.state === "retired") live.delete(play);
    if (!hits.length && !results.length && !explosions.length) return;
    ids.clear();
    actors.each((id, member) => ids.set(member.actor, id));
    for (const [key, step] of shown) if (world.tick - step >= ROLLBACK_WINDOW) shown.delete(key);
    function first(key: string) {
      if (shown.has(key)) return false;
      shown.set(key, world.tick);
      return true;
    }
    // Keep every movement batch available during a dense firefight.
    let room = effectLimits.low.drawables - movementBatches;
    for (const cost of live.values()) room -= cost;
    function play(handle: number, at: Vec3, seed: number, cost = 1) {
      if (room < cost) return;
      const { x, y, z } = at;
      const instance = effects.start(handle, { x, y, z, seed, clock: "scaled" });
      live.set(instance, cost);
      room -= cost;
    }
    function burst(name: keyof typeof handles, id: EntityId, seed: number) {
      world.read(id, Transform3D, ({ x, y, z }) =>
        play(handles[name], { x, y: y + (name === "headshot" ? 0.69 : 0.12), z }, seed),
      );
    }
    for (const e of results) {
      if (e.kind === "shot") {
        const shooter = currentLife(e.actor, e.life);
        if (shooter && team.visible(shooter) && first("shot/" + actionKey(e))) team.recoil(shooter);
      } else if (e.kind === "knock" || e.kind === "revive" || e.kind === "respawn") {
        const target = currentLife(e.target, e.targetLife);
        if (
          target &&
          team.visible(target) &&
          first([e.kind, actionKey(e), e.target, e.targetLife].join("/"))
        )
          burst(e.kind, target, e.sequence);
      }
    }
    for (const hit of hits) {
      const shooter = currentLife(hit.actor, hit.life);
      if (shooter && team.visible(shooter))
        for (const [index, level] of hit.levels.entries())
          if (first(["evo", actionKey(hit), level].join("/")))
            burst("evo", shooter, hit.sequence + index);
      // A lethal hit can retire both models before this frame publishes the impact.
      const victim = currentLife(hit.victim, hit.victimLife);
      if (!victim || !world.has(victim, Transform3D)) continue;
      if (
        !team.visible(victim) &&
        !world.read(victim, Transform3D, ({ x, y, z }) => canSee(x, z, y))
      )
        continue;
      if (
        hit.shieldBroken &&
        first(["shield", actionKey(hit), hit.victim, hit.victimLife].join("/"))
      )
        burst("shield", victim, hit.sequence);
      if (
        shooter &&
        world.getField(shooter, Member, "slot") === 0 &&
        hit.zone === "head" &&
        hit.health + hit.shield > 0
      ) {
        if (first(["head", actionKey(hit), hit.victim, hit.victimLife].join("/")))
          burst("headshot", victim, hit.sequence);
      }
    }
    for (const e of explosions)
      if (canSee(e.x, e.z, e.y) && first("ordnance/" + actionKey(e)))
        play(blasts.get(e.item)!, e, e.sequence, 2);
    hits.length = results.length = explosions.length = 0;
  };
}
