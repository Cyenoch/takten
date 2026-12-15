import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";

import {
  defineSave,
  mergeWith,
  openCloud,
  pinned,
  takeOver,
  type SaveStore,
  type TakeOverResult,
} from "./index";
import { storeInternal } from "./internal";
import { Progress, doc, edit, value } from "./scenarios";
import { device, memoryStorage, openTestSaves, runSave, server } from "./testing";

const Run = defineSave("run", 1, Schema.Struct({ level: Schema.Int }));

let clock = 0;
/** A device with the profiles of a guest and of a player with an account. */
function phone(memory = memoryStorage()) {
  const open = (profile: string) =>
    openTestSaves(memory, profile, { now: () => ++clock, onError: () => {} });
  return { memory, guest: open("guest"), player: open("ann") };
}

const unlock = (store: SaveStore, ...items: string[]) =>
  edit(store, (d) => {
    d.unlocked.push(...items);
    d.wins += items.length;
  });

function expectChoice<T>(result: TakeOverResult<T>) {
  if (result.status !== "choose") throw new Error(`expected a choice, got ${result.status}`);
  return result;
}

test("what a guest has earned is added to the account, and both saves from before are in the history", async () => {
  const { guest, player } = phone();
  await unlock(guest, "pot", "lid", "fork");
  await unlock(player, "pot", "a", "b", "c", "d");
  expect(await runSave(takeOver(Progress, { from: guest, to: player }))).toEqual({
    status: "done",
  });
  const merged = await value(player);
  expect(merged?.wins).toBe(8);
  expect([...(merged?.unlocked ?? [])].sort()).toEqual(
    ["a", "b", "c", "d", "fork", "lid", "pan", "pot"].sort(),
  );

  expect(await value(guest)).toBeUndefined();
  const before = async (store: SaveStore) => {
    const [last] = await runSave(store.history(Progress, "main"));
    const { body } = JSON.parse(await runSave(store.export(Progress, "main", last?.rev)));
    return body.data.wins as number;
  };
  expect([await before(guest), await before(player)]).toEqual([3, 5]);
});

test("signing in gives the same with a connection, without one, and on the other device", async () => {
  const Player = defineSave(
    "player",
    1,
    mergeWith(
      Schema.Struct({
        name: mergeWith(
          pinned(Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("Egg")))),
          "latest",
        ),
        wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"),
      }),
      "fields",
    ),
  );
  for (const first of ["sync", "take over"]) {
    const cloud = server();
    const tablet = device(cloud);
    await runSave(tablet.store.save(Player, "main", { name: "Bob", wins: 5 }));
    await runSave(tablet.cloud.sync(Player));

    const { guest, player } = phone();
    // Later than the other one, but the guest never chose a name.
    clock = 1e6;
    await runSave(guest.save(Player, "main", { wins: 3 }));
    const sync = openCloud(player, cloud.transport);
    if (first === "sync") expect((await runSave(sync.sync(Player))).status).toBe("synced");
    expect((await runSave(takeOver(Player, { from: guest, to: player }))).status).toBe("done");
    expect((await runSave(sync.sync(Player))).status).toBe("synced");
    await runSave(tablet.cloud.sync(Player));
    for (const store of [player, tablet.store]) {
      expect(await runSave(store.load(Player, "main"))).toMatchObject({
        value: { wins: 8, name: "Bob" },
      });
    }
  }
});

test("killed at any write, and even if the guest plays on before it is tried again, every win counts once", async () => {
  for (const playsOn of [false, true]) {
    let finished = false;
    for (let budget = 0; !finished; budget++) {
      const { memory, guest, player } = phone();
      await edit(guest, (d) => void (d.wins = 3));
      await edit(player, (d) => void (d.wins = 5));
      memory.budget = budget;
      finished = await runSave(takeOver(Progress, { from: guest, to: player })).then(
        () => true,
        (error: unknown) => {
          if (!String(error).includes("killed")) throw error;
          return false;
        },
      );
      memory.budget = Infinity;
      const again = phone(memory);
      if (playsOn) await edit(again.guest, (d) => void d.wins++);
      expect(
        (await runSave(takeOver(Progress, { from: again.guest, to: again.player }))).status,
      ).toBe("done");
      expect([budget, (await value(again.player))?.wins]).toEqual([budget, playsOn ? 9 : 8]);
      expect(await value(again.guest)).toBeUndefined();
      expect(await runSave(storeInternal(again.player).slots({ name: "@taken" }))).toEqual([]);
    }
  }
});

test("if the note about a half-finished one is damaged the player is asked instead of counting twice", async () => {
  let halfway = 0;
  for (let budget = 0; budget < 40; budget++) {
    const { memory, guest, player } = phone();
    await edit(guest, (d) => void (d.wins = 3));
    await edit(player, (d) => void (d.wins = 5));
    memory.budget = budget;
    await runSave(takeOver(Progress, { from: guest, to: player })).catch(() => undefined);
    memory.budget = Infinity;
    const again = phone(memory);
    const wins = [(await value(again.guest))?.wins, (await value(again.player))?.wins];
    if (wins[0] !== 3 || wins[1] !== 8) continue;
    halfway++;
    for (const [key, text] of memory.texts) {
      if (key.includes("/%40taken/")) memory.texts.set(key, text.slice(5));
    }
    expectChoice(await runSave(takeOver(Progress, { from: again.guest, to: again.player })));
    expect((await value(again.player))?.wins).toBe(8);
  }
  expect(halfway).toBeGreaterThan(0);
});

test("if the account was repaired after a half-finished one, the player is asked: what it brought may be gone", async () => {
  let halfway = 0;
  for (let budget = 0; budget < 40; budget++) {
    const { memory, guest, player } = phone();
    await unlock(guest, "g");
    await unlock(player, "a");
    memory.budget = budget;
    await runSave(takeOver(Progress, { from: guest, to: player })).catch(() => undefined);
    memory.budget = Infinity;
    const again = phone(memory);
    if (!(await value(again.guest)) || (await value(again.player))?.wins !== 2) continue;
    halfway++;
    for (const [key, text] of memory.texts) {
      if (key.includes("/p/ann/s/progress/") && text.includes('"g"')) memory.texts.set(key, "{");
    }
    await runSave(again.player.load(Progress, "main"));
    await runSave(again.player.acceptRepair(Progress, "main"));
    expect((await value(again.player))?.wins).toBe(1);
    const result = await runSave(takeOver(Progress, { from: again.guest, to: again.player }));
    expect(expectChoice(result).from.value?.unlocked).toContain("g");
  }
  expect(halfway).toBeGreaterThan(0);
});

test("killed at any write, after which the account is found again, no win counts twice", async () => {
  const seen = new Set<string>();
  for (let budget = 0; budget < 40; budget++) {
    const { memory, guest, player } = phone();
    await unlock(guest, "g");
    await unlock(player, "a");
    memory.budget = budget;
    await runSave(takeOver(Progress, { from: guest, to: player })).catch(() => undefined);
    memory.budget = Infinity;
    for (const key of memory.texts.keys()) {
      if (key.startsWith("save/p/ann/dir/")) memory.texts.set(key, "{");
    }
    const again = phone(memory);
    await runSave(again.player.rebuild([{ kind: Progress, slot: "main" }]));
    const result = await runSave(takeOver(Progress, { from: again.guest, to: again.player }));
    seen.add(result.status);
    if (result.status === "choose") await runSave(result.choose("to"));
    const end = await value(again.player);
    expect([budget, end?.wins]).toEqual([budget, (end?.unlocked.length ?? 0) - 1]);
  }
  expect([...seen].sort()).toEqual(["choose", "done"]);
});

test("if the guest begins anew after a half-finished one, the new game is added as well", async () => {
  let halfway = 0;
  for (let budget = 0; budget < 40; budget++) {
    const { memory, guest, player } = phone();
    await unlock(guest, "g", "h");
    await unlock(player, "a");
    memory.budget = budget;
    await runSave(takeOver(Progress, { from: guest, to: player })).catch(() => undefined);
    memory.budget = Infinity;
    const again = phone(memory);
    if (!(await value(again.guest)) || (await value(again.player))?.wins !== 3) continue;
    halfway++;
    await runSave(again.guest.delete(Progress, "main"));
    await unlock(again.guest, "new");
    const result = await runSave(takeOver(Progress, { from: again.guest, to: again.player }));
    expect([result.status, (await value(again.player))?.wins]).toEqual(["done", 4]);
  }
  expect(halfway).toBeGreaterThan(0);
});

test("a guest who went back to an earlier version leaves no question to the next one", async () => {
  const { guest, player } = phone();
  await unlock(guest, "g");
  await unlock(guest, "h");
  const [earlier] = await runSave(guest.history(Progress, "main"));
  await runSave(guest.restore(Progress, "main", earlier?.rev ?? 0));
  await runSave(takeOver(Progress, { from: guest, to: player }));
  await unlock(guest, "next");
  expect((await runSave(takeOver(Progress, { from: guest, to: player }))).status).toBe("done");
  expect((await value(player))?.wins).toBe(2);
});

test("the next guest on the device counts for themselves, also with the same score", async () => {
  const { guest, player } = phone();
  for (let i = 1; i <= 3; i++) {
    await edit(guest, (d) => void (d.wins = 4));
    await runSave(takeOver(Progress, { from: guest, to: player }));
    expect((await value(player))?.wins).toBe(4 * i);
  }
});

describe("the player decides", () => {
  async function runs() {
    const both = phone();
    await runSave(both.guest.save(Run, "main", { level: 3 }));
    await runSave(both.player.save(Run, "main", { level: 8 }));
    const start = () => runSave(takeOver(Run, { from: both.guest, to: both.player }));
    const level = async (store: SaveStore) => {
      const result = await runSave(store.load(Run, "main"));
      return result.status === "ok" ? result.value.level : result.status;
    };
    return { ...both, start, level };
  }

  test("between two runs, and the other one can be found again", async () => {
    for (const side of ["from", "to"] as const) {
      const { memory, guest, player, start, level } = await runs();
      const before = new Map(memory.texts);
      const choice = expectChoice(await start());
      expect([choice.from.value?.level, choice.to.value?.level, choice.paths]).toEqual([
        3,
        8,
        [""],
      ]);
      for (const [key, text] of before) {
        if (key.includes("/s/run/")) expect(memory.texts.get(key)).toBe(text);
      }
      expect(await runSave(choice.choose(side))).toEqual({ status: "done" });
      expect([await level(player), await level(guest)]).toEqual([side === "from" ? 3 : 8, "empty"]);
      const other = side === "from" ? player : guest;
      const [last] = await runSave(other.history(Run, "main"));
      await runSave(other.restore(Run, "main", last?.rev as number));
      expect(await level(other)).toBe(side === "from" ? 8 : 3);
    }
  });

  test("again if one of them has changed since", async () => {
    for (const changed of ["guest", "player"] as const) {
      const all = await runs();
      const choice = expectChoice(await all.start());
      await all.level(all[changed]);
      await runSave(all[changed].save(Run, "main", { level: 20 }));
      const again = expectChoice(await runSave(choice.choose(changed === "guest" ? "to" : "from")));
      expect(again[changed === "guest" ? "from" : "to"].value?.level).toBe(20);
    }
  });

  test("once, even if the account is played on while the question is open", async () => {
    const { guest, player } = phone();
    const hero = (id: string) => (d: { hero: { id: string; level: number } }) =>
      void (d.hero = { id, level: 2 });
    await unlock(guest, "g");
    await edit(guest, hero("bob"));
    await edit(player, hero("cat"));
    const account = await doc(player);
    const choice = expectChoice(await runSave(takeOver(Progress, { from: guest, to: player })));
    account.edit((d) => {
      d.wins += 5;
      d.unlocked.push("p");
    });
    expect((await runSave(choice.choose("from"))).status).toBe("done");
    expect(account.value).toMatchObject({ wins: 6, hero: { id: "bob" } });
    expect([...account.value.unlocked].sort()).toEqual(["g", "p", "pan"]);
    expect((await runSave(choice.choose("from"))).status).toBe("done");
    expect(account.value.wins).toBe(6);
  });

  test("if the guest's save was carried over from the account, instead of counting it twice", async () => {
    const { guest, player } = phone();
    await edit(player, (d) => void (d.wins = 5));
    await runSave(guest.import(Progress, "main", await runSave(player.export(Progress, "main"))));
    await edit(guest, (d) => void d.wins++);
    await value(player);
    await edit(player, (d) => void d.wins++);
    await edit(player, (d) => void (d.best = 2));
    const choice = expectChoice(await runSave(takeOver(Progress, { from: guest, to: player })));
    expect(choice.paths).toEqual([""]);
    await runSave(choice.choose("to"));
    expect((await value(player))?.wins).toBe(6);
  });

  test("once: the next sync asks again only if another device has gone on with the run that was given up", async () => {
    for (const goesOn of [false, true]) {
      const cloud = server();
      const tablet = device(cloud);
      await runSave(tablet.store.save(Run, "main", { level: 8 }));
      await runSave(tablet.cloud.sync(Run));
      const { guest, player } = phone();
      const sync = openCloud(player, cloud.transport);
      await runSave(sync.sync(Run));
      if (goesOn) await runSave(tablet.store.save(Run, "main", { level: 9 }));
      await runSave(tablet.cloud.sync(Run));
      await runSave(guest.save(Run, "main", { level: 3 }));
      await runSave(
        expectChoice(await runSave(takeOver(Run, { from: guest, to: player }))).choose("from"),
      );
      const result = await runSave(sync.sync(Run));
      expect(result.status).toBe(goesOn ? "choose" : "synced");
      await runSave(tablet.cloud.sync(Run));
      expect(await runSave(tablet.store.load(Run, "main"))).toMatchObject({
        value: { level: goesOn ? 9 : 3 },
      });
    }
  });
});

test("an open document of the account follows; one of the guest has to be closed first", async () => {
  const { guest, player } = phone();
  await edit(guest, (d) => void (d.wins = 3));
  const open = await doc(player);
  open.edit((d) => void (d.wins = 1));
  await runSave(takeOver(Progress, { from: guest, to: player }));
  expect([open.value.wins, open.dirty]).toEqual([4, false]);

  await doc(guest);
  await expect(runSave(takeOver(Progress, { from: guest, to: player }))).rejects.toThrow(
    /guest\/progress\/main: close its documents/,
  );
});

test("a save of a newer game or a damaged one is left alone on both sides", async () => {
  const Next = Run.next(2, Schema.Struct({ floor: Schema.Int }), ({ level }) => ({ floor: level }));
  for (const side of ["guest", "player"] as const) {
    for (const problem of ["newer", "unreadable"] as const) {
      const all = phone();
      const other = side === "guest" ? all.player : all.guest;
      await runSave(other.save(Run, "main", { level: 1 }));
      if (problem === "newer") await runSave(all[side].save(Next, "main", { floor: 2 }));
      else await runSave(all[side].save(Run, "main", { level: 2 }));
      const profile = side === "guest" ? "guest" : "ann";
      for (const [key, text] of all.memory.texts) {
        if (problem === "unreadable" && key.includes(`/p/${profile}/s/run/`)) {
          all.memory.texts.set(key, text.slice(5));
        }
      }
      const saves = () =>
        [...all.memory.texts].filter(([key]) => key.includes("/s/run/")).map(([, text]) => text);
      const before = saves();
      const result = await runSave(takeOver(Run, { from: all.guest, to: all.player }));
      expect(result.status).toBe(problem);
      if (result.status === "unreadable") {
        expect(result.side).toBe(side === "guest" ? "from" : "to");
      }
      expect(saves()).toEqual(before);
    }
  }
});
