import { expect, test } from "bun:test";
import { presentationAnimation } from "@takten/animation";
import { Assets } from "@takten/assets";
import { createTestGame } from "@takten/build/testing";
import { Surface3D } from "@takten/graphics3d";
import { loadPrefab, prepareSceneAssets, spawnPrefab } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { parseTableCsvToData, validateDatabase } from "@takten/tables/schema";
import { Transform3D } from "@takten/transform";
import { Effect } from "effect";
import database from "./tables";
import { fittedStats } from "./royale/handling";

const directory = import.meta.dir + "/../tables/";
const csv = (name: string) => Bun.file(directory + name + ".csv").text();

test("CSV diagnostics identify mismatched mounts, duplicate sites and absent models", async () => {
  const { attachments, sites, weapons } = database.tables;
  const parts = await csv("attachments");
  expect(() =>
    parseTableCsvToData(
      attachments,
      parts.replace("light-mag-1,light-mag,", "light-mag-1,bolt,"),
      "tables/attachments.csv",
    ),
  ).toThrow(/attachments.csv:2:.*socket.*light-mag-1/);
  const districts = await csv("sites");
  expect(() =>
    parseTableCsvToData(sites, districts.replace("depot,", "airfield,"), "tables/sites.csv"),
  ).toThrow(/sites.csv:3:.*Duplicate primary key "airfield"/);
  const rows = Object.fromEntries(
    await Promise.all(
      database.tableList.map(async (table) => {
        const source = await csv(table.name);
        const changed =
          table === weapons ? source.replace("flurry.voxel", "missing.voxel") : source;
        return [
          table.name,
          parseTableCsvToData(table, changed, "tables/" + table.name + ".csv"),
        ] as const;
      }),
    ),
  );
  const model3d = new Set(new Bun.Glob("**/*.voxel").scanSync(import.meta.dir + "/../assets"));
  const sound = new Set(new Bun.Glob("**/*.wav").scanSync(import.meta.dir + "/../assets"));
  expect(validateDatabase(database, rows, { assets: { model3d, sound } })).toEqual([
    expect.objectContaining({
      file: "tables/weapons.csv",
      line: 2,
      column: "model",
      message: expect.stringContaining("missing.voxel"),
    }),
  ]);
});

test("the death box spawns at its drop position with the selected tier glow", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/valley.scene",
    seed: 42,
    record: false,
  });
  try {
    const { app } = game;
    const { documents, names } = await import("@project/documents");
    const data = documents["prefabs/death-box.prefab"]!;
    await Effect.runPromise(prepareSceneAssets(app, [data]));
    const prefab = loadPrefab(data, {
      components: app.presentationComponents,
      relations: app.relations,
      resolveAsset: app.get(Assets).byPath,
      names,
    });
    const world = app.presentation;
    const position = { x: 3, y: 2, z: -5 };
    const trim = { color: 0xffcc39, emissive: 0xffad20 };
    const box = spawnPrefab({ world }, prefab, {
      box: { Transform3D: position },
      tier: { Surface3D: trim },
    });
    world.flush();
    expect(world.get(box.root, Transform3D)).toMatchObject(position);
    expect(world.get(box.entities.get("tier")!, Surface3D)).toMatchObject(trim);
  } finally {
    await game.close();
  }
}, 30_000);

test("the Valley app loads all Royale profiles and each compatible tier improves its rounded stats", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/valley.scene",
    seed: 42,
    record: false,
  });
  try {
    const {
      weapons,
      attachments,
      ammo,
      backpacks,
      evo,
      rings,
      sites,
      sights,
      audio,
      motion,
      flight,
      healing,
      ordnance,
      props,
    } = await import("@project/tables");
    const tables = game.app.get(Tables);
    expect(tables.all(ammo).map((row) => row.stack)).toEqual([60, 60, 16, 24]);
    expect(tables.all(backpacks).map((row) => row.slots)).toEqual([8, 10, 12, 14, 16]);
    expect(tables.all(evo).map((row) => [row.threshold, row.hp])).toEqual([
      [0, 50],
      [150, 75],
      [400, 100],
      [750, 125],
    ]);
    expect(tables.all(healing).map((row) => row.duration)).toEqual([150, 270, 240, 420, 540]);
    expect(tables.all(ordnance).map((row) => row.id)).toEqual(["frag", "cryo-arc", "thermite"]);
    expect(tables.all(rings).map((row) => row.radius)).toEqual([205, 132, 78, 40, 16, 0]);
    expect(tables.all(sites)).toHaveLength(10);
    expect(tables.get(flight, "skydive")).toMatchObject({ flare: 24, touchdown: 4 });
    const profile = tables.get(motion, "operator");
    expect(profile).toMatchObject({
      pace: 6.4,
      armed: 7.5,
      holstered: 9,
      raise: 9,
      vaultHeight: 1.3,
    });
    expect(Math.ceil((60 * profile.armed) / profile.armedAcceleration)).toBe(6);
    expect(Math.ceil((60 * profile.holstered) / profile.holsteredAcceleration)).toBe(4);
    const guns = tables.all(weapons);
    expect(guns).toHaveLength(10);
    const { library } = presentationAnimation(game.app);
    const bin = tables.get(props, "supply-bin");
    const open = library.clip(bin.open!);
    const cycles = guns.map((gun) => library.clip(gun.cycle));
    await Effect.runPromise(game.app.get(Assets).whenLoaded([open, ...cycles]));
    expect(library.clipOf(open).model?.source).toBe(bin.model);
    const parts = tables.all(attachments);
    expect(parts).toHaveLength(25);
    expect(
      parts
        .filter((part) => part.socket.startsWith("optic-"))
        .map((part) => [part.level, part.minZoom, part.maxZoom]),
    ).toEqual([
      [1, 1, 1],
      [2, 2, 2],
      [3, 3, 3],
      [3, 4, 8],
    ]);
    expect(tables.all(sights).map((row) => [row.height, row.reach])).toEqual([
      [24, 24],
      [20, 32],
      [18, 38],
      [14, 55],
      [11, 75],
      [9, 90],
      [5, 135],
    ]);
    for (const gun of guns) {
      const cycle = library.clipOf(library.clip(gun.cycle)).model;
      expect(cycle?.source).toBe(gun.model);
      const mounts = cycle?.scene.sockets?.map((socket) => socket.id);
      expect(mounts).toEqual(
        expect.arrayContaining(["grip", "muzzle", "magazine", "optic", ...gun.sockets]),
      );
      expect(tables.get(audio, gun.shotCue).takes).toBeGreaterThanOrEqual(3);
      expect(tables.get(audio, gun.reloadCue).takes).toBeGreaterThanOrEqual(2);
      for (const socket of gun.sockets) {
        const tiers = parts
          .filter((part) => part.socket === socket)
          .sort((a, b) => a.level - b.level);
        if (socket.startsWith("optic-")) {
          expect(tiers).toHaveLength(1);
          continue;
        }
        expect(tiers.map((t) => t.level)).toEqual([1, 2, 3]);
        const stats = tiers.map((part) => fittedStats(gun, part));
        if (gun.id === "summit-bolt" && socket === "sniper-mag")
          expect([gun, ...stats].map((s) => s.magazine)).toEqual([5, 6, 7, 8]);
        if (socket === "stock")
          expect([gun, ...stats].map((s) => s.adsSteps)).toEqual([12, 11, 10, 9]);
        let previous: (typeof stats)[number] = gun;
        for (const current of stats) {
          if (socket.endsWith("-mag")) expect(current.magazine).toBeGreaterThan(previous.magazine);
          if (socket === "stock") {
            expect(current.reload).toBeLessThan(previous.reload);
            expect(current.strafe).toBeGreaterThan(previous.strafe);
          }
          if (socket === "stabilizer") {
            expect(current.verticalKick).toBeLessThan(previous.verticalKick);
            expect(current.lateralKick).toBeLessThan(previous.lateralKick);
          }
          if (socket === "laser") expect(current.hipSpread).toBeLessThan(previous.hipSpread);
          if (socket === "bolt") expect(current.interval).toBeLessThan(previous.interval);
          previous = current;
        }
      }
    }
    expect(() =>
      fittedStats(tables.get(weapons, "rime"), tables.get(attachments, "stock-1")),
    ).toThrow(/rime.*stock-1/);
  } finally {
    await game.close();
  }
}, 30_000);
