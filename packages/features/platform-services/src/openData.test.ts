import { expect, test } from "bun:test";

import type { OpenDataMessage } from "./openData/messages";

interface Friends {
  readonly keyList: readonly string[];
  readonly shareTicket?: string;
  success(result: { data: object[] }): void;
  fail(error: { errMsg: string }): void;
}

/** Bundles the script as a build does and runs it where nothing but the host's global exists. */
async function start(name: "wx" | "tt", canvasSize?: { width: number; height: number }) {
  const built = await Bun.build({
    entrypoints: [`${import.meta.dir}/openData/main.ts`],
    format: "iife",
    minify: true,
  });
  const code = (await built.outputs[0]?.text()) ?? "";
  let texts: string[] = [];
  let textCalls: { text: string; x: number; align: string }[] = [];
  let rects: { x: number; y: number; w: number; h: number }[] = [];
  let images = 0;
  let transforms: number[][] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (own, key: string) => own[key] ?? (() => {}),
    set: (own, key: string, value) => Reflect.set(own, key, value),
  });
  ctx.clearRect = () => {
    texts = [];
    textCalls = [];
    rects = [];
    images = 0;
  };
  ctx.setTransform = (...args: number[]) => transforms.push(args);
  ctx.fillRect = (x: number, y: number, w: number, h: number) => rects.push({ x, y, w, h });
  ctx.fillText = (text: string, x: number) => {
    texts.push(text);
    textCalls.push({ text, x, align: String(ctx.textAlign ?? "left") });
  };
  ctx.drawImage = () => images++;
  ctx.measureText = (text: string) => ({ width: [...text].length * 10 });
  const requests: Friends[] = [];
  const groupRequests: Friends[] = [];
  const avatars: { src: string; onload(): void }[] = [];
  let send: (message: OpenDataMessage) => void = () => {};
  const host = {
    onMessage: (listener: typeof send) => void (send = listener),
    getSharedCanvas: () => ({
      ...canvasSize,
      getContext: () => ctx,
    }),
    createImage: () => {
      const image = { src: "", onload() {} };
      avatars.push(image);
      return image;
    },
    [name === "wx" ? "getFriendCloudStorage" : "getCloudStorageByRelation"]: (r: Friends) =>
      requests.push(r),
    ...(name === "wx" && { getGroupCloudStorage: (r: Friends) => groupRequests.push(r) }),
  };
  new Function("wx", "tt", code)(...(name === "wx" ? [host] : [{}, host]));
  const show = (style = {}, board = "depth") =>
    send({ type: "leaderboard.show", board, width: 300, height: 100, style });
  return {
    code,
    requests,
    groupRequests,
    avatars,
    show,
    send: (message: OpenDataMessage) => send(message),
    drawn: () => ({ texts, textCalls, rects, images, transforms }),
  };
}

const friend = (nickname: string, value: string, key = "depth") => ({
  nickname,
  avatarUrl: `https://host/${nickname}`,
  KVDataList: [{ key, value }],
});
const score = (n: number, field = "wxgame") => JSON.stringify({ [field]: { score: n } });

test("the script is small enough to ship beside the game and brings no engine code", async () => {
  expect(Buffer.byteLength((await start("wx")).code, "utf8")).toBeLessThan(5000);
});

test.each(["wx", "tt"] as const)(
  "%s: friends are ranked, others and broken scores are left out",
  async (name) => {
    const field = name === "wx" ? "wxgame" : "ttgame";
    const { requests, avatars, show, drawn } = await start(name);
    show({ rowHeight: 50 });
    expect(requests[0]?.keyList).toEqual(["depth"]);
    requests[0]?.success({
      data: [
        friend("Ann", score(7, field)),
        friend("Bo", score(12, field)),
        friend("Cy", "{broken"),
        friend("Di", score(99, field), "other"),
      ],
    });
    expect(drawn()).toMatchObject({ texts: ["1", "12", "Bo", "2", "7", "Ann"], images: 0 });
    avatars[0]?.onload();
    expect(drawn().images).toBe(1);
  },
);

test("for times the lowest is first, and scrolling stops at the last friend", async () => {
  const { requests, avatars, show, send, drawn } = await start("wx");
  show({ rowHeight: 50, best: "low" });
  requests[0]?.success({ data: [3, 1, 2].map((n) => friend(`friend${n}`, score(n))) });
  expect(drawn().texts).toEqual(["1", "1", "friend1", "2", "2", "friend2"]);
  expect(avatars).toHaveLength(2);
  send({ type: "leaderboard.scroll", by: 1000 });
  expect(drawn().texts).toEqual(["2", "2", "friend2", "3", "3", "friend3"]);
});

test("a name that is too long is cut between letters", async () => {
  const { requests, show, drawn } = await start("wx");
  show({ rowHeight: 50 });
  requests[0]?.success({ data: [friend("🥚".repeat(40), score(1))] });
  expect(drawn().texts.at(-1)).toMatch(/^(🥚)+…$/u);
});

test("the player is told why there is no list, and a late answer does not replace a newer board", async () => {
  const texts = { empty: "nobody", denied: "not allowed", failed: "try later" };
  const { requests, show, send, drawn } = await start("wx");
  show({ texts });
  requests[0]?.success({ data: [] });
  expect(drawn().texts).toEqual(["nobody"]);
  show({ texts });
  requests[1]?.fail({ errMsg: "getFriendCloudStorage:fail auth deny" });
  expect(drawn().texts).toEqual(["not allowed"]);
  show({ texts });
  show({ texts }, "time");
  requests[3]?.fail({ errMsg: "getFriendCloudStorage:fail timeout" });
  requests[2]?.success({ data: [friend("Ann", score(7))] });
  expect(drawn().texts).toEqual(["try later"]);
  show({ texts });
  send({ type: "leaderboard.hide" });
  requests[4]?.success({ data: [friend("Ann", score(7))] });
  expect(drawn().texts).toEqual([]);
});

test("periodId filters out prior-period and unperioded friends under a fixed board key, and breaks ties", async () => {
  const { requests, send, drawn } = await start("wx");
  send({
    type: "leaderboard.show",
    board: "weekly",
    width: 300,
    height: 200,
    periodId: "2026W12",
    style: { rowHeight: 50, texts: { empty: "nobody this week" } },
  });
  expect(requests[0]?.keyList).toEqual(["weekly"]);
  requests[0]?.success({
    data: [
      friend(
        "Stale",
        JSON.stringify({ wxgame: { score: 99999, update_time: 100 }, p: "2026W11" }),
        "weekly",
      ),
      friend(
        "LegacyNoPeriod",
        JSON.stringify({ wxgame: { score: 88888, update_time: 100 } }),
        "weekly",
      ),
      friend(
        "TieSlow",
        JSON.stringify({ wxgame: { score: 500, update_time: 150 }, p: "2026W12", tb: [1, 12, -3] }),
        "weekly",
      ),
      friend(
        "TieFast",
        JSON.stringify({ wxgame: { score: 500, update_time: 200 }, w: "2026W12", tb: [1, 12, 0] }),
        "weekly",
      ),
    ],
  });
  expect(drawn().texts).toEqual(["1", "500", "TieFast", "2", "500", "TieSlow"]);

  // Next week: everyone from W12 is filtered out and the empty notice is shown.
  send({
    type: "leaderboard.show",
    board: "weekly",
    width: 300,
    height: 200,
    periodId: "2026W13",
    style: { rowHeight: 50, texts: { empty: "nobody this week" } },
  });
  requests[1]?.success({
    data: [friend("Old", JSON.stringify({ wxgame: { score: 500 }, p: "2026W12" }), "weekly")],
  });
  expect(drawn().texts).toEqual(["nobody this week"]);
});

test("group scope uses getGroupCloudStorage with shareTicket and shows a clear notice when shareTicket is missing", async () => {
  const { requests, groupRequests, send, drawn } = await start("wx");

  // Missing shareTicket degrades immediately without querying cloud storage.
  send({
    type: "leaderboard.show",
    board: "weekly",
    width: 716,
    height: 238,
    scope: "group",
    style: {
      layout: "wide",
      texts: { noGroup: "Open from a WeChat group card to view group ranking" },
    },
  });
  expect(requests).toHaveLength(0);
  expect(groupRequests).toHaveLength(0);
  expect(drawn().texts).toEqual(["Open from a WeChat group card to view group ranking"]);

  // Valid shareTicket fetches group rankings and applies periodId filtering.
  send({
    type: "leaderboard.show",
    board: "weekly",
    width: 716,
    height: 238,
    scope: "group",
    shareTicket: "ticket-abc",
    periodId: "2026W12",
    style: { layout: "wide" },
  });
  expect(groupRequests).toHaveLength(1);
  expect(groupRequests[0]?.shareTicket).toBe("ticket-abc");
  expect(groupRequests[0]?.keyList).toEqual(["weekly"]);
  groupRequests[0]?.success({
    data: [
      friend(
        "GroupAce",
        JSON.stringify({
          wxgame: { score: 42500, update_time: 10 },
          p: "2026W12",
          m: { badge: "Egg", subtitle: "Cleared 12 floors · 0 hits · 4:05" },
        }),
        "weekly",
      ),
      friend(
        "LastWeek",
        JSON.stringify({ wxgame: { score: 90000, update_time: 5 }, p: "2026W11" }),
        "weekly",
      ),
    ],
  });
  expect(drawn().texts).toEqual([
    "1",
    "42,500",
    "GroupAce",
    "Egg",
    "Cleared 12 floors · 0 hits · 4:05",
  ]);
});

test("wide layout (716x238) applies DPR transform and formats subtitleFields metadata", async () => {
  const { requests, send, drawn } = await start("wx", { width: 1432, height: 476 });
  send({
    type: "leaderboard.show",
    board: "best",
    width: 716,
    height: 238,
    dpr: 2,
    style: {
      layout: "wide",
      subtitleFields: [
        { key: "floor", prefix: "Floor ", suffix: " cleared" },
        { key: "hits", prefix: "", suffix: " hit(s)" },
      ],
    },
  });
  requests[0]?.success({
    data: [
      friend(
        "Ada",
        JSON.stringify({
          wxgame: { score: 12345 },
          m: { badge: "GoldEgg", floor: 12, hits: 1 },
        }),
        "best",
      ),
    ],
  });
  const result = drawn();
  expect(result.transforms.at(-1)).toEqual([2, 0, 0, 2, 0, 0]);
  expect(result.texts).toEqual(["1", "12,345", "Ada", "GoldEgg", "Floor 12 cleared · 1 hit(s)"]);
});

test("group cloud storage errors map to denied/failed notices", async () => {
  const { groupRequests, send, drawn } = await start("wx");
  const texts = {
    denied: "No group leaderboard access",
    failed: "Failed to load group leaderboard",
  };
  send({
    type: "leaderboard.show",
    board: "weekly",
    width: 716,
    height: 238,
    scope: "group",
    shareTicket: "ticket-err",
    style: { layout: "wide", texts },
  });
  groupRequests[0]?.fail({ errMsg: "getGroupCloudStorage:fail auth deny" });
  expect(drawn().texts).toEqual(["No group leaderboard access"]);

  send({
    type: "leaderboard.show",
    board: "weekly",
    width: 716,
    height: 238,
    scope: "group",
    shareTicket: "ticket-err",
    style: { layout: "wide", texts },
  });
  groupRequests[1]?.fail({ errMsg: "getGroupCloudStorage:fail network error" });
  expect(drawn().texts).toEqual(["Failed to load group leaderboard"]);
});

test("guards against zero/negative geometry, scroll(NaN), short-canvas scrollbar inversion, and oversized badges", async () => {
  const { requests, send, drawn } = await start("wx", { width: 0, height: 0 });
  // Zero width/height or negative rowHeight skips drawing without calling setTransform or crashing.
  send({ type: "leaderboard.show", board: "b", width: 0, height: 100, style: {} });
  requests[0]?.success({ data: [friend("Ann", score(10), "b")] });
  expect(drawn().texts).toEqual([]);
  expect(drawn().transforms).toEqual([]);

  send({
    type: "leaderboard.show",
    board: "b",
    width: 300,
    height: 100,
    style: { rowHeight: -10 },
  });
  requests[1]?.success({ data: [friend("Ann", score(10), "b")] });
  expect(drawn().texts).toEqual([]);

  // scroll(NaN) is ignored and never blanks out the rendered list.
  send({ type: "leaderboard.show", board: "b", width: 300, height: 100, style: { rowHeight: 50 } });
  requests[2]?.success({
    data: [friend("Ann", score(10), "b"), friend("Bo", score(20), "b")],
  });
  send({ type: "leaderboard.scroll", by: Number.NaN });
  expect(drawn().texts).toEqual(["1", "20", "Bo", "2", "10", "Ann"]);

  // Short wide canvas clamps scrollbar thumb height <= track height (no negative/inverted thumb).
  send({
    type: "leaderboard.show",
    board: "b",
    width: 400,
    height: 20,
    style: { layout: "wide", rowHeight: 16 },
  });
  requests[3]?.success({
    data: [1, 2, 3, 4].map((n) => friend(`P${n}`, score(n * 100), "b")),
  });
  const scrollRects = drawn().rects.filter((r) => r.w === 4);
  expect(scrollRects).toHaveLength(2);
  expect(scrollRects[0]!.h).toBe(8);
  expect(scrollRects[1]!.h).toBe(8);

  // Oversized badge in wide layout is clipped so its pill never overlaps the right-aligned score.
  send({
    type: "leaderboard.show",
    board: "b",
    width: 360,
    height: 100,
    style: { layout: "wide", rowHeight: 60 },
  });
  requests[4]?.success({
    data: [
      friend(
        "PlayerName",
        JSON.stringify({ wxgame: { score: 99_999 }, m: { badge: "OversizedBadge".repeat(12) } }),
        "b",
      ),
    ],
  });
  const after = drawn();
  const badgePill = after.rects.find((r) => r.y > 0 && r.h < 30 && r.w > 4);
  const scoreCall = after.textCalls.find((c) => c.text === "99,999");
  expect(badgePill).toBeDefined();
  expect(scoreCall).toBeDefined();
  // Score starts at scoreCall.x - measure("99,999") = scoreCall.x - 60.
  expect(badgePill!.x + badgePill!.w).toBeLessThanOrEqual(scoreCall!.x - 60);
});
