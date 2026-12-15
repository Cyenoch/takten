import { describe, expect, test } from "bun:test";

import { openDoc, takeOver, type SaveStore, type SyncResult } from "./index";
import { Progress, doc, edit, value } from "./scenarios";
import { device, openTestSaves, runSave, server } from "./testing";

type Device = ReturnType<typeof device>;

const win = (store: SaveStore, item: string) =>
  edit(store, (d) => {
    d.wins++;
    d.unlocked.push(item);
  });

const guestOf = ({ memory }: Device) =>
  openTestSaves(memory, "guest", { now: () => Date.UTC(2026, 11, 2), onError() {} });

/** Both devices have 100 wins. */
async function twoInSync() {
  const cloud = server();
  const [a, b] = [device(cloud), device(cloud)];
  await edit(a.store, (d) => Object.assign(d, { wins: 100, unlocked: ["old"] }));
  await runSave(a.cloud.sync(Progress));
  await runSave(b.cloud.sync(Progress));
  return { cloud, a, b };
}

const remove = async (store: SaveStore) => {
  await runSave(store.load(Progress, "main"));
  await runSave(store.delete(Progress, "main"));
};

/** What a player can do to begin anew; each ends with one win. */
const BEGINNINGS: Readonly<Record<string, (a: Device) => Promise<void>>> = {
  async "delete and play"({ store }) {
    await remove(store);
    await win(store, "new");
  },
  async "delete, start the game again and play"({ store, open }) {
    await remove(store);
    await win(open().store, "new");
  },
  async "delete with a document open"({ store }) {
    const opened = await doc(store);
    await runSave(store.delete(Progress, "main"));
    opened.edit((d) => {
      d.wins++;
      d.unlocked.push("new");
    });
    await runSave(opened.close());
  },
  async "delete and save"({ store }) {
    await remove(store);
    await runSave(store.save(Progress, "main", { wins: 1, unlocked: ["new"] }));
  },
  async "save a new game over the old one"({ store }) {
    await runSave(store.load(Progress, "main"));
    await runSave(store.begin(Progress, "main", { wins: 1, unlocked: ["new"] }));
    expect(await runSave(store.history(Progress, "main"))).toHaveLength(1);
  },
  async "save over a slot that was only listed"({ open }) {
    const { store } = open();
    await runSave(store.list(Progress));
    await runSave(store.save(Progress, "main", { wins: 1, unlocked: ["new"] }));
  },
  async "save with `overwrite` over a slot that was only listed"({ open }) {
    const { store } = open();
    await runSave(store.list(Progress));
    await runSave(
      store.save(Progress, "main", { wins: 1, unlocked: ["new"] }, { overwrite: true }),
    );
  },
  async "delete and take over a guest"(a) {
    await remove(a.store);
    const guest = guestOf(a);
    await win(guest, "new");
    expect((await runSave(takeOver(Progress, { from: guest, to: a.store }))).status).toBe("done");
  },
  async "reset everything"({ store }) {
    const opened = await doc(store);
    opened.resetAll();
    opened.edit((d) => {
      d.wins++;
      d.unlocked.push("new");
    });
    await runSave(opened.close());
  },
};

describe("a game begun anew is not merged with the one before", () => {
  for (const [name, begin] of Object.entries(BEGINNINGS)) {
    test(`${name}: the player is asked if another device has gone on`, async () => {
      for (const side of ["device", "cloud"] as const) {
        const { a, b } = await twoInSync();
        await win(b.store, "more");
        await runSave(b.cloud.sync(Progress));
        await begin(a);
        const result = await runSave(a.cloud.sync(Progress));
        if (result.status !== "choose") throw new Error(result.status);
        expect([result.device.value?.wins, result.cloud.value?.wins]).toEqual([1, 101]);
        expect((await runSave(result.choose(side))).status).toBe("synced");
        expect((await runSave(b.cloud.sync(Progress))).status).toBe("synced");
        for (const { store } of [a, b]) {
          expect((await value(store))?.wins).toBe(side === "device" ? 1 : 101);
        }
      }
    });

    test(`${name}: nobody is asked if not, and the other device follows`, async () => {
      const { a, b } = await twoInSync();
      await begin(a);
      expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
      expect((await runSave(b.cloud.sync(Progress))).status).toBe("synced");
      for (const { store } of [a, b]) expect((await value(store))?.wins).toBe(1);
      // From here on both go on from the new one.
      for (const { store } of [a, b]) await win(store, "again");
      for (const { cloud } of [a, b, a]) {
        expect((await runSave(cloud.sync(Progress))).status).toBe("synced");
      }
      expect((await value(a.store))?.wins).toBe(3);
    });

    test(`${name}: another device that has not synced its wins is asked`, async () => {
      const { a, b } = await twoInSync();
      await win(b.store, "more");
      await begin(a);
      await runSave(a.cloud.sync(Progress));
      const result = await runSave(b.cloud.sync(Progress));
      if (result.status !== "choose") throw new Error(result.status);
      expect([result.device.value?.wins, result.cloud.value?.wins]).toEqual([101, 1]);
    });
  }

  test("but one that goes on from what was loaded is, also if the slots were listed", async () => {
    const { a, b } = await twoInSync();
    await win(b.store, "more");
    await runSave(b.cloud.sync(Progress));
    const { store, cloud } = a.open();
    await runSave(store.list(Progress));
    await runSave(store.load(Progress, "main"));
    await runSave(store.list(Progress));
    await runSave(store.save(Progress, "main", { wins: 101, unlocked: ["old", "here"] }));
    await runSave(store.save(Progress, "main", { wins: 102, unlocked: ["old", "here", "there"] }));
    expect((await runSave(cloud.sync(Progress))).status).toBe("synced");
    expect((await value(store))?.wins).toBe(103);
  });

  test("nor if the cloud changes while the answer is on its way", async () => {
    const { cloud, a, b } = await twoInSync();
    await win(b.store, "more");
    await runSave(b.cloud.sync(Progress));
    await (BEGINNINGS["delete and play"] as (a: Device) => Promise<void>)(a);
    const result = await runSave(a.cloud.sync(Progress));
    if (result.status !== "choose") throw new Error(result.status);
    await win(b.store, "most");
    cloud.reading = async () => {
      cloud.reading = async () => {};
      await runSave(b.cloud.sync(Progress));
    };
    expect((await runSave(result.choose("device"))).status).toBe("choose");
    // Also after the game was started again.
    expect((await runSave(a.open().cloud.sync(Progress))).status).toBe("choose");
    expect((await value(b.store))?.wins).toBe(102);
  });

  test("nor does a device go on from its own upload once the player has chosen another save", async () => {
    const { a, b } = await twoInSync();
    await win(b.store, "more");
    await runSave(b.cloud.sync(Progress));
    await remove(a.store);
    const result = await runSave(a.cloud.sync(Progress));
    if (result.status !== "choose") throw new Error(result.status);
    expect((await runSave(result.choose("device"))).status).toBe("synced");
    await win(a.store, "new");
    await runSave(a.cloud.sync(Progress));
    await win(b.store, "most");
    expect((await runSave(b.cloud.sync(Progress))).status).toBe("choose");
  });
});

describe("nor with what is done", () => {
  const begin = BEGINNINGS["delete and play"] as (a: Device) => Promise<void>;

  /** `a` has begun anew and is asked, as `b` has gone on. */
  async function question() {
    const { cloud, a, b } = await twoInSync();
    await win(b.store, "more");
    await runSave(b.cloud.sync(Progress));
    await begin(a);
    const result = await runSave(a.cloud.sync(Progress));
    if (result.status !== "choose") throw new Error(result.status);
    return { cloud, a, b, result };
  }

  test("after beginning anew once more while the question is open", async () => {
    const { a, result } = await question();
    await remove(a.store);
    await win(a.store, "newest");
    const again = await runSave(result.choose("cloud"));
    if (again.status !== "choose") throw new Error(again.status);
    expect(again.device.value?.unlocked).toContain("newest");
  });

  test("after the cloud was emptied", async () => {
    const { cloud, a, b } = await twoInSync();
    await win(b.store, "more");
    await begin(a);
    cloud.copies.clear();
    expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
    expect((await runSave(b.cloud.sync(Progress))).status).toBe("choose");
  });

  test("in a document that is reset while a sync is on its way", async () => {
    const { cloud, a, b } = await twoInSync();
    await win(b.store, "more");
    await runSave(b.cloud.sync(Progress));
    const opened = await doc(a.store);
    cloud.reading = async () => {
      cloud.reading = async () => {};
      opened.resetAll();
    };
    await runSave(a.cloud.sync(Progress));
    expect(opened.value.wins).toBe(0);
    const result = await runSave(a.cloud.sync(Progress));
    if (result.status !== "choose") throw new Error(result.status);
    expect([result.device.value?.wins, result.cloud.value?.wins]).toEqual([0, 101]);
  });

  /** A guest whose save cannot be merged, because it went back to an earlier version. */
  async function guestWithQuestion(a: Device) {
    const guest = guestOf(a);
    for (const item of ["g", "h"]) await win(guest, item);
    const [earlier] = await runSave(guest.history(Progress, "main"));
    await runSave(guest.restore(Progress, "main", earlier?.rev ?? 0));
    const result = await runSave(takeOver(Progress, { from: guest, to: a.store }));
    if (result.status !== "choose") throw new Error(result.status);
    return result;
  }

  test("after a guest's save was chosen instead of the account's", async () => {
    const { a, b } = await twoInSync();
    await win(b.store, "more");
    await runSave(b.cloud.sync(Progress));
    expect((await runSave((await guestWithQuestion(a)).choose("from"))).status).toBe("done");
    const result = await runSave(a.cloud.sync(Progress));
    if (result.status !== "choose") throw new Error(result.status);
    expect([result.device.value?.wins, result.cloud.value?.wins]).toEqual([1, 101]);
  });

  test("after the account has begun anew while the guest's question is open", async () => {
    const { a } = await twoInSync();
    const result = await guestWithQuestion(a);
    await begin(a);
    expect((await runSave(result.choose("from"))).status).toBe("choose");
    expect((await value(a.store))?.wins).toBe(1);
  });
});

test("a device that goes back, e.g. to a backup, goes on from the cloud, and nobody is asked", async () => {
  const { a, b } = await twoInSync();
  const backup = new Map(a.memory.texts);
  await win(a.store, "1");
  await runSave(a.cloud.sync(Progress));
  a.memory.texts.clear();
  backup.forEach((text, key) => a.memory.texts.set(key, text));
  const { store, cloud } = a.open();
  await win(store, "2");
  expect((await runSave(cloud.sync(Progress))).status).toBe("synced");
  await runSave(b.cloud.sync(Progress));
  for (const s of [store, b.store]) expect((await value(s))?.wins).toBe(102);
});

describe("a server that goes back", () => {
  /** Both have 103 wins, and the server goes back to 101 when `restore` is called. */
  async function backup() {
    const { cloud, a, b } = await twoInSync();
    await win(a.store, "1");
    await runSave(a.cloud.sync(Progress));
    const old = new Map(cloud.copies);
    for (const item of ["2", "3"]) await win(a.store, item);
    await runSave(a.cloud.sync(Progress));
    await runSave(b.cloud.sync(Progress));
    const restore = () => old.forEach((copy, key) => cloud.copies.set(key, copy));
    return { cloud, a, b, restore };
  }

  test("gets back what the devices have, and nobody is asked", async () => {
    const { a, b, restore } = await backup();
    restore();
    await win(b.store, "4");
    for (const { cloud } of [a, b, a]) {
      expect((await runSave(cloud.sync(Progress))).status).toBe("synced");
    }
    for (const { store } of [a, b]) expect((await value(store))?.wins).toBe(104);
  });

  test("does not bring back what was deleted", async () => {
    const { a, b, restore } = await backup();
    await remove(a.store);
    await runSave(a.cloud.sync(Progress));
    await runSave(b.cloud.sync(Progress));
    restore();
    for (const { cloud, store } of [b, a]) {
      expect((await runSave(cloud.sync(Progress))).status).toBe("synced");
      expect(await value(store)).toBeUndefined();
    }
  });

  test("and whose old copy another device has gone on from: the player is asked", async () => {
    const { cloud, a, restore } = await backup();
    restore();
    const c = device(cloud);
    await runSave(c.cloud.sync(Progress));
    await win(c.store, "c");
    await runSave(c.cloud.sync(Progress));
    const result = await runSave(a.cloud.sync(Progress));
    if (result.status !== "choose") throw new Error(result.status);
    expect([result.device.value?.wins, result.cloud.value?.wins]).toEqual([103, 102]);
  });

  test("to an upload that was given up for another one: the player is asked instead of counting twice", async () => {
    const { cloud, a, b } = await twoInSync();
    await win(b.store, "1");
    const lose = async () => {
      const problems = [undefined, "reply"] as const;
      let call = 0;
      cloud.fail = () => problems[call++];
      expect((await runSave(b.cloud.sync(Progress))).status).toBe("failed");
      cloud.fail = () => undefined;
    };
    await lose();
    const first = new Map(cloud.copies);
    cloud.copies.clear();
    await lose();
    await win(b.store, "2");
    first.forEach((copy, key) => cloud.copies.set(key, copy));
    const result = await runSave(b.cloud.sync(Progress));
    if (result.status !== "choose") throw new Error(result.status);
    expect([result.device.value?.wins, result.cloud.value?.wins]).toEqual([102, 101]);
    await runSave(result.choose("device"));
    await runSave(a.cloud.sync(Progress));
    expect((await value(a.store))?.wins).toBe(102);
  });

  test("for one answer only, from a cache, changes nothing", async () => {
    const { cloud, a, restore } = await backup();
    const now = new Map(cloud.copies);
    restore();
    cloud.reading = async () => now.forEach((copy, key) => cloud.copies.set(key, copy));
    await win(a.store, "4");
    expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
    expect((await value(a.store))?.wins).toBe(104);
  });
});

test("wins and items always belong together, whatever is begun anew, chosen, taken over, lost or put back", async () => {
  const problems = [
    undefined,
    undefined,
    undefined,
    undefined,
    "request",
    "reply",
    "late",
  ] as const;
  const tally = new Set<string>();
  for (let seed = 1; seed <= 400; seed++) {
    let state = seed * 104_729;
    const random = (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % n;
    };
    const cloud = server();
    const devices = [device(cloud), device(cloud), device(cloud)];
    const earned: string[] = [];
    /** What the player deleted or did not choose. */
    const givenUp = new Set<string>();
    const giveUp = (
      before: readonly string[] | undefined,
      kept: readonly string[] | undefined = [],
    ) => before?.forEach((item) => kept.includes(item) || givenUp.add(item));
    const play = async (store: SaveStore) => {
      const item = `i${earned.length}`;
      await win(store, item);
      earned.push(item);
    };
    const old: Map<string, unknown>[] = [];

    const answer = async (
      store: SaveStore,
      first: SyncResult<{ readonly unlocked: readonly string[] }>,
    ) => {
      let result = first;
      for (let i = 0; i < 6 && result.status === "choose"; i++) {
        const side = random(2) ? "device" : "cloud";
        const other = side === "device" ? "cloud" : "device";
        giveUp(result[other].value?.unlocked, result[side].value?.unlocked);
        // The player goes on while the question is shown.
        if (random(3) === 0) await play(store);
        result = await runSave(result.choose(side));
      }
      tally.add(result.status);
    };

    for (let i = 0; i < 12 + (seed % 20); i++) {
      const d = devices[random(3)] as Device;
      const { store, cloud: sync } = d.open();
      const what = random(20);
      if (what < 6) await play(store);
      else if (what < 14) {
        cloud.fail = () => problems[random(problems.length)];
        if (random(4) === 0) d.memory.budget = random(16);
        await runSave(sync.sync(Progress))
          .then((result) => answer(store, result))
          .catch((error: unknown) => {
            if (!String(error).includes("killed")) throw error;
          });
        d.memory.budget = Infinity;
        cloud.fail = () => undefined;
      } else if (what === 14) {
        giveUp((await value(store))?.unlocked);
        await runSave(store.delete(Progress, "main"));
      } else if (what === 15) {
        giveUp((await value(store))?.unlocked);
        const opened = await runSave(openDoc(store, Progress));
        opened.resetAll();
        await runSave(opened.close());
      } else if (what < 18) {
        const guest = guestOf(d);
        await play(guest);
        const result = await runSave(takeOver(Progress, { from: guest, to: store }));
        if (result.status !== "done") throw new Error(result.status);
      } else if (what === 18) old.push(new Map(cloud.copies));
      else {
        const copies = old[random(old.length || 1)];
        copies?.forEach((copy, key) => cloud.copies.set(key, copy as never));
      }
      if (random(4) === 0) await cloud.deliver();
    }

    await cloud.deliver();
    for (let round = 0; round < 3; round++) {
      for (const { open } of devices) {
        const { store, cloud: sync } = open();
        await answer(store, await runSave(sync.sync(Progress)));
      }
    }
    const ends = await Promise.all(devices.map(({ open }) => value(open().store)));
    const [end] = ends;
    for (const other of ends) {
      expect([seed, other?.wins, other && new Set(other.unlocked)]).toEqual([
        seed,
        end?.wins,
        end && new Set(end.unlocked),
      ]);
    }
    const items = (end?.unlocked ?? []).filter((item) => item !== "pan");
    expect([seed, end?.wins ?? 0]).toEqual([seed, items.length]);
    const gone = earned.filter((item) => !items.includes(item) && !givenUp.has(item));
    expect([seed, gone]).toEqual([seed, []]);
  }
  expect([...tally].sort()).toEqual(["failed", "synced"]);
}, 60_000);
