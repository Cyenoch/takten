import { col, defineDatabase, defineTable } from "@takten/tables/schema";

const id = col.id();
const count = col.int({ min: 1 });
const steps = col.int({ min: 1, unit: "steps" });
const positive = col.num({ exclusiveMin: 0 });
const level = col.int({ min: 1, max: 3 });
const model = col.asset("model3d");
const socket = col.enum([
  "light-mag",
  "heavy-mag",
  "sniper-mag",
  "stabilizer",
  "laser",
  "stock",
  "bolt",
  "optic-1x",
  "optic-2x",
  "optic-3x",
  "optic-4x-8x",
]);
const audio = defineTable("audio", {
  columns: {
    id,
    bus: col.enum(["weapons", "gear", "movement", "feedback", "storm", "room"]),
    takes: count,
    loop: col.bool(),
    files: col.list(col.asset("sound"), { unique: true }),
  },
  checkRow(cue, ctx) {
    if (cue.files.length !== cue.takes)
      ctx.error("files", cue.id + " requires " + cue.takes + " takes");
  },
});
const effects = defineTable("effects", {
  columns: { id, audio: col.ref(() => audio, { optional: true }) },
});
const props = defineTable("props", {
  columns: {
    id,
    model,
    open: col.string({
      optional: true,
      onlyFor: { column: "id", values: ["supply-bin"], required: true },
    }),
  },
});
const ammo = defineTable("ammo", { columns: { id, stack: count, model } });
const weapons = defineTable("weapons", {
  columns: {
    id,
    name: col.string(),
    role: col.enum(["smg", "assault", "marksman", "shotgun", "sniper"]),
    ammo: col.ref(() => ammo),
    automatic: col.bool(),
    damage: count,
    pellets: count,
    head: positive,
    limb: col.ratio(),
    magazine: count,
    interval: steps,
    reload: steps,
    range: positive,
    hipSpread: positive,
    adsSpread: positive,
    verticalKick: positive,
    lateralKick: positive,
    recovery: steps,
    adsRecoil: col.ratio(),
    adsSteps: steps,
    strafe: col.ratio(),
    sockets: col.list(socket, { unique: true }),
    model,
    shotCue: col.ref(() => audio),
    reloadCue: col.ref(() => audio),
    muzzle: col.ref(() => effects),
    cycle: col.string(),
  },
  checkRow(gun, ctx) {
    if (
      (gun.role === "shotgun") !== (gun.ammo === "shells") ||
      (gun.role === "sniper") !== (gun.ammo === "sniper")
    ) {
      ctx.error("ammo", gun.id + " cannot use " + gun.ammo);
    }
    const expected = ["optic-1x"];
    if (gun.role === "shotgun") expected.push("bolt");
    else {
      expected.push(gun.ammo + "-mag", "stock", "optic-2x");
      if (gun.role === "smg") expected.push("laser");
      else expected.push("stabilizer", "optic-3x");
      if (gun.role === "marksman" || gun.role === "sniper") expected.push("optic-4x-8x");
    }
    if (
      gun.sockets.length !== expected.length ||
      gun.sockets.some((part) => !expected.includes(part))
    ) {
      ctx.error("sockets", gun.id + " requires " + expected.join(", "));
    }
  },
});

// Integer percentages preserve exact integer and half-step boundaries when rounding.
const percent = col.int({ min: 1, unit: "%" });
const attachments = defineTable("attachments", {
  columns: {
    id,
    socket,
    level,
    magazine: percent,
    recoil: percent,
    hipSpread: percent,
    reload: percent,
    adsSteps: percent,
    strafe: percent,
    interval: percent,
    minZoom: count,
    maxZoom: count,
    model,
  },
  checkRow(part, ctx) {
    const expected = part.socket.startsWith("optic-")
      ? part.socket
      : part.socket + "-" + part.level;
    if (part.id !== expected) ctx.error("socket", part.id + " does not fit " + part.socket);
    if (part.socket.startsWith("optic-")) {
      if (part.minZoom > part.maxZoom) ctx.error("minZoom", "Zoom exceeds maxZoom");
      const tier = part.socket === "optic-1x" ? 1 : part.socket === "optic-2x" ? 2 : 3;
      if (part.level !== tier) ctx.error("level", part.id + " requires level " + tier);
    }
  },
});
const backpacks = defineTable("backpacks", {
  columns: {
    id,
    level: col.int({ min: 0, max: 4 }),
    slots: col.int({ min: 8, max: 16 }),
    model: col.asset("model3d", { optional: true }),
  },
  checkRow(pack, ctx) {
    if (pack.level && !pack.model) ctx.error("model", pack.id + " requires a wearable model");
  },
});
const evo = defineTable("evo", {
  columns: {
    id,
    level: col.int({ min: 1, max: 4 }),
    threshold: col.int({ min: 0 }),
    hp: count,
    model,
  },
});
const helmets = defineTable("helmets", {
  columns: { id, level, bonusReduction: col.ratio(), model },
});
const knockdown = defineTable("knockdown", { columns: { id, level, hp: count, model } });
const restore = col.enum(["none", "add25", "fill"]);
const healing = defineTable("healing", {
  columns: { id, stack: count, duration: steps, health: restore, shield: restore, model },
});
const ordnance = defineTable("ordnance", {
  columns: {
    id,
    stack: count,
    contact: col.enum(["bounce", "stick", "ignite"]),
    fuse: col.int({ min: 0 }),
    damage: count,
    radius: positive,
    duration: col.int({ min: 0 }),
    pulse: col.int({ min: 0 }),
    slow: col.ratio(),
    model,
    effect: col.ref(() => effects),
  },
});
const weight = col.int({ min: 0, max: 100 });
const loot = defineTable("loot", {
  columns: { id, common: weight, white: weight, blue: weight, purple: weight, gold: weight },
  checkRow(row, ctx) {
    if (row.common + row.white + row.blue + row.purple + row.gold !== 100)
      ctx.report("Weights must sum to 100");
  },
});
const pool = defineTable("pool", {
  columns: {
    id,
    weapons: col.list(col.ref(() => weapons)),
    ammo: col.list(col.ref(() => ammo)),
    attachments: col.list(col.ref(() => attachments)),
    backpacks: col.list(col.ref(() => backpacks)),
    evo: col.list(col.ref(() => evo)),
    helmets: col.list(col.ref(() => helmets)),
    knockdown: col.list(col.ref(() => knockdown)),
    healing: col.list(col.ref(() => healing)),
    ordnance: col.list(col.ref(() => ordnance)),
  },
  checkRow({ id, ...items }, ctx) {
    if (Object.values(items).every((list) => !list.length)) ctx.report(id + " has no items");
  },
});
const coordinate = col.num({ min: -256, max: 256 });
const sites = defineTable("sites", {
  columns: {
    id,
    en: col.string(),
    cn: col.string(),
    x: coordinate,
    z: coordinate,
    valleyX: coordinate,
    valleyZ: coordinate,
    tier: col.ref(() => loot),
  },
});
const carrier = defineTable("carrier", {
  columns: {
    id,
    startX: coordinate,
    startZ: coordinate,
    endX: coordinate,
    endZ: coordinate,
    altitude: positive,
    countdown: steps,
    transit: steps,
  },
});
const routes = defineTable("routes", {
  columns: {
    id,
    sites: col.list(
      col.ref(() => sites),
      { unique: true },
    ),
  },
});
const rings = defineTable("rings", {
  columns: {
    id: col.int({ min: 1, max: 6 }),
    wait: steps,
    close: steps,
    radius: col.num({ min: 0 }),
    damage: count,
    pulse: steps,
  },
});
const motion = defineTable("motion", {
  columns: {
    id,
    pace: positive,
    armed: positive,
    holstered: positive,
    armedAcceleration: positive,
    holsteredAcceleration: positive,
    raise: steps,
    crouch: col.ratio(),
    healing: col.ratio(),
    crawl: positive,
    radius: positive,
    standingHalfHeight: positive,
    crouchedHalfHeight: positive,
    slideThreshold: positive,
    boost: positive,
    cap: positive,
    lockout: steps,
    slideExit: positive,
    turn: positive,
    jump: positive,
    gravity: col.num({ max: 0 }),
    buffer: steps,
    grace: steps,
    vaultHeight: positive,
    vaultDepth: positive,
  },
});
const surfaces = defineTable("surfaces", {
  columns: { id, friction: positive, slide: col.ref(() => audio), trail: col.ref(() => effects) },
});
const flight = defineTable("flight", {
  columns: {
    id,
    descent: positive,
    diveGain: positive,
    forward: positive,
    forwardGain: positive,
    verticalAcceleration: positive,
    acceleration: positive,
    drag: positive,
    turn: positive,
    flare: positive,
    brake: positive,
    verticalBrake: positive,
    touchdown: positive,
    recovery: steps,
  },
});
const sights = defineTable("sights", {
  columns: { id, height: positive, cone: positive, reach: positive },
});

export default defineDatabase({
  tables: {
    ammo,
    weapons,
    attachments,
    backpacks,
    evo,
    helmets,
    knockdown,
    healing,
    ordnance,
    props,
    audio,
    effects,
    loot,
    pool,
    sites,
    carrier,
    routes,
    rings,
    motion,
    surfaces,
    flight,
    sights,
  },
  check(db, ctx) {
    for (const part of db.attachments.rows) {
      if (!db.weapons.rows.some((gun) => gun.sockets.includes(part.socket))) {
        ctx.error(attachments, part.id, "socket", "No compatible gun");
      }
    }
    for (const row of db.loot.rows) {
      for (const rarity of ["common", "white", "blue", "purple", "gold"] as const) {
        if (row[rarity] && !db.pool.has(rarity))
          ctx.error(loot, row.id, rarity, "Missing item pool");
      }
    }
  },
});
