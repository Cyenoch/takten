import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { buildApp, createApp, type Plugin } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Cause, type Context, Deferred, Effect, Exit, Fiber, Queue, Result, Scope } from "effect";
import { TestClock } from "effect/testing";

import { douyinServices, type DouyinServicesApi } from "./douyin";
import { FakeServicesControl, fakeServices, fakeServicesLayer } from "./fake";
import {
  Analytics,
  CrashReporter,
  DeniedReason,
  DouyinServices,
  Entry,
  InterstitialAd,
  Leaderboard,
  Login,
  LoginError,
  Payment,
  Privacy,
  Profile,
  RewardedAd,
  Share,
  Updates,
  Vibration,
  WechatServices,
  type EntryInfo,
  type PlayerProfile,
  type PrivacyRequest,
  type ProfileResult,
} from "./index";
import type { HostCallbacks, HostEntry, HostError, HostUncaught } from "./minigame/host";
import { wechatServices, type WechatServicesApi } from "./wechat";

type Listener<T> = (value: T) => void;

/** An ad the test closes or breaks by hand. */
class FakeAd {
  readonly closes = new Set<Listener<never>>();
  readonly errors = new Set<Listener<HostError>>();
  onLoad = (listener: Listener<{ useFallbackSharePage?: boolean } | undefined>) =>
    void (this.loaded = listener);
  loaded: Listener<{ useFallbackSharePage?: boolean } | undefined> = () => {};
  shows = 0;
  loads = 0;
  destroyed = false;
  /** Errors of the next `show` calls. */
  showErrors: HostError[] = [];
  async load() {
    this.loads++;
  }
  async show() {
    this.shows++;
    const error = this.showErrors.shift();
    if (!error) return;
    this.fail(error);
    throw error;
  }
  onClose(listener: Listener<never>) {
    this.closes.add(listener);
  }
  offClose(listener: Listener<never>) {
    this.closes.delete(listener);
  }
  onError(listener: Listener<HostError>) {
    this.errors.add(listener);
  }
  offError(listener: Listener<HostError>) {
    this.errors.delete(listener);
  }
  destroy() {
    this.destroyed = true;
  }
  close(result?: unknown) {
    for (const listener of this.closes) listener(result as never);
  }
  fail(error: HostError) {
    for (const listener of this.errors) listener(error);
  }
}

const settle = () => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

const CONFIG = {
  rewardedAds: { revive: "unit-r" },
  interstitialAds: { pause: "unit-i" },
  payment: { offerId: "offer" },
};

/** What the build sets for a project with an open data context. */
const setOpenDataContext = (value: boolean) =>
  Object.assign(globalThis, { ENGINE_OPEN_DATA_CONTEXT: value });
beforeAll(() => setOpenDataContext(true));
afterAll(() => setOpenDataContext(false));

function fakeHost(name: "wechat" | "douyin") {
  const ads = new Map<string, FakeAd>();
  const createAd = ({ adUnitId }: { readonly adUnitId: string }) => {
    const ad = new FakeAd();
    ads.set(adUnitId, ad);
    return ad;
  };
  const state = {
    /** Answers the next asynchronous call. */
    answer: ({ success }: HostCallbacks<never>): void => success(undefined as never),
    requests: [] as Record<string, unknown>[],
    menu: undefined as (() => unknown) | undefined,
    launch: { query: { from: "launch" } } as HostEntry,
    show: undefined as Listener<HostEntry> | undefined,
    hide: undefined as (() => void) | undefined,
    uncaught: undefined as Listener<HostUncaught> | undefined,
    logs: [] as string[],
    posted: [] as object[],
    events: [] as unknown[],
  };
  const ask = (options: HostCallbacks<never>) => {
    state.requests.push({ ...options });
    state.answer(options);
  };
  const canvas = { width: 0, height: 0 } as HTMLCanvasElement;
  const common = {
    getLaunchOptionsSync: () => state.launch,
    onShow: (listener: Listener<HostEntry>) => void (state.show = listener),
    offShow: () => void (state.show = undefined),
    onHide: (listener: () => void) => void (state.hide = listener),
    offHide: () => void (state.hide = undefined),
    createRewardedVideoAd: createAd,
    createInterstitialAd: createAd,
    setUserCloudStorage: ask,
    getOpenDataContext: () => ({
      canvas,
      postMessage: (message: object) => void state.posted.push(message),
    }),
    vibrateShort: ask,
    vibrateLong: ask,
    onError: (listener: Listener<HostUncaught>) => void (state.uncaught = listener),
    offError: () => void (state.uncaught = undefined),
    getRealtimeLogManager: () => ({ error: (line: string) => void state.logs.push(line) }),
    login: ask,
    onShareAppMessage: (listener: () => unknown) => void (state.menu = listener),
    offShareAppMessage: () => void (state.menu = undefined),
  };
  const track = (event: string, data: object) => void state.events.push([event, data]);
  const wechat = {
    ...common,
    shareAppMessage: (card: object) => void state.requests.push({ ...card }),
    requestMidasPayment: ask,
    requestMidasPaymentGameItem: ask,
    reportEvent: track,
  } as unknown as WechatServicesApi;
  const douyin = {
    ...common,
    shareAppMessage: ask,
    requestGamePayment: ask,
    reportAnalytics: track,
    checkScene: ask,
    navigateToScene: ask,
    setImRankData: ask,
    getImRankList: ask,
  } as unknown as DouyinServicesApi;
  const plugin = (config: object = CONFIG, more: object = {}): Plugin =>
    name === "wechat"
      ? wechatServices(config, { ...wechat, ...more })
      : douyinServices(config, { ...douyin, ...more });
  return {
    api: name === "wechat" ? wechat : douyin,
    state,
    ads,
    ad: (unit: string) => ads.get(unit) as FakeAd,
    /** `more`: calls only some clients have. */
    start: (config?: object, more?: object) => buildTestApp(createApp().use(plugin(config, more))),
    startScoped: (config?: object, more?: object) => {
      const scope = Effect.runSync(Scope.make());
      const app = buildTestApp(createApp().use(plugin(config, more)), scope);
      return { app, dispose: () => Effect.runSync(Scope.close(scope, Exit.void)) };
    },
    /** Makes the next call fail with a code in the field this host uses. */
    refuse(code: number | undefined, errMsg = "fail") {
      const error: HostError = {
        errMsg,
        ...(code !== undefined && (name === "wechat" ? { errCode: code } : { errNo: code })),
      };
      state.answer = ({ fail }) => fail(error);
    },
    succeed(value?: unknown) {
      state.answer = ({ success }) => success(value as never);
    },
  };
}

/** Extracts the typed failure from an Effect, asserting it failed (not succeeded or died). */
const failReasonOf = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<E> =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const err = Cause.findErrorOption(exit.cause);
    expect(err._tag).toBe("Some");
    if (err._tag !== "Some") throw new Error("expected typed error, got defect");
    return err.value;
  });

describe.each(["wechat", "douyin"] as const)("%s services", (name) => {
  test("a service is there only when both the client and the config have what it takes", () => {
    const bare = fakeHost(name).start({});
    expect(
      ([RewardedAd, InterstitialAd, Payment] as readonly Context.Key<any, any>[]).map((c) =>
        bare.tryGet(c),
      ),
    ).toEqual([undefined, undefined, undefined]);
    expect(bare.tryGet(Login)).toBeDefined();

    const old =
      name === "wechat"
        ? wechatServices(CONFIG, {})
        : douyinServices({ ...CONFIG, payment: {} }, {});
    const oldClient = buildTestApp(createApp().use(old));
    const all: readonly Context.Key<any, any>[] = [
      Login,
      Share,
      RewardedAd,
      InterstitialAd,
      Payment,
      Leaderboard,
    ];
    const rest: readonly Context.Key<any, any>[] = [Vibration, Analytics, CrashReporter];
    for (const contract of [...all, ...rest]) {
      expect(oldClient.tryGet(contract)).toBeUndefined();
    }

    const app = fakeHost(name).start();
    expect(app.tryGet(WechatServices) !== undefined).toBe(name === "wechat");
    expect(app.tryGet(DouyinServices) !== undefined).toBe(name === "douyin");
  });

  test("the host is looked for when the app is built, not when the plugin is added", async () => {
    const host = fakeHost(name);
    const builder = createApp().use(
      name === "wechat" ? wechatServices(CONFIG) : douyinServices({ ...CONFIG, payment: {} }),
    );
    const global = name === "wechat" ? "wx" : "tt";
    Object.assign(globalThis, { [global]: host.api });
    try {
      const app = buildTestApp(builder);
      host.succeed({ code: "c" });
      const res = await runTest(app.get(Login).login());
      expect(res).toEqual({ code: "c" });
      expect(app.tryGet(RewardedAd)).toBeDefined();
    } finally {
      Reflect.deleteProperty(globalThis, global);
    }
  });

  test("on another target the app does not start, and the error names the services", () => {
    const builder = createApp().use(name === "wechat" ? wechatServices() : douyinServices());
    expect(() => buildTestApp(builder)).toThrow(
      `${name}Services() works only on the target "${name}"`,
    );
  });

  test("a build without the script that draws it has no leaderboard", () => {
    setOpenDataContext(false);
    expect(fakeHost(name).start().tryGet(Leaderboard)).toBeUndefined();
    setOpenDataContext(true);
    expect(fakeHost(name).start().tryGet(Leaderboard)).toBeDefined();
  });

  test("login gives the code, or fails with typed LoginError reasons catchable via Effect.catchReason", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const { login } = host.start().get(Login);

        host.succeed({ code: "one-time" });
        expect(yield* login()).toEqual({ code: "one-time" });

        host.refuse(undefined, "login:fail cancel");
        const recovered = yield* login().pipe(
          Effect.catchReason("LoginError", "Denied", () => Effect.succeed({ code: "guest" })),
        );
        expect(recovered).toEqual({ code: "guest" });

        host.refuse(10401, "login:fail internal");
        const failed = yield* failReasonOf(login());
        expect(failed._tag).toBe("LoginError");
        expect(failed.reason).toMatchObject({
          _tag: "HostFailure",
          hostCode: 10401,
          hostMessage: "login:fail internal",
        });
      }),
    );
  });

  test("only an ad watched to the end is completed", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const ads = host.start().get(RewardedAd);
        for (const [result, outcome] of [
          [{ isEnded: true }, "completed"],
          [{ isEnded: false }, "closed-early"],
          [undefined, "closed-early"],
        ] as const) {
          const fiber = yield* ads.show("revive").pipe(Effect.forkScoped);
          yield* settle();
          host.ad("unit-r").close(result);
          expect(yield* Fiber.join(fiber)).toBe(outcome);
        }
      }),
    );
  });

  test("a close reported twice gives one result and does not answer the next ad", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const ads = host.start().get(RewardedAd);
        const first = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();

        const busy = yield* failReasonOf(ads.show("revive"));
        expect(busy.reason._tag).toBe("Busy");

        host.ad("unit-r").close({ isEnded: true });
        host.ad("unit-r").close({ isEnded: true });
        expect(yield* Fiber.join(first)).toBe("completed");

        const second = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        host.ad("unit-r").close({ isEnded: false });
        expect(yield* Fiber.join(second)).toBe("closed-early");
        expect(host.ad("unit-r").closes.size).toBe(0);
      }),
    );
  });

  test("an ad that had not loaded is loaded and shown; without any it fails with Unavailable / HostFailure", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const ads = host.start().get(InterstitialAd);
        ads.preload("pause");
        const ad = host.ad("unit-i");
        ad.showErrors = [{ errCode: 1000 }];

        const first = yield* ads.show("pause").pipe(Effect.forkScoped);
        yield* settle();
        expect(ad.shows).toBe(2);
        ad.close();
        yield* Fiber.join(first);

        ad.showErrors = [{ errCode: 1004 }, { errCode: 1004 }];
        const unavailable = yield* failReasonOf(ads.show("pause"));
        expect(unavailable.reason).toMatchObject({ _tag: "Unavailable", hostCode: 1004 });

        const broken = yield* ads.show("pause").pipe(Effect.forkScoped);
        yield* settle();
        ad.fail({ errCode: 1003, errMsg: "player died" });
        const exit = yield* Fiber.await(broken);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const err = Cause.findErrorOption(exit.cause);
          expect(err._tag).toBe("Some");
          if (err._tag === "Some") {
            expect(err.value.reason).toMatchObject({ _tag: "HostFailure", hostCode: 1003 });
          }
        }
      }),
    );
  });

  test("a placement without an ad unit is a defect in the game", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const exit = yield* Effect.exit(host.start().get(RewardedAd).show("bonus"));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain('"bonus"');
        }
        expect(() => host.start({ rewardedAds: { revive: "" } })).toThrow(/rewardedAds\.revive/);
      }),
    );
  });

  test("a payment succeeds or fails with Cancelled / HostFailure; the first answer counts", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const { pay } = host.start().get(Payment);
        const order = { orderId: "order-1", quantity: 60 };
        host.state.answer = ({ success, fail }) => {
          success(undefined as never);
          fail({ errMsg: "late" });
        };
        yield* pay(order);
        expect(host.state.requests[0]).toMatchObject({
          buyQuantity: 60,
          zoneId: "1",
          env: 0,
          ...(name === "wechat"
            ? { outTradeNo: "order-1", offerId: "offer" }
            : { customId: "order-1" }),
        });

        host.refuse(-2);
        const cancelled = yield* failReasonOf(pay(order));
        expect(cancelled.reason._tag).toBe("Cancelled");

        host.refuse(-15004);
        const failed = yield* failReasonOf(pay(order));
        expect(failed.reason).toMatchObject({ _tag: "HostFailure", hostCode: -15004 });

        const badId = yield* Effect.exit(pay({ orderId: "", quantity: 1 }));
        expect(Exit.isFailure(badId) && Cause.pretty(badId.cause)).toContain("orderId");
        const badQty = yield* Effect.exit(pay({ orderId: "a", quantity: 0.5 }));
        expect(Exit.isFailure(badQty) && Cause.pretty(badQty.cause)).toContain("quantity is 0.5");
      }),
    );
  });

  test("a score is stored with Clock time in the form the host reads, and open data context is told what to draw", async () => {
    await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const host = fakeHost(name);
        const board = host.start().get(Leaderboard);
        yield* board.submit("depth", 12);
        const { KVDataList } = host.state.requests[0] as {
          KVDataList: { key: string; value: string }[];
        };
        const [entry] = KVDataList;
        expect(entry?.key).toBe("depth");
        expect(JSON.parse(entry?.value ?? "")).toEqual({
          [name === "wechat" ? "wxgame" : "ttgame"]: { score: 12, update_time: 1_700_000_000 },
        });
        const canvas = yield* board.show("depth", { width: 300, height: 400 }, { best: "low" });
        board.scroll(20);
        expect(canvas).toMatchObject({ width: 300, height: 400 });
        board.hide();
        expect(host.state.posted).toEqual([
          {
            type: "leaderboard.show",
            board: "depth",
            width: 300,
            height: 400,
            style: { best: "low" },
          },
          { type: "leaderboard.scroll", by: 20 },
          { type: "leaderboard.hide" },
        ]);
      }),
    );
  });

  test("leaderboard submits periodId/meta/tieBreak within 1024 B limit, forwards show options with DPR, and emits canvas events", async () => {
    await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_700_000_000_000);
        const host = fakeHost(name);
        const board = host.start().get(Leaderboard);
        const events: unknown[] = [];
        const off = board.onCanvasEvent((e) => events.push(e));

        yield* board.submit("weekly", 42_500, {
          periodId: "2026W12",
          meta: { badge: "Egg", floor: 12, cleared: true, hits: 0 },
          tieBreak: [1, 12, 0],
        });
        const { KVDataList } = host.state.requests[0] as {
          KVDataList: { key: string; value: string }[];
        };
        expect(JSON.parse(KVDataList[0]!.value)).toEqual({
          [name === "wechat" ? "wxgame" : "ttgame"]: { score: 42_500, update_time: 1_700_000_000 },
          p: "2026W12",
          m: { badge: "Egg", floor: 12, cleared: true, hits: 0 },
          tb: [1, 12, 0],
        });

        // Oversized metadata exceeding the 1024-byte UTF-8 KV limit fails immediately (including multi-byte CJK).
        const oversized = yield* Effect.exit(
          board.submit("weekly", 10, { meta: { subtitle: "x".repeat(1024) } }),
        );
        expect(Exit.isFailure(oversized) && Cause.pretty(oversized.cause)).toContain("1024");
        const oversizedCjk = yield* Effect.exit(
          board.submit("weekly", 10, { meta: { subtitle: "蛋".repeat(340) } }),
        );
        expect(Exit.isFailure(oversizedCjk) && Cause.pretty(oversizedCjk.cause)).toContain("1024");

        // Non-finite metadata / tieBreak and empty periodId fail as defects on both submit and show.
        const badMeta = yield* Effect.exit(
          board.submit("weekly", 10, { meta: { floor: Number.NaN } }),
        );
        expect(Exit.isFailure(badMeta) && Cause.pretty(badMeta.cause)).toContain("meta.floor");
        const badTie = yield* Effect.exit(
          board.submit("weekly", 10, { tieBreak: [1, Number.POSITIVE_INFINITY] }),
        );
        expect(Exit.isFailure(badTie) && Cause.pretty(badTie.cause)).toContain("tieBreak");
        const badSubmitPeriod = yield* Effect.exit(board.submit("weekly", 10, { periodId: "   " }));
        expect(Exit.isFailure(badSubmitPeriod) && Cause.pretty(badSubmitPeriod.cause)).toContain(
          "periodId",
        );
        const badShowPeriod = yield* Effect.exit(
          board.show("weekly", { width: 300, height: 100 }, {}, { periodId: "  " }),
        );
        expect(Exit.isFailure(badShowPeriod) && Cause.pretty(badShowPeriod.cause)).toContain(
          "periodId",
        );

        const canvas = yield* board.show(
          "weekly",
          { width: 716, height: 238 },
          { layout: "wide" },
          { scope: "group", shareTicket: "ticket-1", periodId: " 2026W12 ", dpr: 3 },
        );
        // DPR is clamped to [1, 2] on backing store sizing.
        expect(canvas).toMatchObject({ width: 1432, height: 476 });
        board.scroll(40);
        board.hide();
        off();
        board.scroll(10);

        expect(host.state.posted).toEqual([
          {
            type: "leaderboard.show",
            board: "weekly",
            width: 716,
            height: 238,
            style: { layout: "wide" },
            scope: "group",
            shareTicket: "ticket-1",
            periodId: "2026W12",
            dpr: 2,
          },
          { type: "leaderboard.scroll", by: 40 },
          { type: "leaderboard.hide" },
          { type: "leaderboard.scroll", by: 10 },
        ]);
        expect(events).toEqual([
          { type: "show", board: "weekly", width: 716, height: 238, dpr: 2 },
          { type: "scroll", by: 40 },
          { type: "hide" },
        ]);
      }),
    );
  });

  test("Entry propagates shareTicket from launch and onShow for group leaderboards", () => {
    const host = fakeHost(name);
    host.state.launch = { query: { from: "group" }, scene: 1044, shareTicket: "ticket-launch" };
    const entry = host.start().get(Entry);
    const seen: EntryInfo[] = [];
    entry.onEnter((info) => seen.push(info));
    host.state.hide?.();
    host.state.show?.({ query: {}, scene: 1044, shareTicket: "ticket-return" });
    expect(seen).toEqual([
      { query: { from: "group" }, scene: "1044", shareTicket: "ticket-launch", from: "other" },
      { query: {}, scene: "1044", shareTicket: "ticket-return", from: "other" },
    ]);
  });

  test("re-entrant listener subscription inside Entry.onEnter or Leaderboard.onCanvasEvent does not fire twice in the same dispatch", () => {
    const host = fakeHost(name);
    const app = host.start();
    const entry = app.get(Entry);
    const lateEntryEvents: EntryInfo[] = [];
    let outerCalls = 0;
    entry.onEnter(() => {
      outerCalls++;
      if (outerCalls === 2) {
        // Subscribed mid-dispatch during onShow: receives immediate current once, must NOT be visited again in the same onShow loop.
        entry.onEnter((info) => lateEntryEvents.push(info));
      }
    });
    expect(lateEntryEvents).toHaveLength(0);
    host.state.hide?.();
    host.state.show?.({ query: { room: "r1" } });
    expect(lateEntryEvents).toHaveLength(1);

    const board = app.get(Leaderboard);
    const lateCanvasEvents: unknown[] = [];
    let subscribedCanvas = false;
    board.onCanvasEvent(() => {
      if (!subscribedCanvas) {
        subscribedCanvas = true;
        board.onCanvasEvent((ev) => lateCanvasEvents.push(ev));
      }
    });
    board.scroll(15);
    expect(lateCanvasEvents).toEqual([]);
    board.scroll(25);
    expect(lateCanvasEvents).toEqual([{ type: "scroll", by: 25 }]);
  });

  test("an ad button can follow whether there is an ad", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const ads = host.start().get(RewardedAd);
        const seen: string[] = [];
        ads.onState((placement, state) => seen.push(`${placement} ${state}`));
        expect(ads.state("revive")).toBe("none");
        ads.preload("revive");
        expect(ads.state("revive")).toBe("loading");
        yield* settle();
        expect(ads.state("revive")).toBe("ready");

        const shown = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        const { load } = host.ad("unit-r");
        host.ad("unit-r").load = async () => Promise.reject({ errCode: 1004 });
        host.ad("unit-r").close({ isEnded: true });
        expect(yield* Fiber.join(shown)).toBe("completed");
        yield* settle();
        expect(ads.state("revive")).toBe("none");

        host.ad("unit-r").load = load;
        ads.preload("revive");
        yield* settle();
        expect(seen).toEqual(
          ["loading", "ready", "loading", "none", "loading", "ready"].map((s) => `revive ${s}`),
        );
      }),
    );
  });

  test("a player who comes through a link, or comes back, is announced once", () => {
    const host = fakeHost(name);
    const entry = host.start().get(Entry);
    const seen: EntryInfo[] = [];
    entry.onEnter((info) => seen.push(info));
    host.state.show?.({ query: { from: "launch" } }); // the launch again
    host.state.hide?.();
    host.state.show?.({ query: { room: "c" }, scene: 1007 });
    host.state.hide?.();
    host.state.show?.({ query: {} });
    expect(seen).toEqual([
      { query: { from: "launch" }, from: "other" },
      { query: { room: "c" }, scene: "1007", from: "other" },
      { query: {}, from: "other" },
    ]);
    expect(entry.current).toEqual({ query: {}, from: "other" });
  });

  test("an update that arrives during a run waits until the game offers it", () => {
    const host = fakeHost(name);
    let downloaded = () => {};
    let restarts = 0;
    const updates = host
      .start(CONFIG, {
        getUpdateManager: () => ({
          onUpdateReady: (listener: () => void) => void (downloaded = listener),
          applyUpdate: () => void restarts++,
        }),
      })
      .get(Updates);
    expect(updates.ready).toBe(false);
    expect(() => updates.restart()).toThrow(/no update/);
    downloaded();
    expect([updates.ready, restarts]).toEqual([true, 0]);
    updates.restart();
    expect(restarts).toBe(1);
  });

  test("the host's menu shares the current content and cleans up on Scope close", () => {
    const host = fakeHost(name);
    const { app, dispose } = host.startScoped();
    const share = app.get(Share);
    let room = "a b";
    share.setMenuContent(() => ({ title: "Join", query: { room } }));
    expect(host.state.menu?.()).toEqual({ title: "Join", query: "room=a%20b" });
    room = "c";
    expect(host.state.menu?.()).toEqual({ title: "Join", query: "room=c" });

    dispose();
    const { menu, show, hide, uncaught } = host.state;
    expect([menu, show, hide, uncaught]).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("an error that repeats is reported once, as places in the code without any message", () => {
    const host = fakeHost(name);
    const crash = host.start().get(CrashReporter);
    const trace = "hello Ann, your code is 8f3k2\n    at run (game.js:10:5)\nstep@game.js:20:7";
    const uncaught =
      name === "wechat" ? { message: trace } : { message: "hello Ann", stack: trace };
    for (let i = 0; i < 100; i++) host.state.uncaught?.(uncaught);
    expect(host.state.logs).toEqual(["uncaught\nat run (game.js:10:5)\nstep@game.js:20:7"]);

    const cause = new RangeError("player Ann\nhas 8f3k2");
    crash.report(new TypeError("code 8f3k2", { cause }), "profile");
    crash.report("8f3k2");
    const sent = host.state.logs.slice(1).join("\n");
    expect(sent).toMatch(/^profile\nTypeError\nat .*services\.test\.ts:\d+:\d+/);
    expect(sent).toContain("caused by\nRangeError");
    expect(sent).toContain("a thrown string");
    expect(sent).not.toMatch(/8f3k2|Ann/);

    for (let i = 0; i < 100; i++) crash.report(null, `place ${i}`);
    expect(host.state.logs).toHaveLength(20);
  });

  test("disposing the app while an ad loads settles with Unavailable and shows nothing later", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const { app, dispose } = host.startScoped();
        const ads = app.get(RewardedAd);
        ads.preload("revive");
        const ad = host.ad("unit-r");
        let loaded = () => {};
        ad.load = () => new Promise((resolve) => (loaded = () => resolve(undefined)));
        ad.showErrors = [{ errCode: 1000 }];

        const fiber = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        dispose();
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const err = Cause.findErrorOption(exit.cause);
          expect(err._tag).toBe("Some");
          if (err._tag === "Some") expect(err.value.reason._tag).toBe("Unavailable");
        }
        loaded();
        yield* settle();
        expect([ad.shows, ad.closes.size, ad.destroyed]).toEqual([1, 0, true]);
      }),
    );
  });

  test("interrupting an ad load detaches listeners, resets busy state, and does not show late", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const ads = host.start().get(RewardedAd);
        ads.preload("revive");
        const ad = host.ad("unit-r");
        let finishLoad = () => {};
        ad.load = () => new Promise((resolve) => (finishLoad = () => resolve(undefined)));
        ad.showErrors = [{ errCode: 1000 }];

        const fiber = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        yield* Fiber.interrupt(fiber);
        expect(ad.closes.size).toBe(0);
        expect(ad.errors.size).toBe(1); // only slot's permanent error listener remains

        finishLoad();
        yield* settle();
        expect(ad.shows).toBe(1); // never called show() a second time after interruption

        // Subsequent show is NOT stuck in Busy.
        ad.load = async () => {};
        const next = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        ad.close({ isEnded: true });
        expect(yield* Fiber.join(next)).toBe("completed");
      }),
    );
  });

  test("cancelling or timing out a visible ad keeps the shared unit busy until the old ad closes", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const { app, dispose } = host.startScoped({
          rewardedAds: { revive: "unit-r", bonus: "unit-r" },
          interactiveTimeout: "5 seconds",
        });
        const ads = app.get(RewardedAd);

        // 1. Interrupting after native ad is visible keeps unit busy until old ad closes.
        const first = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        const ad = host.ad("unit-r");
        expect(ad.shows).toBe(1);

        yield* Fiber.interrupt(first);

        // Second placement sharing the same ad unit cannot start while old ad is still visible.
        const busy = yield* failReasonOf(ads.show("bonus"));
        expect(busy.reason._tag).toBe("Busy");
        expect(ad.shows).toBe(1);

        // Closing the old ad releases the unit and does not complete any new request.
        ad.close({ isEnded: true });
        expect(ad.closes.size).toBe(0);

        const second = yield* ads.show("bonus").pipe(Effect.forkScoped);
        yield* settle();
        expect(ad.shows).toBe(2);
        ad.close({ isEnded: false });
        expect(yield* Fiber.join(second)).toBe("closed-early");
        expect(ad.closes.size).toBe(0);

        // 2. interactiveTimeout while visible also holds busy until old ad actually closes.
        const timed = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        yield* TestClock.adjust("5 seconds");
        const timedErr = yield* failReasonOf(Fiber.join(timed));
        expect(timedErr.reason).toMatchObject({ _tag: "TimedOut", timeoutMs: 5000 });
        expect((yield* failReasonOf(ads.show("bonus"))).reason._tag).toBe("Busy");
        ad.close({ isEnded: true });
        expect(ad.closes.size).toBe(0);

        // 3. Disposing while draining detaches listeners and destroys the ad cleanly.
        const third = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        yield* Fiber.interrupt(third);
        dispose();
        expect(ad.closes.size).toBe(0);
        expect(ad.destroyed).toBe(true);
      }),
    );
  });

  test("cancelling a hung ad.show() evicts the stuck ad on startup timeout, and visible onError isolates late onClose", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const app = host.start({
          rewardedAds: { revive: "unit-r", bonus: "unit-r" },
          timeout: "5 seconds",
        });
        const ads = app.get(RewardedAd);

        // (a) `ad.show()` returns a never-settling Promise, caller cancels -> service-scoped startup timeout evicts it.
        ads.preload("revive");
        const hungAd = host.ad("unit-r");
        hungAd.show = () => new Promise(() => {});

        const cancelled = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(cancelled);

        // Still busy immediately after cancellation while startup watchdog is counting down.
        expect((yield* failReasonOf(ads.show("bonus"))).reason._tag).toBe("Busy");

        yield* TestClock.adjust("5 minutes");
        expect(hungAd.destroyed).toBe(true);
        expect(hungAd.closes.size).toBe(0);

        // Next show creates a fresh ad instance and succeeds.
        const fresh = yield* ads.show("bonus").pipe(Effect.forkScoped);
        yield* settle();
        const freshAd = host.ad("unit-r");
        expect(freshAd).not.toBe(hungAd);
        freshAd.close({ isEnded: true });
        expect(yield* Fiber.join(fresh)).toBe("completed");

        // (b) Visible ad cancelled -> host fires onError -> new request starts -> late old onClose does not complete it.
        const first = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        const failingAd = host.ad("unit-r");
        yield* Fiber.interrupt(first);

        failingAd.fail({ errCode: 1003, errMsg: "player died" });
        expect(failingAd.destroyed).toBe(true);
        expect(failingAd.closes.size).toBe(0);

        const next = yield* ads.show("bonus").pipe(Effect.forkScoped);
        yield* settle();
        const nextAd = host.ad("unit-r");
        expect(nextAd).not.toBe(failingAd);

        // Late onClose from the destroyed old ad must not complete `next`.
        failingAd.close({ isEnded: true });
        yield* Effect.yieldNow;
        expect(next.pollUnsafe()).toBeUndefined();

        nextAd.close({ isEnded: false });
        expect(yield* Fiber.join(next)).toBe("closed-early");
      }),
    );
  });

  test("re-entrant show() inside synchronous onState('none') during eviction creates a fresh ad instance", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const app = host.start({
          rewardedAds: { revive: "unit-r", bonus: "unit-r" },
          timeout: "5 seconds",
        });
        const ads = app.get(RewardedAd);

        // Preload so state is "ready" and eviction emits a synchronous "none" transition.
        ads.preload("revive");
        yield* settle();
        expect(ads.state("revive")).toBe("ready");
        const stuckAd = host.ad("unit-r");
        let stuckShows = 0;
        stuckAd.show = () => {
          stuckShows++;
          return new Promise(() => {});
        };

        let reentrantFiber: Fiber.Fiber<string, unknown> | undefined;
        let triggered = false;
        const stop = ads.onState((placement, state) => {
          if (!triggered && placement === "revive" && state === "none") {
            triggered = true;
            reentrantFiber = Effect.runFork(ads.show("bonus"));
          }
        });

        const first = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(first);
        yield* TestClock.adjust("5 seconds");
        stop();

        expect(triggered).toBe(true);
        expect(reentrantFiber).toBeDefined();
        expect(stuckAd.destroyed).toBe(true);
        expect(stuckShows).toBe(1);

        yield* settle();
        const freshAd = host.ad("unit-r");
        expect(freshAd).not.toBe(stuckAd);

        // Late onClose from the evicted old ad must not complete the re-entrant request.
        stuckAd.close({ isEnded: true });
        yield* Effect.yieldNow;
        expect(reentrantFiber!.pollUnsafe()).toBeUndefined();

        freshAd.close({ isEnded: false });
        expect(yield* Fiber.join(reentrantFiber!)).toBe("closed-early");
      }),
    );
  });

  test("terminal startup failure resets ad state from ready to none and notifies onState", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        const ads = host.start().get(RewardedAd);
        const seen: string[] = [];
        ads.onState((placement, state) => seen.push(`${placement} ${state}`));

        ads.preload("revive");
        yield* settle();
        expect(ads.state("revive")).toBe("ready");

        // Both initial show() and post-reload show() fail terminally.
        host.ad("unit-r").showErrors = [{ errCode: 1004 }, { errCode: 1004 }];
        const err = yield* failReasonOf(ads.show("revive"));
        expect(err.reason).toMatchObject({ _tag: "Unavailable", hostCode: 1004 });
        expect(ads.state("revive")).toBe("none");
        expect(seen).toEqual(["revive loading", "revive ready", "revive none"]);
      }),
    );
  });

  test("hung host calls and hung ad loads time out cleanly under TestClock", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost(name);
        let lateCallback: HostCallbacks<{ readonly code?: string }> | undefined;
        host.state.answer = (callbacks) => {
          lateCallback = callbacks as HostCallbacks<{ readonly code?: string }>;
        };
        const app = host.start({
          ...CONFIG,
          timeout: "5 seconds",
          interactiveTimeout: "10 seconds",
        });

        // 1. Login times out after 5s (using ask: false so Douyin also uses non-interactive timeout).
        const loginFiber = yield* app.get(Login).login({ ask: false }).pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        const loginExit = yield* Fiber.await(loginFiber);
        expect(Exit.isFailure(loginExit)).toBe(true);
        if (Exit.isFailure(loginExit)) {
          const err = Cause.findErrorOption(loginExit.cause);
          expect(err._tag).toBe("Some");
          if (err._tag === "Some") {
            expect(err.value.reason).toMatchObject({ _tag: "TimedOut", timeoutMs: 5000 });
          }
        }
        // Late callback after timeout is safely ignored.
        lateCallback?.success({ code: "too-late" });

        // 2. Payment interactive timeout fires at 10s.
        const payFiber = yield* app
          .get(Payment)
          .pay({ orderId: "o1", quantity: 1 })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("10 seconds");
        const payExit = yield* Fiber.await(payFiber);
        expect(Exit.isFailure(payExit)).toBe(true);
        if (Exit.isFailure(payExit)) {
          const err = Cause.findErrorOption(payExit.cause);
          expect(err._tag).toBe("Some");
          if (err._tag === "Some") {
            expect(err.value.reason).toMatchObject({ _tag: "TimedOut", timeoutMs: 10000 });
          }
        }

        // 3. Hung ad load times out at 5s and releases busy lock.
        const ads = app.get(RewardedAd);
        ads.preload("revive");
        const ad = host.ad("unit-r");
        ad.showErrors = [{ errCode: 1000 }];
        ad.load = () => new Promise(() => {});
        const adFiber = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* settle();
        yield* TestClock.adjust("5 seconds");
        const adExit = yield* Fiber.await(adFiber);
        expect(Exit.isFailure(adExit)).toBe(true);
        if (Exit.isFailure(adExit)) {
          const err = Cause.findErrorOption(adExit.cause);
          expect(err._tag).toBe("Some");
          if (err._tag === "Some") {
            expect(err.value.reason).toMatchObject({ _tag: "TimedOut", timeoutMs: 5000 });
          }
        }
        expect(ad.closes.size).toBe(0);
      }),
    );
  });

  test("vibration and analytics reach the host; a device that cannot vibrate is ignored", () => {
    const host = fakeHost(name);
    const app = host.start();
    host.refuse(1);
    app.get(Vibration).vibrate("heavy");
    app.get(Vibration).vibrate("long");
    expect(host.state.requests.map((r) => r.type)).toEqual([
      name === "wechat" ? "heavy" : undefined,
      undefined,
    ]);
    app.get(Analytics).track("room_cleared", { floor: 2 });
    expect(host.state.events).toEqual([["room_cleared", { floor: 2 }]]);
  });
});

describe("privacy on WeChat", () => {
  type Resolve = (answer: { readonly event: string }) => void;

  /** A player who has not agreed yet; the host asks the game's dialog, as WeChat documents it. */
  const start = Effect.gen(function* () {
    const prompts = yield* Queue.unbounded<PrivacyRequest>();
    const host = fakeHost("wechat");
    const seen = { prompts: [] as PrivacyRequest[], events: [] as string[], agreed: false };
    let listener: ((resolve: Resolve) => void) | undefined;
    const require = ({ success, fail }: HostCallbacks) =>
      listener?.(({ event }) => {
        seen.events.push(event);
        if (event === "agree") {
          seen.agreed = true;
          success(undefined);
        } else if (event === "disagree") {
          fail({
            errno: 104,
            errMsg: "requirePrivacyAuthorize:fail privacy permission is not authorized",
          });
        }
      });
    const app = host.start(CONFIG, {
      getPrivacySetting: ({ success }: HostCallbacks<{ needAuthorization: boolean }>) =>
        success({ needAuthorization: !seen.agreed }),
      requirePrivacyAuthorize: require,
      onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
    });
    app.get(Privacy).setPrompt((request) => {
      seen.prompts.push(request);
      // Let the host finish reporting exposure before the test can answer.
      queueMicrotask(() => Queue.offerUnsafe(prompts, request));
    });
    return {
      app,
      host,
      seen,
      nextPrompt: Queue.take(prompts),
      board: app.get(Leaderboard),
      privacy: app.get(Privacy),
      require,
    };
  });
  const SIZE = { width: 100, height: 100 };

  test("who refuses gets PrivacyDenied, is not asked again, and may change their mind", async () => {
    await runTest(
      Effect.gen(function* () {
        const { host, seen, board, privacy, nextPrompt } = yield* start;
        expect(yield* privacy.status()).toBe("undecided");

        const first = yield* board.submit("depth", 3).pipe(Effect.forkScoped);
        const second = yield* board.show("depth", SIZE).pipe(Effect.forkScoped);
        yield* nextPrompt;
        expect(seen.prompts.map((p) => p.reason)).toEqual(["friends"]);

        seen.prompts[0]?.answer(false);
        const firstErr = yield* failReasonOf(Fiber.join(first));
        const secondErr = yield* failReasonOf(Fiber.join(second));
        expect(firstErr.reason._tag).toBe("PrivacyDenied");
        expect(secondErr.reason._tag).toBe("PrivacyDenied");

        expect((yield* failReasonOf(board.submit("depth", 4))).reason._tag).toBe("PrivacyDenied");
        expect((yield* failReasonOf(board.show("depth", SIZE))).reason._tag).toBe("PrivacyDenied");
        expect(yield* privacy.status()).toBe("denied");
        expect(seen.prompts).toHaveLength(1);
        expect(host.state.requests).toEqual([]);
        expect(host.state.posted).toEqual([]);

        const again = yield* privacy.ensure("friends", { again: true }).pipe(Effect.forkScoped);
        yield* nextPrompt;
        seen.prompts[1]?.answer(true);
        expect(yield* Fiber.join(again)).toBe("granted");
        yield* board.submit("depth", 5);
      }),
    );
  });

  test("a score that waited for the answer is stored when the player agrees", async () => {
    await runTest(
      Effect.gen(function* () {
        const { host, seen, board, nextPrompt } = yield* start;
        const submit = yield* board.submit("depth", 3).pipe(Effect.forkScoped);
        yield* nextPrompt;
        expect(host.state.requests).toEqual([]);
        seen.prompts[0]?.answer(true);
        yield* Fiber.join(submit);
        expect(host.state.requests).toHaveLength(1);
        expect(seen.events).toEqual(["exposureAuthorization", "agree"]);
      }),
    );
  });

  test("a list closed while the dialog was open fails with Superseded and is not drawn", async () => {
    await runTest(
      Effect.gen(function* () {
        const { host, seen, board, nextPrompt } = yield* start;
        const view = yield* board.show("depth", SIZE).pipe(Effect.forkScoped);
        yield* nextPrompt;
        board.hide();
        seen.prompts[0]?.answer(true);
        const err = yield* failReasonOf(Fiber.join(view));
        expect(err.reason._tag).toBe("Superseded");
        expect(host.state.posted).toEqual([{ type: "leaderboard.hide" }]);
      }),
    );
  });

  test("after a refusal, a call past the services opens no dialog either", async () => {
    await runTest(
      Effect.gen(function* () {
        const { seen, privacy, require, nextPrompt } = yield* start;
        const asked = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* nextPrompt;
        seen.prompts[0]?.answer(false);
        yield* Effect.exit(Fiber.join(asked));
        const own = yield* Effect.promise(
          () => new Promise((resolve) => require({ success: resolve, fail: resolve })),
        );
        expect(own).toMatchObject({ errno: 104 });
        expect(seen.prompts).toHaveLength(1);
      }),
    );
  });

  test("an answer without a touch is HostFailure, not PrivacyDenied", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost("wechat");
        const error = { errno: 104, errMsg: "click action before resolve is needed" };
        const app = host.start(CONFIG, {
          requirePrivacyAuthorize: ({ fail }: HostCallbacks) => fail(error),
        });
        const err = yield* failReasonOf(app.get(Leaderboard).submit("depth", 1));
        expect(err.reason).toMatchObject({ _tag: "HostFailure", hostCode: 104 });
      }),
    );
  });

  test("cancelling a privacy prompt invalidates it so a late answer cannot alter status or a new ask", async () => {
    await runTest(
      Effect.gen(function* () {
        const { seen, privacy, nextPrompt } = yield* start;

        const first = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* nextPrompt;
        expect(seen.prompts).toHaveLength(1);
        const stalePrompt = seen.prompts[0]!;

        // Cancel the first ask before the player answers.
        yield* Fiber.interrupt(first);

        // A late refusal from the old UI must be ignored and leave status undecided.
        stalePrompt.answer(false);
        expect(seen.events).toEqual(["exposureAuthorization"]);
        expect(yield* privacy.status()).toBe("undecided");

        // A second ask opens a new prompt; stale answers must not affect it either.
        const second = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* nextPrompt;
        expect(seen.prompts).toHaveLength(2);
        stalePrompt.answer(false);
        stalePrompt.answer(true);
        expect(second.pollUnsafe()).toBeUndefined();

        seen.prompts[1]!.answer(true);
        expect(yield* Fiber.join(second)).toBe("granted");
        expect(yield* privacy.status()).toBe("granted");
      }),
    );
  });

  test("a second privacy prompt within the same ensure() invalidates the older prompt and resolves all pending host resolvers", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost("wechat");
        const prompts: PrivacyRequest[] = [];
        const events1: string[] = [];
        const events2: string[] = [];
        let agreed = false;
        let listener: ((resolve: Resolve) => void) | undefined;

        const app = host.start(CONFIG, {
          getPrivacySetting: ({ success }: HostCallbacks<{ needAuthorization: boolean }>) =>
            success({ needAuthorization: !agreed }),
          requirePrivacyAuthorize: (callbacks: HostCallbacks) => {
            // Resolver 1 belongs to `requirePrivacyAuthorize`.
            listener?.(({ event }) => {
              events1.push(event);
              if (event === "agree") {
                agreed = true;
                callbacks.success(undefined);
              } else if (event === "disagree") {
                callbacks.fail({
                  errno: 104,
                  errMsg: "requirePrivacyAuthorize:fail privacy permission is not authorized",
                });
              }
            });
            // Resolver 2 belongs to a second concurrent host operation during the same `ensure()`.
            listener?.(({ event }) => {
              events2.push(event);
            });
          },
          onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
        });
        const privacy = app.get(Privacy);
        const both = yield* Deferred.make<void>();
        privacy.setPrompt((request) => {
          prompts.push(request);
          if (prompts.length === 2) queueMicrotask(() => Deferred.doneUnsafe(both, Effect.void));
        });

        const asking = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* Deferred.await(both);
        expect(prompts).toHaveLength(2);

        // Answering the superseded first prompt must not refuse or resolve either host resolver.
        prompts[0]!.answer(false);
        expect(asking.pollUnsafe()).toBeUndefined();
        expect(events1).toEqual(["exposureAuthorization"]);
        expect(events2).toEqual(["exposureAuthorization"]);

        // Answering the active prompt resolves BOTH resolvers with "agree" and completes `ensure()`.
        prompts[1]!.answer(true);
        expect(yield* Fiber.join(asking)).toBe("granted");
        expect(yield* privacy.status()).toBe("granted");
        expect(events1).toEqual(["exposureAuthorization", "agree"]);
        expect(events2).toEqual(["exposureAuthorization", "agree"]);
      }),
    );
  });

  test("concurrent native privacy prompts without explicit ensure() resolve all pending host resolvers on active answer", () => {
    const host = fakeHost("wechat");
    const prompts: PrivacyRequest[] = [];
    const events1: string[] = [];
    const events2: string[] = [];
    let listener: ((resolve: Resolve) => void) | undefined;

    const app = host.start(CONFIG, {
      requirePrivacyAuthorize: () => {},
      onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
    });
    app.get(Privacy).setPrompt((request) => void prompts.push(request));

    // Two implicit host privacy triggers arrive without any explicit `privacy.ensure()` call.
    listener?.(({ event }) => void events1.push(event));
    listener?.(({ event }) => void events2.push(event));
    expect(prompts).toHaveLength(2);

    // Answering the older superseded prompt is ignored.
    prompts[0]!.answer(false);
    expect(events1).toEqual(["exposureAuthorization"]);
    expect(events2).toEqual(["exposureAuthorization"]);

    // Answering the active prompt notifies BOTH pending native resolvers.
    prompts[1]!.answer(true);
    expect(events1).toEqual(["exposureAuthorization", "agree"]);
    expect(events2).toEqual(["exposureAuthorization", "agree"]);
  });

  test("cancelling ensure() preserves the active prompt when an implicit native resolver is still waiting", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost("wechat");
        const prompts: PrivacyRequest[] = [];
        const implicitEvents: string[] = [];
        const ensureEvents: string[] = [];
        let agreed = false;
        let listener: ((resolve: Resolve) => void) | undefined;

        const app = host.start(CONFIG, {
          getPrivacySetting: ({ success }: HostCallbacks<{ needAuthorization: boolean }>) =>
            success({ needAuthorization: !agreed }),
          requirePrivacyAuthorize: (callbacks: HostCallbacks) => {
            listener?.(({ event }) => {
              ensureEvents.push(event);
              if (event === "agree") {
                agreed = true;
                callbacks.success(undefined);
              } else if (event === "disagree") {
                callbacks.fail({
                  errno: 104,
                  errMsg: "requirePrivacyAuthorize:fail privacy permission is not authorized",
                });
              }
            });
          },
          onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
        });
        const privacy = app.get(Privacy);
        privacy.setPrompt((request) => void prompts.push(request));

        // 1. Implicit native trigger (e.g. UserInfoButton.onTap) opens prompt 1 without `ensure()`.
        listener?.(({ event }) => void implicitEvents.push(event));
        expect(prompts).toHaveLength(1);

        // 2. Explicit `ensure()` starts and opens prompt 2, then is cancelled before answering.
        const asking = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* settle();
        expect(prompts).toHaveLength(2);
        yield* Fiber.interrupt(asking);

        // Superseded prompt 1 remains rejected.
        prompts[0]!.answer(false);
        expect(implicitEvents).toEqual(["exposureAuthorization"]);
        expect(ensureEvents).toEqual(["exposureAuthorization"]);

        // Answering the currently visible prompt 2 still completes the waiting implicit resolver (and not the cancelled ensure resolver).
        prompts[1]!.answer(true);
        expect(implicitEvents).toEqual(["exposureAuthorization", "agree"]);
        expect(ensureEvents).toEqual(["exposureAuthorization"]);
      }),
    );
  });

  test("native prompts during getPrivacySetting preflight or from another referrer are not attributed to a cancelled ensure()", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost("wechat");
        const prompts: PrivacyRequest[] = [];
        const checkingEventsWithRef: string[] = [];
        const checkingEventsNoRef: string[] = [];
        const authorizingProfileEvents: string[] = [];
        const ensureEvents: string[] = [];
        let settingCallbacks: HostCallbacks<{ needAuthorization: boolean }> | undefined;
        let listener:
          ((resolve: Resolve, info?: { readonly referrer?: string }) => void) | undefined;

        const app = host.start(CONFIG, {
          getPrivacySetting: (callbacks: HostCallbacks<{ needAuthorization: boolean }>) => {
            settingCallbacks = callbacks;
          },
          requirePrivacyAuthorize: (callbacks: HostCallbacks) => {
            listener?.(({ event }) => {
              ensureEvents.push(event);
              if (event === "agree") callbacks.success(undefined);
              else if (event === "disagree") {
                callbacks.fail({
                  errno: 104,
                  errMsg: "requirePrivacyAuthorize:fail privacy permission is not authorized",
                });
              }
            });
          },
          onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
        });
        const privacy = app.get(Privacy);
        privacy.setPrompt((request) => void prompts.push(request));

        // 1. `ensure()` is suspended in `getPrivacySetting` (checking phase) while native triggers fire (with & without referrer).
        const checking = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        listener?.(({ event }) => void checkingEventsWithRef.push(event), {
          referrer: "UserInfoButton.onTap",
        });
        listener?.(({ event }) => void checkingEventsNoRef.push(event));
        expect(prompts.map((p) => p.reason)).toEqual(["profile", undefined]);

        // Cancelling `ensure()` must NOT prune either preflight native resolver or invalidate the prompt.
        yield* Fiber.interrupt(checking);
        prompts[1]!.answer(true);
        expect(checkingEventsWithRef).toEqual(["exposureAuthorization", "agree"]);
        expect(checkingEventsNoRef).toEqual(["exposureAuthorization", "agree"]);

        // 2. During `authorizing` phase, a prompt with a non-`requirePrivacyAuthorize` referrer (UserInfoButton.onTap)
        //    is also not owned by `ensure()`, so cancelling `ensure()` keeps it resolvable.
        const authorizing = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        settingCallbacks!.success({ needAuthorization: true });
        yield* settle();
        listener?.(({ event }) => void authorizingProfileEvents.push(event), {
          referrer: "UserInfoButton.onTap",
        });
        expect(prompts).toHaveLength(4);
        expect(prompts[2]!.reason).toBe("friends");
        expect(prompts[3]!.reason).toBe("profile");

        yield* Fiber.interrupt(authorizing);
        prompts[3]!.answer(true);
        expect(authorizingProfileEvents).toEqual(["exposureAuthorization", "agree"]);
        expect(ensureEvents).toEqual(["exposureAuthorization"]);
      }),
    );
  });

  test("async explicit and referrer-less callbacks keep independent native callbacks resolvable in either arrival order", async () => {
    await runTest(
      Effect.gen(function* () {
        const runOrder = (order: "explicit-first" | "omitted-first") =>
          Effect.gen(function* () {
            const host = fakeHost("wechat");
            const prompts: PrivacyRequest[] = [];
            const explicitEvents: string[] = [];
            const omittedEvents: string[] = [];
            let requireCallbacks: HostCallbacks | undefined;
            let listener:
              ((resolve: Resolve, info?: { readonly referrer?: string }) => void) | undefined;

            const fireExplicit = () => {
              listener?.(
                ({ event }) => {
                  explicitEvents.push(event);
                  if (event === "agree") requireCallbacks?.success(undefined);
                  else if (event === "disagree") {
                    requireCallbacks?.fail({
                      errno: 104,
                      errMsg: "requirePrivacyAuthorize:fail privacy permission is not authorized",
                    });
                  }
                },
                { referrer: "requirePrivacyAuthorize" },
              );
            };
            const fireOmitted = () => {
              listener?.(({ event }) => void omittedEvents.push(event));
            };

            const app = host.start(CONFIG, {
              getPrivacySetting: ({ success }: HostCallbacks<{ needAuthorization: boolean }>) =>
                success({ needAuthorization: true }),
              requirePrivacyAuthorize: (callbacks: HostCallbacks) => {
                requireCallbacks = callbacks;
              },
              onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
            });
            const privacy = app.get(Privacy);
            privacy.setPrompt((request) => void prompts.push(request));

            const asking = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
            yield* settle();
            if (order === "explicit-first") {
              fireExplicit();
              fireOmitted();
            } else {
              fireOmitted();
              fireExplicit();
            }
            expect(prompts).toHaveLength(2);

            yield* Fiber.interrupt(asking);
            prompts[1]!.answer(true);
            expect(omittedEvents).toEqual(["exposureAuthorization", "agree"]);
            expect(explicitEvents).toEqual(["exposureAuthorization"]);
          });

        yield* runOrder("explicit-first");
        yield* runOrder("omitted-first");
      }),
    );
  });

  test("cancelling an async ensure() preserves unconfirmed referrer-less prompts in either arrival order without polluting status", async () => {
    await runTest(
      Effect.gen(function* () {
        const runOrder = (order: "independent-first" | "ensure-first") =>
          Effect.gen(function* () {
            const host = fakeHost("wechat");
            const prompts: PrivacyRequest[] = [];
            const independentEvents: string[] = [];
            const ensureEvents: string[] = [];
            let requireCallbacks: HostCallbacks | undefined;
            let listener: ((resolve: Resolve) => void) | undefined;

            const fireIndependent = () => {
              listener?.(({ event }) => void independentEvents.push(event));
            };
            const fireEnsure = () => {
              listener?.(({ event }) => {
                ensureEvents.push(event);
                if (event === "agree") requireCallbacks?.success(undefined);
                else if (event === "disagree") {
                  requireCallbacks?.fail({
                    errno: 104,
                    errMsg: "requirePrivacyAuthorize:fail privacy permission is not authorized",
                  });
                }
              });
            };

            const app = host.start(CONFIG, {
              getPrivacySetting: ({ success }: HostCallbacks<{ needAuthorization: boolean }>) =>
                success({ needAuthorization: true }),
              requirePrivacyAuthorize: (callbacks: HostCallbacks) => {
                // Async host: does not fire `onNeedPrivacyAuthorization` synchronously inside `requirePrivacyAuthorize`.
                requireCallbacks = callbacks;
              },
              onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
            });
            const privacy = app.get(Privacy);
            privacy.setPrompt((request) => void prompts.push(request));

            const asking = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
            yield* settle();
            if (order === "independent-first") {
              fireIndependent();
              fireEnsure();
            } else {
              fireEnsure();
              fireIndependent();
            }
            expect(prompts).toHaveLength(2);

            yield* Fiber.interrupt(asking);
            const exit = yield* Fiber.await(asking);
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);

            // Answering the currently visible prompt completes the independent native resolver without polluting `status()`.
            prompts[1]!.answer(true);
            expect(independentEvents).toEqual(["exposureAuthorization", "agree"]);
            expect(yield* privacy.status()).toBe("undecided");
          });

        yield* runOrder("independent-first");
        yield* runOrder("ensure-first");
      }),
    );
  });

  test("re-entrant native prompts fired inside prompt() during synchronous requirePrivacyAuthorize are not pruned on ensure() cancel", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost("wechat");
        const prompts: PrivacyRequest[] = [];
        const ensureEvents: string[] = [];
        const profileEvents: string[] = [];
        const referrerlessEvents: string[] = [];
        let listener:
          ((resolve: Resolve, info?: { readonly referrer?: string }) => void) | undefined;

        const app = host.start(CONFIG, {
          getPrivacySetting: ({ success }: HostCallbacks<{ needAuthorization: boolean }>) =>
            success({ needAuthorization: true }),
          requirePrivacyAuthorize: (callbacks: HostCallbacks) => {
            // Synchronous host callback for `requirePrivacyAuthorize` itself.
            listener?.(({ event }) => {
              ensureEvents.push(event);
              if (event === "agree") callbacks.success(undefined);
              else if (event === "disagree") {
                callbacks.fail({
                  errno: 104,
                  errMsg: "requirePrivacyAuthorize:fail privacy permission is not authorized",
                });
              }
            });
          },
          onNeedPrivacyAuthorization: (next: typeof listener) => void (listener = next),
        });
        const privacy = app.get(Privacy);
        privacy.setPrompt((request) => {
          prompts.push(request);
          if (prompts.length === 1) {
            // Re-entrant triggers fired synchronously inside the first prompt handler:
            // one with an explicit other referrer and one without a referrer.
            listener?.(({ event }) => void profileEvents.push(event), {
              referrer: "UserInfoButton.onTap",
            });
            listener?.(({ event }) => void referrerlessEvents.push(event));
          }
        });

        const asking = yield* privacy.ensure("friends").pipe(Effect.forkScoped);
        yield* settle();
        expect(prompts).toHaveLength(3);
        expect(prompts[1]!.reason).toBe("profile");

        yield* Fiber.interrupt(asking);

        // Answering the active prompt completes both re-entrant native requests, not the cancelled ensure().
        prompts[2]!.answer(true);
        expect(profileEvents).toEqual(["exposureAuthorization", "agree"]);
        expect(referrerlessEvents).toEqual(["exposureAuthorization", "agree"]);
        expect(ensureEvents).toEqual(["exposureAuthorization"]);
      }),
    );
  });
});

const SIDEBAR = { query: {}, launch_from: "homepage", location: "sidebar_card" };
test.each([
  ["at launch, in the launch options and the first onShow", SIDEBAR, [SIDEBAR]],
  ["at launch, only in the first onShow", { query: {} }, [SIDEBAR]],
  ["at launch, only in the launch options", SIDEBAR, [{ query: {} }]],
  ["from the background", { query: {} }, ["hide", SIDEBAR]],
])("Douyin's sidebar is one visit: %s", (_, launch, signals) => {
  const host = fakeHost("douyin");
  host.state.launch = launch;
  const visits: string[] = [];
  host
    .start()
    .get(Entry)
    .onEnter(({ from }) => from === "sidebar" && visits.push(from));
  for (const signal of signals) {
    if (typeof signal === "string") host.state.hide?.();
    else host.state.show?.(signal);
  }
  expect(visits).toEqual(["sidebar"]);
});

test("WeChat's page to share instead of an ad is not an ad and fails with Unavailable", async () => {
  await runTest(
    Effect.gen(function* () {
      const host = fakeHost("wechat");
      const options: object[] = [];
      const ad = new FakeAd();
      ad.load = async () => ad.loaded({ useFallbackSharePage: true });
      const app = host.start(CONFIG, {
        createRewardedVideoAd: (o: object) => {
          options.push(o);
          return ad;
        },
      });
      const ads = app.get(RewardedAd);
      ads.preload("revive");
      yield* settle();
      expect(options).toEqual([{ adUnitId: "unit-r", disableFallbackSharePage: true }]);
      expect(ads.state("revive")).toBe("none");
      const err = yield* failReasonOf(ads.show("revive"));
      expect(err.reason._tag).toBe("Unavailable");
      expect(ad.shows).toBe(0);
    }),
  );
});

describe("name and picture", () => {
  const USER = { nickName: "Ann", avatarUrl: "https://a/b.png" };
  const AREA = { x: 10, y: 20, width: 100, height: 40 };

  test("WeChat: an invisible button of the host takes the tap; refusing fails with PrivacyDenied", () => {
    const host = fakeHost("wechat");
    const buttons: {
      style: object;
      destroyed: boolean;
      tap: Listener<object>;
    }[] = [];
    const app = host.start(CONFIG, {
      getUserInfo: () => {},
      createUserInfoButton: ({ style }: { style: object }) => {
        const tap: Listener<object> = () => {};
        const button = { style, destroyed: false, tap };
        buttons.push(button);
        return {
          onTap: (listener: Listener<object>) => void (button.tap = listener),
          destroy: () => void (button.destroyed = true),
        };
      },
    });
    const results: ProfileResult[] = [];
    const button = app.get(Profile).button(AREA, (result) => results.push(result));
    button.press();
    expect(buttons[0]?.style).toMatchObject({ left: 10, top: 20, width: 100, height: 40 });
    buttons[0]?.tap({ errMsg: "getUserInfo:fail auth deny" });
    buttons[0]?.tap({ errMsg: "getUserInfo:fail", errno: 104 });
    buttons[0]?.tap({ errMsg: "getUserInfo:ok", userInfo: USER });

    expect(results).toHaveLength(3);
    expect(Result.isFailure(results[0]!) && results[0]!.failure.reason._tag).toBe("PrivacyDenied");
    expect(Result.isFailure(results[1]!) && results[1]!.failure.reason._tag).toBe("PrivacyDenied");
    expect(Result.isSuccess(results[2]!) && results[2]!.success).toEqual({
      name: "Ann",
      avatarUrl: "https://a/b.png",
    });

    button.remove();
    expect(buttons[0]?.destroyed).toBe(true);
    // Late native tap callbacks after remove() are ignored.
    buttons[0]?.tap({ errMsg: "getUserInfo:ok", userInfo: USER });
    expect(results).toHaveLength(3);
  });

  test("Douyin: the game's own button asks, and nobody is asked just to know", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost("douyin");
        let asked = 0;
        const setting: Record<string, boolean> = {};
        const app = host.start(CONFIG, {
          getSetting: ({ success }: HostCallbacks<object>) => success({ authSetting: setting }),
          getUserInfo: ({ success }: HostCallbacks<object>) => {
            asked++;
            success({ userInfo: USER });
          },
        });
        const profile = app.get(Profile);
        expect(yield* profile.known()).toBeUndefined();
        expect(asked).toBe(0);

        const done = yield* Deferred.make<ProfileResult>();
        profile.button(AREA, (res) => Deferred.doneUnsafe(done, Exit.succeed(res))).press();
        const pressed = yield* Deferred.await(done);
        expect(Result.isSuccess(pressed) && pressed.success).toEqual({
          name: "Ann",
          avatarUrl: "https://a/b.png",
        });

        setting["scope.userInfo"] = true;
        expect(yield* profile.known()).toEqual({ name: "Ann", avatarUrl: "https://a/b.png" });
      }),
    );
  });

  test("Douyin: concurrent press() is serialized to one request, and remove() cancels in-flight & drops late results", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = fakeHost("douyin");
        const pending: HostCallbacks<object>[] = [];
        const app = host.start(CONFIG, {
          getUserInfo: (callbacks: HostCallbacks<object>) => {
            pending.push(callbacks);
          },
        });
        const profile = app.get(Profile);
        const results: ProfileResult[] = [];
        const button = profile.button(AREA, (res) => results.push(res));

        // Double-pressing while in-flight issues only one host request.
        button.press();
        button.press();
        expect(pending).toHaveLength(1);

        // Removing the button cancels the in-flight request and ignores late host callbacks.
        button.remove();
        pending[0]!.success({ userInfo: USER });
        yield* settle();
        expect(results).toEqual([]);

        // Pressing after remove() does nothing.
        button.press();
        expect(pending).toHaveLength(1);

        // A new live button completes and can be pressed again afterwards.
        const liveResults: ProfileResult[] = [];
        const live = profile.button(AREA, (res) => liveResults.push(res));
        live.press();
        live.press();
        expect(pending).toHaveLength(2);
        pending[1]!.success({ userInfo: USER });
        yield* settle();
        expect(liveResults).toHaveLength(1);
        live.press();
        expect(pending).toHaveLength(3);
        live.remove();
      }),
    );
  });
});

test("WeChat only knows that the share sheet opened", async () => {
  await runTest(
    Effect.gen(function* () {
      const host = fakeHost("wechat");
      const share = host.start().get(Share);
      expect(yield* share.share({ title: "Hi", imageUrl: "card.png" })).toBe("opened");
      expect(host.state.requests).toEqual([{ title: "Hi", imageUrl: "card.png", query: "" }]);
    }),
  );
});

test("WeChat payments are unavailable on iOS", async () => {
  await runTest(
    Effect.gen(function* () {
      const host = fakeHost("wechat");
      host.refuse(701001);
      const err = yield* failReasonOf(host.start().get(Payment).pay({ orderId: "a", quantity: 1 }));
      expect(err.reason).toMatchObject({ _tag: "Unavailable", hostCode: 701001 });
    }),
  );
});

test("Douyin tells a finished share from a cancelled one", async () => {
  await runTest(
    Effect.gen(function* () {
      const host = fakeHost("douyin");
      const share = host.start({ shareTemplateId: "t1" }).get(Share);
      expect(yield* share.share({ title: "Hi" })).toBe("shared");
      expect(host.state.requests[0]).toMatchObject({ title: "Hi", templateId: "t1" });
      host.refuse(undefined, "shareAppMessage:fail cancel");
      const err = yield* failReasonOf(share.share({}));
      expect(err.reason._tag).toBe("Cancelled");
    }),
  );
});

test("on Douyin a player who is not signed in is denied a login but has an anonymous code", async () => {
  await runTest(
    Effect.gen(function* () {
      const host = fakeHost("douyin");
      const app = host.start();
      host.succeed({ code: "", anonymousCode: "device", isLogin: false });
      const err = yield* failReasonOf(app.get(Login).login({ ask: false }));
      expect(err.reason._tag).toBe("Denied");
      expect(host.state.requests[0]).toMatchObject({ force: false });
      expect(yield* app.get(DouyinServices).anonymousLogin()).toEqual({ code: "device" });
    }),
  );
});

describe("fake services plugin & Effect test Layer", () => {
  test("the game's privacy dialog can be tried without a host", async () => {
    await runTest(
      Effect.gen(function* () {
        const app = buildTestApp(createApp().use(fakeServices({ asksPrivacy: true })));
        app.get(Privacy).setPrompt((request) => request.answer(false));
        const err = yield* failReasonOf(app.get(Leaderboard).submit("depth", 1));
        expect(err.reason._tag).toBe("PrivacyDenied");
      }),
    );
  });

  test("fakeServices plugin chooses each outcome and records calls", async () => {
    await runTest(
      Effect.gen(function* () {
        const fake = fakeServices({ without: [Payment] });
        const app = buildTestApp(createApp().use(fake));
        expect(app.tryGet(Payment)).toBeUndefined();
        const ads = app.get(RewardedAd);
        expect(yield* ads.show("revive")).toBe("completed");
        fake.outcomes.rewardedAd = "closed-early";
        expect(yield* ads.show("revive")).toBe("closed-early");
        fake.outcomes.login = Effect.fail(new LoginError({ reason: new DeniedReason({}) }));
        const err = yield* failReasonOf(app.get(Login).login());
        expect(err.reason._tag).toBe("Denied");
        expect(fake.calls.map((c) => c.type)).toEqual(["rewardedAd", "rewardedAd", "login"]);
      }),
    );
  });

  test("fakeServicesLayer works directly with Effect.provide and TestClock timeouts", async () => {
    await runTest(
      Effect.gen(function* () {
        const control = yield* FakeServicesControl;
        const login = yield* Login;
        const ads = yield* RewardedAd;

        expect(yield* login.login()).toEqual({ code: "fake-code" });

        // Effect.never outcome times out deterministically under TestClock.
        control.outcomes.rewardedAd = Effect.never;
        const fiber = yield* ads.show("revive").pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const err = Cause.findErrorOption(exit.cause);
          expect(err._tag).toBe("Some");
          if (err._tag === "Some") {
            expect(err.value.reason).toMatchObject({ _tag: "TimedOut", timeoutMs: 5000 });
          }
        }
      }),
      fakeServicesLayer({ timeout: "5 seconds" }),
    );
  });

  test("R-5: FakeServices covers all 15 platform contracts (including WechatServices & DouyinServices) and rewinds state atomically on timeline seek", async () => {
    await runTest(
      Effect.gen(function* () {
        let recNow = 1_000;
        const fake = fakeServices({
          asksPrivacy: true,
          entry: { from: "other", query: { boot: "1" } },
          wechat: { now: () => recNow },
        });
        const app = buildTestApp(createApp({ rollback: true }).use(fake));

        // 1. Verify all 15 Context.Services are provided.
        const all15: readonly Context.Key<any, any>[] = [
          Login,
          Privacy,
          Share,
          Entry,
          Profile,
          RewardedAd,
          InterstitialAd,
          Payment,
          Leaderboard,
          Vibration,
          Analytics,
          Updates,
          CrashReporter,
          WechatServices,
          DouyinServices,
        ];
        expect(all15).toHaveLength(15);
        for (const svc of all15) {
          expect(app.get(svc)).toBeDefined();
        }

        const login = app.get(Login);
        const privacy = app.get(Privacy);
        const entry = app.get(Entry);
        const profile = app.get(Profile);
        const rewarded = app.get(RewardedAd);
        const updates = app.get(Updates);
        const wechat = app.get(WechatServices);
        const douyin = app.get(DouyinServices);

        let agreeNextPrivacy = true;
        privacy.setPrompt((req: PrivacyRequest) => req.answer(agreeNextPrivacy));

        // Advance to step 10, preload "bonus" ad, capture checkpoint at step 10.
        app.stepN(10);
        rewarded.preload("bonus");
        app.get(Analytics).track("level_start", { step: 10 });
        expect(rewarded.state("bonus")).toBe("ready");
        expect(rewarded.state("revive")).toBe("none");
        expect(yield* privacy.status()).toBe("undecided");
        expect(yield* profile.known()).toBeUndefined();
        const snap10 = app.sandbox.captureAll();
        const worldSnap10 = app.world.snapshot();

        // Advance to step 30 and exercise login, privacy, profile, rewarded ad, entry, updates, WeChat (recorder/posterTopic/arena), and Douyin.
        app.stepN(20);
        expect(app.stepIndex).toBe(30);

        expect(yield* login.login()).toEqual({ code: "fake-code" });
        expect(yield* privacy.ensure("friends")).toBe("granted");
        expect(yield* privacy.status()).toBe("granted");

        const profDone = yield* Deferred.make<ProfileResult>();
        fake.outcomes.profile = { name: "Step30Hero", avatarUrl: "https://example/hero.png" };
        profile
          .button({ x: 0, y: 0, width: 100, height: 40 }, (res) =>
            Deferred.doneUnsafe(profDone, Exit.succeed(res)),
          )
          .press();
        yield* Deferred.await(profDone);
        expect(yield* profile.known()).toEqual({
          name: "Step30Hero",
          avatarUrl: "https://example/hero.png",
        });

        rewarded.preload("revive");
        fake.setAdState("bonus", "none");
        expect(yield* rewarded.show("revive")).toBe("completed");
        fake.enter({ from: "sidebar", query: { reward: "daily" } });
        fake.finishUpdate();
        expect(updates.ready).toBe(true);

        // WeChat recorder, posterTopic, and arena at step 30.
        yield* wechat.recorder.start();
        recNow = 6_000;
        fake.emitRecorderTimeUpdate(5_000);
        const clipInfo = yield* wechat.recorder.stop();
        expect(clipInfo.hasHighlight).toBe(true);
        expect(wechat.recorder.state()).toBe("stopped");
        expect(yield* wechat.posterTopic.open({ fallbackTitle: "Win" })).toEqual({
          mode: "photoTopic",
        });
        yield* wechat.arena.reportFinalScore({ scoreKey: "endless", score: 8_800 });

        // Douyin services at step 30.
        expect(yield* douyin.anonymousLogin()).toEqual({ code: "fake-anon-code" });
        expect(yield* douyin.hasSidebar()).toBe(true);
        yield* douyin.openSidebar();
        yield* douyin.submitRank(8_800);
        yield* douyin.showRank({ period: "week", title: "Weekly" });

        expect(fake.calls.length).toBeGreaterThan(5);

        // Rewind timeline from step 30 back to step 10!
        app.world.restore(worldSnap10);
        app.sandbox.restoreAll(snap10);
        app.notifyTimelineSeek(10 - 30);

        expect(app.stepIndex).toBe(10);
        expect(rewarded.state("bonus")).toBe("ready");
        expect(rewarded.state("revive")).toBe("none");
        expect(yield* profile.known()).toBeUndefined();
        expect(yield* privacy.status()).toBe("undecided");
        expect(entry.current).toEqual({ from: "other", query: { boot: "1" } });
        expect(updates.ready).toBe(false);
        expect(wechat.recorder.state()).toBe("idle");
        expect(wechat.recorder.hasHighlight()).toBe(false);
        expect(fake.calls).toEqual([{ type: "track", event: "level_start", data: { step: 10 } }]);

        // Step 30's arena final-score ticket was rolled back, so openChallenge without final score fails with InvalidState.
        const arenaErr = yield* failReasonOf(
          wechat.arena.openChallenge({ scoreKey: "endless", allowShareFallback: false }),
        );
        expect(arenaErr.reason._tag).toBe("InvalidState");

        // And privacy can even take a different branch (refuse) after rewinding to step 10!
        agreeNextPrivacy = false;
        const privErr = yield* failReasonOf(privacy.ensure("friends"));
        expect(privErr.reason._tag).toBe("PrivacyDenied");
      }),
    );
  });

  test("in-flight Profile.button().press(), DouyinServices.submitRank, and Leaderboard.submit across restore() never pollute restored state", async () => {
    await runTest(
      Effect.gen(function* () {
        const fake = fakeServices({ asksPrivacy: true });
        const app = yield* buildApp(createApp({ rollback: true }).use(fake));

        const profile = app.get(Profile);
        const douyin = app.get(DouyinServices);
        const leaderboard = app.get(Leaderboard);

        yield* douyin.submitRank(100);
        fake.calls.length = 0;
        const snap10 = app.sandbox.captureAll();

        // 1. Start Profile.button().press() backed by an in-flight Effect; verify timelineEpoch interrupts it on App
        //    AND even an uninterruptible completion after restore() never mutates knownProfile or fires done().
        let profileInterrupted = false;
        const profileGate = yield* Deferred.make<PlayerProfile, never>();
        fake.outcomes.profile = Deferred.await(profileGate).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              profileInterrupted = true;
            }),
          ),
        );
        const doneCalls: ProfileResult[] = [];
        const btn = profile.button({ x: 0, y: 0, width: 80, height: 32 }, (res) => {
          doneCalls.push(res);
        });
        btn.press();

        // 2. Start DouyinServices.submitRank(9999) and Leaderboard.submit("high", 777) before restore().
        const rankGate = yield* Deferred.make<void, never>();
        fake.outcomes.douyinSubmitRank = Deferred.await(rankGate);
        const rankFiber = yield* Effect.forkChild(douyin.submitRank(9_999));

        const privacyGate = yield* Deferred.make<void, never>();
        const privacy = app.get(Privacy);
        privacy.setPrompt((req) => {
          void Effect.runFork(
            Deferred.await(privacyGate).pipe(Effect.andThen(Effect.sync(() => req.answer(true)))),
          );
        });
        const lbFiber = yield* Effect.forkChild(Effect.result(leaderboard.submit("high", 777)));

        // Let fibers suspend on their gates before rewinding.
        yield* Effect.yieldNow;

        // Rewind timeline & restore sandbox!
        app.notifyTimelineSeek(-20);
        app.sandbox.restoreAll(snap10);
        yield* Effect.yieldNow;

        expect(profileInterrupted).toBe(true);

        // Also start an uninterruptible press() right before a direct restoreAll() to verify restoreEpoch guard too!
        const lateGate = yield* Deferred.make<PlayerProfile, never>();
        fake.outcomes.profile = Effect.uninterruptible(Deferred.await(lateGate));
        btn.press();
        yield* Effect.yieldNow;
        app.sandbox.restoreAll(snap10);

        // Now fulfill all stale in-flight gates AFTER restoreAll!
        yield* Deferred.succeed(profileGate, { name: "StaleBranchA", avatarUrl: "a.png" });
        yield* Deferred.succeed(lateGate, { name: "LateUninterruptible", avatarUrl: "b.png" });
        yield* Deferred.succeed(rankGate, undefined);
        yield* Deferred.succeed(privacyGate, undefined);

        yield* Fiber.await(rankFiber);
        yield* Fiber.await(lbFiber);
        yield* Effect.yieldNow;

        expect(doneCalls).toEqual([]);
        expect(yield* profile.known()).toBeUndefined();
        expect(
          (fake.inspect() as { readonly douyin: { readonly lastRankScore?: number } }).douyin
            .lastRankScore,
        ).toBe(100);
        expect(fake.calls).toEqual([]);
      }),
    );
  });
});
