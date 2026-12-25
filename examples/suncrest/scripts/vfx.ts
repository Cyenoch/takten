import { defineScreenshotScenario, type PlayedGame } from "@takten/build/play";

interface PlayerSnapshot {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly phase: string;
  readonly life: string;
  readonly yaw: number;
  readonly heading: number;
  readonly hasGun: boolean;
}

const DEPOT_CENTER = { x: 24, z: -96 };
const DEPOT_SOUTH_DOOR = { x: 24, z: -89.4 };
const DEPOT_SOUTH_APPROACH = { x: 24, z: -80 };
const DEPOT_CONT_A = { x: 39, z: -102 };

const HYDRO_CENTER = { x: -104, z: 32 };
const HYDRO_LAKE_VISTA = { x: -96, z: 40 };
const HYDRO_SOUTH_APPROACH = { x: -104, z: 48 };
const HYDRO_SOUTH_DOOR = { x: -104, z: 38.6 };
const BASIN_WEAPON = { x: -104, z: 35.3 };

const AIRFIELD_CENTER = { x: -184, z: -96 };
const AIRFIELD_SOUTH_APPROACH = { x: -184, z: -80 };
const AIRFIELD_BIN = { x: -191.56, z: -85.69 };
const AIRFIELD_BIN_APPROACH = { x: -191.56, z: -84.19 };

const SAWMILL_CENTER = { x: -80, z: 118 };
const SAWMILL_SOUTH_APPROACH = { x: -80, z: 134 };
const SAWMILL_SOUTH_DOOR = { x: -80, z: 124.4 };
const SAWMILL_WEAPON = { x: -80, z: 121.3 };
const SAWMILL_BIN = { x: -87.56, z: 128.31 };
const SAWMILL_BIN_APPROACH = { x: -87.56, z: 129.81 };

async function readLocalPlayer(game: PlayedGame): Promise<PlayerSnapshot | undefined> {
  const { entities } = await game.entities({
    components: [
      "RoyaleMember",
      "RoyaleMotion",
      "RoyaleLife",
      "RoyaleOperator",
      "RoyaleInventory",
      "Transform3D",
    ],
    limit: 32,
  });
  for (const item of entities) {
    const member = item.components.RoyaleMember as { slot?: number } | undefined;
    if (member?.slot !== 0) continue;
    const at = item.components.Transform3D as { x?: number; y?: number; z?: number } | undefined;
    const motion = item.components.RoyaleMotion as { phase?: string; yaw?: number } | undefined;
    const life = item.components.RoyaleLife as { phase?: string } | undefined;
    const view = item.components.RoyaleOperator as { heading?: number } | undefined;
    const inv = item.components.RoyaleInventory as { guns?: readonly number[] } | undefined;
    return {
      x: at?.x ?? 0,
      y: at?.y ?? 0,
      z: at?.z ?? 0,
      phase: motion?.phase ?? "aboard",
      life: life?.phase ?? "alive",
      yaw: motion?.yaw ?? 0,
      heading: view?.heading ?? 0,
      hasGun: Boolean(inv?.guns?.[0] || inv?.guns?.[1]),
    };
  }
  return undefined;
}

async function faceTarget(game: PlayedGame, targetX: number, targetZ: number, maxFrames = 30) {
  for (let i = 0; i < maxFrames; i++) {
    const player = await readLocalPlayer(game);
    if (!player) break;
    const desiredHeading = Math.atan2(-(targetX - player.x), -(targetZ - player.z));
    const delta = Math.atan2(
      Math.sin(desiredHeading - player.heading),
      Math.cos(desiredHeading - player.heading),
    );
    if (Math.abs(delta) <= 0.05) break;
    await game.frames({ keys: { ArrowLeft: delta > 0, ArrowRight: delta < 0 } }, 2);
  }
  await game.frames({ keys: { ArrowLeft: false, ArrowRight: false } }, 2);
}

async function steerToward(
  game: PlayedGame,
  targetX: number,
  targetZ: number,
  arriveDist: number,
  maxBatches: number,
  batchFrames: number,
  options: {
    readonly sprint?: boolean;
    readonly dive?: boolean;
    readonly abortOnStall?: boolean;
  } = {},
): Promise<boolean> {
  if (options.abortOnStall && !options.dive) {
    await faceTarget(game, targetX, targetZ, 24);
  }
  let prevDist = Infinity;
  let stalled = 0;
  let arrived = false;
  for (let i = 0; i < maxBatches; i++) {
    const player = await readLocalPlayer(game);
    if (!player) break;
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const dist = Math.hypot(dx, dz);
    if (dist <= arriveDist) {
      arrived = true;
      break;
    }
    if (options.abortOnStall) {
      if (dist >= prevDist - 0.08) {
        if (++stalled >= 5) break;
      } else {
        stalled = 0;
      }
      prevDist = dist;
    }

    const desiredHeading = Math.atan2(-dx, -dz);
    const delta = Math.atan2(
      Math.sin(desiredHeading - player.heading),
      Math.cos(desiredHeading - player.heading),
    );
    await game.frames(
      {
        keys: {
          KeyW: true,
          ShiftLeft: Boolean(options.sprint),
          KeyX: Boolean(options.dive),
          ArrowLeft: delta > 0.08,
          ArrowRight: delta < -0.08,
        },
      },
      batchFrames,
    );
  }
  await game.frames(
    { keys: { KeyW: false, ShiftLeft: false, KeyX: false, ArrowLeft: false, ArrowRight: false } },
    2,
  );
  return arrived;
}

async function skydiveTo(game: PlayedGame, targetX: number, targetZ: number, maxBatches = 70) {
  for (let i = 0; i < maxBatches; i++) {
    const player = await readLocalPlayer(game);
    if (!player || (player.phase !== "descending" && player.phase !== "braking")) break;
    const dx = targetX - player.x;
    const dz = targetZ - player.z;
    const desiredHeading = Math.atan2(-dx, -dz);
    const delta = Math.atan2(
      Math.sin(desiredHeading - player.heading),
      Math.cos(desiredHeading - player.heading),
    );
    await game.frames(
      {
        keys: {
          KeyX: true,
          KeyW: true,
          ArrowLeft: delta > 0.08,
          ArrowRight: delta < -0.08,
        },
      },
      10,
    );
  }
  await game.frames(
    { keys: { KeyX: false, KeyW: false, ArrowLeft: false, ArrowRight: false } },
    44,
  );
}

/**
 * Enters a station cleanly along the doorway centerline from whichever North/South side the player
 * starts on, avoiding exterior wall/corner clipping, then walks to the interior weapon and loots it.
 */
async function enterStationAndLootWeapon(
  game: PlayedGame,
  station: { readonly x: number; readonly z: number },
  weapon: { readonly x: number; readonly z: number },
) {
  const start = await readLocalPlayer(game);
  if (!start) return false;
  const north = start.z < station.z;
  const approachZ = station.z + (north ? -12.5 : 12.5);
  const doorZ = station.z + (north ? -6.6 : 6.6);
  if (Math.abs(start.x - station.x) > 2.4 && Math.abs(start.z - station.z) < 9.5) {
    const edgeX = station.x + (start.x >= station.x ? 12.5 : -12.5);
    await steerToward(game, edgeX, approachZ, 1.5, 40, 4, { sprint: true });
  }
  await steerToward(game, station.x, approachZ, 0.9, 60, 4, { sprint: true });
  await steerToward(game, station.x, doorZ, 0.7, 36, 4, { sprint: true });
  await steerToward(game, weapon.x, weapon.z, 0.8, 36, 4, { sprint: true });
  await faceTarget(game, weapon.x, weapon.z, 12);
  await game.frames({ keys: { KeyE: true } }, 2);
  await game.frames({ keys: { KeyE: false } }, 10);
  const after = await readLocalPlayer(game);
  return Boolean(after?.hasGun);
}

function collectUiLabels(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  const obj = node as { label?: unknown; children?: unknown };
  if (typeof obj.label === "string" && obj.label.length > 0) out.push(obj.label);
  if (Array.isArray(obj.children)) {
    for (const child of obj.children) collectUiLabels(child, out);
  }
  return out;
}

async function dismissOverlayIfOpen(game: PlayedGame) {
  const raw = JSON.stringify(await game.uiTree());
  if (
    raw.includes("PAUSED") ||
    raw.includes("CONTAINER") ||
    raw.includes("CLOSE") ||
    raw.includes("BACK")
  ) {
    await game.frames({ keys: { Escape: true } }, 2);
    await game.frames({ keys: { Escape: false } }, 4);
  }
}

async function openAndLootBin(
  game: PlayedGame,
  binX: number,
  binZ: number,
  prefixes: readonly string[],
) {
  await faceTarget(game, binX, binZ, 16);
  await game.frames({ keys: { KeyE: true } }, 2);
  await game.frames({ keys: { KeyE: false } }, 16);
  const labels = collectUiLabels(await game.uiTree());
  for (const prefix of prefixes) {
    const match = labels.find((text) => text.startsWith(prefix));
    if (match) await game.uiClick({ label: match }, 4);
  }
  await dismissOverlayIfOpen(game);
}

async function findNearestAliveEnemy(game: PlayedGame, player: PlayerSnapshot) {
  const { entities } = await game.entities({
    components: ["RoyaleMember", "RoyaleLife", "Transform3D"],
    limit: 32,
  });
  let best: { x: number; z: number; dist: number } | undefined;
  for (const item of entities) {
    const member = item.components.RoyaleMember as { slot?: number } | undefined;
    const life = item.components.RoyaleLife as { phase?: string } | undefined;
    const at = item.components.Transform3D as { x?: number; z?: number } | undefined;
    if (!member || member.slot === 0 || life?.phase !== "alive" || !at) continue;
    const x = at.x ?? 0;
    const z = at.z ?? 0;
    const dist = Math.hypot(x - player.x, z - player.z);
    if (!best || dist < best.dist) best = { x, z, dist };
  }
  return best;
}

// Seed 42: complete 26-screen Suncrest visual + multi-frame motion + instancing proof suite.
export default defineScreenshotScenario(async (game) => {
  // 1-4. Lobby tabs & Pre-match Legend Select ("selecting" spotlight stage)
  await game.frames({}, 12);
  await game.shot("lobby-play.png");

  await game.uiClick({ label: "LEGENDS" }, 20);
  await game.shot("lobby-legends.png");

  await game.uiClick({ label: "CONTROLS" }, 8);
  await game.shot("lobby-controls.png");

  await game.uiClick({ label: "PLAY" }, 4);
  await game.uiClick({ label: "DEPLOY" }, 14);
  await game.shot("select-legend.png");

  // 5. Lock In -> Champion Intro banner during carrier countdown
  await game.uiClick({ label: "Lock In" }, 12);
  await game.frames({}, 28);
  await game.shot("champion-intro.png");

  // 6. Diagonal 3/4 Dropship flight over lush valley
  await game.frames({}, 160);
  const carrierStep = game.state.step;
  await game.shot("carrier.png");

  // 7-9. Unobstructed Valley Overview (clear below dropship) + Gentle Glide vs Steep W+Pitch Dive
  await game.frames({ keys: { Space: true } }, 2);
  await game.frames({ keys: { Space: false, KeyW: true, ArrowDown: true } }, 10);
  await game.frames({ keys: { KeyW: true, ArrowDown: false } }, 24);
  await game.shot("valley-overview.png");

  await game.frames({ keys: { KeyW: true } }, 12);
  await game.shot("dive-glide.png");

  await game.frames({ keys: { KeyW: true, KeyX: true, ArrowDown: true } }, 22);
  await game.shot("dive-steep-w.png");
  await game.frames({ keys: { ArrowDown: false } }, 2);

  await skydiveTo(game, DEPOT_SOUTH_APPROACH.x, DEPOT_SOUTH_APPROACH.z, 65);
  const landed = await readLocalPlayer(game);
  if (landed && landed.z < -89) {
    await steerToward(game, 4, -96, 1.8, 60, 5, { sprint: true });
    await steerToward(game, 4, -80, 1.8, 40, 5, { sprint: true });
  }

  // 10-13. Clear Ground OTS + 3-frame unarmed sprint sequence over open Depot south courtyard
  await steerToward(game, DEPOT_SOUTH_APPROACH.x, DEPOT_SOUTH_APPROACH.z, 0.9, 65, 5, {
    sprint: true,
  });
  await faceTarget(game, DEPOT_CENTER.x, DEPOT_CENTER.z);
  const groundStep = game.state.step;
  await game.shot("ground-ots.png");

  await game.frames({ keys: { ShiftLeft: true, KeyW: true, KeyD: true } }, 7);
  await game.shot("sprint-seq-0.png");
  await game.frames({ keys: { ShiftLeft: true, KeyW: true, KeyD: true } }, 7);
  await game.shot("sprint-seq-1.png");
  await game.frames({ keys: { ShiftLeft: true, KeyW: true, KeyD: true } }, 7);
  await game.shot("sprint-seq-2.png");
  await game.frames({ keys: { ShiftLeft: false, KeyW: false, KeyD: false } }, 2);

  // 14-16. 3-frame Climb & Ledge Mantle sequence onto single-story Depot teal container
  await game.goTo(groundStep);
  await steerToward(game, 35.5, -80, 1.0, 40, 4, { sprint: true });
  await steerToward(game, 35.5, DEPOT_CONT_A.z, 0.8, 55, 4, { sprint: true });
  await faceTarget(game, DEPOT_CONT_A.x, DEPOT_CONT_A.z, 16);
  await game.frames({ keys: { KeyW: true } }, 14);
  await game.frames({ keys: { KeyW: true, Space: true } }, 4);
  for (let i = 0; i < 16; i++) {
    const p = await readLocalPlayer(game);
    if (p?.phase === "climbing") break;
    await game.frames({ keys: { KeyW: true, Space: false } }, 1);
  }
  await game.shot("climb-seq-0.png");
  await game.frames({ keys: { KeyW: true, Space: false } }, 5);
  await game.shot("climb-seq-1.png");
  for (let i = 0; i < 45; i++) {
    const p = await readLocalPlayer(game);
    if (p && p.phase === "walking" && p.y > 11.4) break;
    await game.frames({ keys: { KeyW: true } }, 2);
  }
  await game.frames({ keys: { KeyW: false } }, 6);
  await game.shot("climb-seq-2.png");

  // 17-20. Indoor Station + Tactical Map + Heal Wheel + 60-frame Render Metrics
  await game.goTo(groundStep);
  await steerToward(game, DEPOT_SOUTH_DOOR.x, DEPOT_SOUTH_DOOR.z, 0.6, 36, 4);
  await steerToward(game, DEPOT_CENTER.x, DEPOT_CENTER.z, 0.7, 32, 4);
  await faceTarget(game, DEPOT_CENTER.x - 4, DEPOT_CENTER.z - 2);
  await game.frames({}, 6);
  await game.shot("indoor-station.png");

  await game.frames({ keys: { KeyM: true } }, 2);
  await game.frames({ keys: { KeyM: false } }, 8);
  await game.shot("tactical-map.png");
  await game.frames({ keys: { Escape: true } }, 2);
  await game.frames({ keys: { Escape: false } }, 4);

  await game.frames({ keys: { KeyV: true } }, 2);
  await game.frames({ keys: { KeyV: false } }, 8);
  await game.shot("heal-wheel.png");
  await game.frames({ keys: { Escape: true } }, 2);
  await game.frames({ keys: { Escape: false } }, 4);

  const sampleStart = performance.now();
  let lastDiag: unknown;
  for (let i = 0; i < 60; i++) {
    const m = await game.measure(true);
    if (i === 59) lastDiag = m.diagnostic;
  }
  const sampleMs = performance.now() - sampleStart;
  await Bun.write(
    `${process.env.SUNCREST_METRICS_OUT ?? "/Users/jgbingzi/.gemini/antigravity/scratch/teamwork_tmp/m7-showcase-4/metrics.json"}`,
    JSON.stringify(
      { frames: 60, totalMs: sampleMs, avgMs: sampleMs / 60, diagnostic: lastDiag },
      null,
      2,
    ),
  );

  // 21. Settlement Summary: seek Depot combatants until eliminated cleanly
  await game.goTo(groundStep);
  await steerToward(game, DEPOT_SOUTH_DOOR.x, DEPOT_SOUTH_DOOR.z, 0.7, 30, 4, { sprint: true });
  await steerToward(game, DEPOT_CENTER.x, DEPOT_CENTER.z, 0.9, 28, 4, { sprint: true });
  for (let i = 0; i < 120; i++) {
    const p = await readLocalPlayer(game);
    if (!p || p.life === "eliminated") break;
    const foe = await findNearestAliveEnemy(game, p);
    if (foe && foe.dist > 5.0) {
      await steerToward(game, foe.x, foe.z, 3.5, 1, 10, { sprint: true, abortOnStall: true });
    } else {
      if (foe) await faceTarget(game, foe.x, foe.z, 6);
      await game.frames({}, 12);
    }
  }
  await game.frames({}, 45);
  await game.shot("summary.png");

  // 22-23. Hydro Basin clear-water shoreline + 4x-8x Sniper Scope capture (Summit-Bolt + Airfield optic-4x-8x)
  await game.goTo(carrierStep);
  await game.frames({}, 80);
  await game.frames({ keys: { Space: true, KeyX: true } }, 2);
  await game.frames({ keys: { Space: false, KeyX: true, KeyW: true } }, 4);
  await skydiveTo(game, HYDRO_SOUTH_APPROACH.x, HYDRO_SOUTH_APPROACH.z, 65);
  await steerToward(game, HYDRO_SOUTH_APPROACH.x, HYDRO_SOUTH_APPROACH.z, 1.5, 36, 5, {
    sprint: true,
  });
  await faceTarget(game, HYDRO_LAKE_VISTA.x, HYDRO_LAKE_VISTA.z);
  await game.shot("hydro-basin.png");

  await enterStationAndLootWeapon(game, HYDRO_CENTER, BASIN_WEAPON);
  await steerToward(game, HYDRO_SOUTH_DOOR.x, HYDRO_SOUTH_DOOR.z, 0.7, 28, 4, { sprint: true });
  await steerToward(game, HYDRO_SOUTH_APPROACH.x, HYDRO_SOUTH_APPROACH.z, 1.2, 24, 4, {
    sprint: true,
  });
  await steerToward(game, AIRFIELD_SOUTH_APPROACH.x, AIRFIELD_SOUTH_APPROACH.z, 2.0, 210, 6, {
    sprint: true,
  });
  await steerToward(game, AIRFIELD_BIN_APPROACH.x, AIRFIELD_BIN_APPROACH.z, 0.7, 36, 4, {
    sprint: true,
  });
  await openAndLootBin(game, AIRFIELD_BIN.x, AIRFIELD_BIN.z, ["4×–8×", "Backpack", "Stock"]);

  await steerToward(
    game,
    AIRFIELD_SOUTH_APPROACH.x + 2,
    AIRFIELD_SOUTH_APPROACH.z - 2,
    1.0,
    24,
    4,
    {
      sprint: true,
    },
  );
  await game.frames({ keys: { Digit1: true } }, 2);
  await game.frames({ keys: { Digit1: false } }, 20);
  await faceTarget(game, AIRFIELD_CENTER.x, AIRFIELD_CENTER.z, 20);
  await game.frames({ pointer: [{ type: "down", x: 640, y: 360, buttons: 2 }] }, 18);
  await game.shot("ads-scope-4x-8x.png");
  await game.frames({ pointer: [{ type: "up", x: 640, y: 360, buttons: 0 }] }, 4);

  // 24-26. Armed ADS 2x Optic + Live Combat VFX + Populated Inventory & Squad Roster (Sawmill Sentry + Rime + optic-2x + Pack Lv2)
  await game.goTo(carrierStep);
  await game.frames({}, 210);
  await game.frames({ keys: { Space: true, KeyX: true } }, 2);
  await game.frames({ keys: { Space: false, KeyX: true, KeyW: true } }, 4);
  await skydiveTo(game, SAWMILL_SOUTH_APPROACH.x, SAWMILL_SOUTH_APPROACH.z, 65);
  await enterStationAndLootWeapon(game, SAWMILL_CENTER, SAWMILL_WEAPON);
  await steerToward(game, SAWMILL_SOUTH_DOOR.x, SAWMILL_SOUTH_DOOR.z, 0.7, 28, 4, { sprint: true });
  await steerToward(game, SAWMILL_SOUTH_APPROACH.x, SAWMILL_BIN_APPROACH.z, 0.9, 24, 4, {
    sprint: true,
  });
  await steerToward(game, SAWMILL_BIN_APPROACH.x, SAWMILL_BIN_APPROACH.z, 0.7, 32, 4, {
    sprint: true,
  });
  await openAndLootBin(game, SAWMILL_BIN.x, SAWMILL_BIN.z, [
    "2× Bruiser",
    "Backpack",
    "Rime",
    "Shells",
  ]);

  await steerToward(game, SAWMILL_SOUTH_APPROACH.x, SAWMILL_SOUTH_APPROACH.z - 4, 1.0, 24, 4, {
    sprint: true,
  });
  await game.frames({ keys: { Digit1: true } }, 2);
  await game.frames({ keys: { Digit1: false } }, 20);
  const armed = await readLocalPlayer(game);
  const enemy = armed ? await findNearestAliveEnemy(game, armed) : undefined;
  if (enemy && enemy.dist < 50) {
    await faceTarget(game, enemy.x, enemy.z, 20);
  } else {
    await faceTarget(game, SAWMILL_CENTER.x, SAWMILL_CENTER.z, 20);
  }
  await game.frames({ pointer: [{ type: "down", x: 640, y: 360, buttons: 2 }] }, 18);
  await game.shot("ads-optic-2x.png");

  await game.frames({ pointer: [{ type: "down", x: 640, y: 360, buttons: 3 }] }, 2);
  await game.shot("combat-vfx.png");
  await game.frames({ pointer: [{ type: "up", x: 640, y: 360, buttons: 0 }] }, 4);

  await game.frames({ keys: { Tab: true } }, 2);
  await game.frames({ keys: { Tab: false } }, 8);
  await game.shot("inventory-looted.png");

  await game.uiClick({ label: "SQUAD" }, 6);
  await game.shot("inventory-squad.png");
  await game.frames({ keys: { Escape: true } }, 2);
  await game.frames({ keys: { Escape: false } }, 4);
});
