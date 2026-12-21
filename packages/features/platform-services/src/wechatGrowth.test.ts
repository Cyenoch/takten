import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";

import { FakeServicesControl, fakeServices, fakeServicesLayer } from "./fake";
import {
  CancelledReason,
  Entry,
  Leaderboard,
  Login,
  Share,
  WechatPosterTopicError,
  WechatServices,
  type LeaderboardCanvasEvent,
  type WechatArenaChallengeLaunch,
  type WechatRecorderState,
} from "./index";
import type { HostCallbacks, HostEntry } from "./minigame/host";
import {
  resolveWechatRecorderProfile,
  wechatServices,
  type WechatServicesApi,
  type WechatServicesConfig,
  type WxGameRecorder,
  type WxGameRecorderEvent,
  type WxGameRecorderListener,
  type WxGameRecorderStartOptions,
  type WxOpenPhotoTopicViewOptions,
  type WxOperateGameRecorderVideoOptions,
  type WxRankManager,
  type WxRankManagerChallengeStartEvent,
  type WxRankManagerCreateChallengeOptions,
  type WxRankManagerScoreOptions,
  type WxRecorderDeviceInfo,
} from "./wechat";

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

function createMockRecorderHost(
  options: {
    readonly device?: WxRecorderDeviceInfo;
    readonly frameSupported?: boolean;
    readonly soundSupported?: boolean;
    readonly hasOperateVideo?: boolean;
  } = {},
) {
  const starts: WxGameRecorderStartOptions[] = [];
  const shares: WxOperateGameRecorderVideoOptions[] = [];
  const listeners = new Map<WxGameRecorderEvent, Set<WxGameRecorderListener>>();
  const hideListeners = new Set<() => void>();
  const showListeners = new Set<(entry: HostEntry | undefined) => void>();
  const memoryListeners = new Set<(event?: { readonly level?: number }) => void>();
  const ops: string[] = [];

  const wxRecorder: WxGameRecorder = {
    isFrameSupported: () => options.frameSupported ?? true,
    isSoundSupported: () => options.soundSupported ?? true,
    start(opts) {
      ops.push("start");
      starts.push(opts ?? {});
    },
    pause() {
      ops.push("pause");
    },
    resume() {
      ops.push("resume");
    },
    stop() {
      ops.push("stop");
    },
    abort() {
      ops.push("abort");
    },
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
  };

  let operateAnswer: (opts: WxOperateGameRecorderVideoOptions) => void = ({ success }) =>
    success(undefined);

  const api: WechatServicesApi = {
    getDeviceInfo: () => options.device ?? { platform: "ios", benchmarkLevel: 35 },
    getGameRecorder: () => wxRecorder,
    ...(options.hasOperateVideo !== false && {
      operateGameRecorderVideo: (opts) => {
        shares.push(opts);
        operateAnswer(opts);
      },
    }),
    onHide: (l) => void hideListeners.add(l),
    offHide: (l) => void hideListeners.delete(l),
    onShow: (l) => void showListeners.add(l),
    offShow: (l) => void showListeners.delete(l),
    onMemoryWarning: (l) => void memoryListeners.add(l),
    offMemoryWarning: (l) => void memoryListeners.delete(l),
  };

  return {
    api,
    ops,
    starts,
    shares,
    listeners,
    hideListeners,
    memoryListeners,
    setOperateAnswer(next: typeof operateAnswer) {
      operateAnswer = next;
    },
    emit(event: WxGameRecorderEvent, payload?: Record<string, unknown>) {
      for (const l of listeners.get(event) ?? []) l(payload);
    },
    hide() {
      for (const l of hideListeners) l();
    },
    show() {
      for (const l of showListeners) l(undefined);
    },
    memoryWarning() {
      for (const l of memoryListeners) l({ level: 15 });
    },
    start(config: WechatServicesConfig = {}) {
      const scope = Effect.runSync(Scope.make());
      const app = buildTestApp(createApp().use(wechatServices(config, api)), scope);
      return {
        app,
        recorder: app.get(WechatServices).recorder,
        dispose: () => Effect.runSync(Scope.close(scope, Exit.void)),
      };
    },
  };
}

describe("WechatServices.recorder", () => {
  test("device tier matrix enables high/medium tiers and auto-disables low-end Android devices", async () => {
    expect(resolveWechatRecorderProfile({ platform: "ios", benchmarkLevel: 32 }).tier).toBe("high");
    expect(resolveWechatRecorderProfile({ platform: "ios", benchmarkLevel: -1 }).tier).toBe("high");
    expect(resolveWechatRecorderProfile({ platform: "android", benchmarkLevel: 20 }).tier).toBe(
      "medium",
    );
    expect(resolveWechatRecorderProfile({ platform: "android", benchmarkLevel: 12 }).tier).toBe(
      "disabled",
    );
    expect(resolveWechatRecorderProfile({ platform: "android", benchmarkLevel: -1 }).tier).toBe(
      "disabled",
    );

    await runTest(
      Effect.gen(function* () {
        const lowEnd = createMockRecorderHost({
          device: { platform: "android", benchmarkLevel: 10 },
        });
        const { recorder } = lowEnd.start();
        expect(recorder.profile.tier).toBe("disabled");
        expect(recorder.isSupported()).toBe(false);
        const err = yield* failReasonOf(recorder.start());
        expect(err.reason._tag).toBe("Unavailable");
        expect(lowEnd.starts).toHaveLength(0);
      }),
    );
  });

  test("state machine tracks active time across pause/resume, guards re-entry, locks highlight, and invokes share editor synchronously", async () => {
    await runTest(
      Effect.gen(function* () {
        let nowMs = 1_000;
        const host = createMockRecorderHost({
          device: { platform: "ios", benchmarkLevel: 35 },
          soundSupported: true,
        });
        const { recorder, dispose } = host.start({ recorder: { now: () => nowMs } });
        const states: WechatRecorderState[] = [];
        recorder.onState((s) => states.push(s));

        // Start on iOS unmuted -> hookBgm = true.
        yield* recorder.start();
        expect(host.starts[0]).toEqual({
          fps: 24,
          bitrate: 1800,
          gop: 24,
          duration: 150,
          hookBgm: true,
        });

        // Re-entering start while recording is rejected with InvalidState (prevents host 22143/22153).
        const dup = yield* failReasonOf(recorder.start());
        expect(dup.reason._tag).toBe("InvalidState");

        // Advance 2s, pause for 10s, resume for 2s -> activeRecMs excludes paused duration.
        nowMs += 2_000;
        yield* recorder.pause();
        expect(recorder.activeRecMs()).toBe(2_000);
        nowMs += 10_000;
        expect(recorder.activeRecMs()).toBe(2_000);
        yield* recorder.resume();
        nowMs += 2_000;
        expect(recorder.activeRecMs()).toBe(4_000);

        // Native timeUpdate calibrates authoritative duration.
        host.emit("timeUpdate", { currentTime: 4_500 });
        expect(recorder.activeRecMs()).toBe(4_500);

        // Stop locks highlight clip.
        const clipInfo = yield* recorder.stop();
        expect(clipInfo).toEqual({ durationMs: 4_500, hasHighlight: true, usedHookBgm: true });
        expect(recorder.hasHighlight()).toBe(true);

        // Open share editor runs synchronously on fiber start; hookBgm=true omits local bgm override.
        let calledSync = false;
        host.setOperateAnswer((opts) => {
          calledSync = true;
          opts.success(undefined);
        });
        yield* recorder.openShareEditor({
          title: "Highlight",
          query: { hero: "egg" },
          timeRange: [[0, 4_500]],
          bgm: "assets/bgm.mp3",
        });
        expect(calledSync).toBe(true);
        expect(host.shares[0]).toMatchObject({
          title: "Highlight",
          query: "hero=egg",
          timeRange: [[0, 4_500]],
          audioMix: false,
        });
        expect(host.shares[0]!.bgm).toBeUndefined();
        expect(states).toEqual(["recording", "paused", "recording", "stopped"]);

        // Starting while muted disables hookBgm so local bgm is attached on share.
        recorder.clearClip();
        yield* recorder.start({ muted: true });
        expect(host.starts[1]!.hookBgm).toBe(false);
        nowMs += 4_000;
        yield* recorder.stop();
        yield* recorder.openShareEditor({
          title: "Muted Highlight",
          timeRange: [[0, 4_000]],
          bgm: "assets/boss.mp3",
        });
        expect(host.shares[1]!.bgm).toBe("assets/boss.mp3");

        dispose();
        expect(host.hideListeners.size).toBe(0);
        expect(host.memoryListeners.size).toBe(0);
      }),
    );
  });

  test("onHide auto-pauses, frameBudget breaks current run until clearClip, and memoryWarning breaks the session", async () => {
    await runTest(
      Effect.gen(function* () {
        const host = createMockRecorderHost({
          device: { platform: "android", benchmarkLevel: 24 },
        });
        const { recorder } = host.start();

        // Learn baseline (~16ms) before recording.
        for (let i = 0; i < 10; i++) recorder.reportFrameTime(16);
        yield* recorder.start();

        // Going to background pauses recording and blocks resume until foregrounded.
        host.hide();
        expect(recorder.state()).toBe("paused");
        expect((yield* failReasonOf(recorder.resume())).reason._tag).toBe("Unavailable");
        host.show();

        // Start again and exceed frame-time budget -> trips per-run circuit breaker.
        recorder.clearClip();
        yield* recorder.start();
        for (let i = 0; i < 30; i++) recorder.reportFrameTime(23);
        expect(recorder.state()).toBe("aborted");
        expect(recorder.isSupported()).toBe(false);
        expect((yield* failReasonOf(recorder.start())).reason._tag).toBe("Unavailable");

        // clearClip resets the per-run frameBudget breaker.
        recorder.clearClip();
        expect(recorder.isSupported()).toBe(true);
        yield* recorder.start();

        // Host memoryWarning trips a permanent session breaker that clearClip cannot clear.
        host.memoryWarning();
        expect(recorder.state()).toBe("aborted");
        expect(recorder.isSupported()).toBe(false);
        recorder.clearClip();
        expect(recorder.isSupported()).toBe(false);
        expect((yield* failReasonOf(recorder.start())).reason._tag).toBe("Unavailable");
      }),
    );
  });

  test("rollingReset transitions directly to idle even when native abort() synchronously emits abort", async () => {
    await runTest(
      Effect.gen(function* () {
        const listeners = new Map<WxGameRecorderEvent, Set<WxGameRecorderListener>>();
        const wxRecorder: WxGameRecorder = {
          isFrameSupported: () => true,
          start() {},
          pause() {},
          resume() {},
          stop() {},
          abort() {
            for (const l of listeners.get("abort") ?? []) l();
          },
          on(event, listener) {
            let set = listeners.get(event);
            if (!set) {
              set = new Set();
              listeners.set(event, set);
            }
            set.add(listener);
          },
          off(event, listener) {
            listeners.get(event)?.delete(listener);
          },
        };
        const api: WechatServicesApi = {
          getDeviceInfo: () => ({ platform: "ios", benchmarkLevel: 35 }),
          getGameRecorder: () => wxRecorder,
        };
        const recorder = buildTestApp(createApp().use(wechatServices({}, api))).get(
          WechatServices,
        ).recorder;
        const states: WechatRecorderState[] = [];
        recorder.onState((s) => states.push(s));

        yield* recorder.start();
        recorder.rollingReset();
        expect(recorder.state()).toBe("idle");
        expect(states).toEqual(["recording", "idle"]);
      }),
    );
  });

  test("invokes native wxRecorder methods before stateListeners, emits no phantom states on throw, and rejects re-entrancy", async () => {
    await runTest(
      Effect.gen(function* () {
        const events: string[] = [];
        let reentrantResult: string | undefined;
        let recorderRef: ReturnType<typeof createMockRecorderHost>["start"] extends (
          ...a: any[]
        ) => infer R
          ? R extends { recorder: infer Rec }
            ? Rec
            : never
          : never;

        let failOn: "start" | "pause" | "resume" | "stop" | undefined;
        let tryReentrantOnStart = false;

        const wxRecorder: WxGameRecorder = {
          isFrameSupported: () => true,
          start() {
            events.push("native:start");
            if (tryReentrantOnStart) {
              tryReentrantOnStart = false;
              const exit = Effect.runSyncExit(recorderRef.pause());
              reentrantResult = Exit.isFailure(exit)
                ? Cause.squash(exit.cause) instanceof Error
                  ? (Cause.squash(exit.cause) as { reason?: { _tag?: string } }).reason?._tag
                  : undefined
                : "ok";
            }
            if (failOn === "start") throw new Error("start boom");
          },
          pause() {
            events.push("native:pause");
            if (failOn === "pause") throw new Error("pause boom");
          },
          resume() {
            events.push("native:resume");
            if (failOn === "resume") throw new Error("resume boom");
          },
          stop() {
            events.push("native:stop");
            if (failOn === "stop") throw new Error("stop boom");
          },
          abort() {
            events.push("native:abort");
          },
        };

        const api: WechatServicesApi = {
          getDeviceInfo: () => ({ platform: "ios", benchmarkLevel: 35 }),
          getGameRecorder: () => wxRecorder,
        };
        const app = buildTestApp(createApp().use(wechatServices({}, api)));
        recorderRef = app.get(WechatServices).recorder;
        recorderRef.onState((next) => events.push(`state:${next}`));

        // 1. Native methods run strictly before stateListeners; re-entrancy during start() is rejected.
        tryReentrantOnStart = true;
        yield* recorderRef.start();
        expect(reentrantResult).toBe("InvalidState");
        yield* recorderRef.pause();
        yield* recorderRef.resume();
        yield* recorderRef.stop();
        expect(events).toEqual([
          "native:start",
          "state:recording",
          "native:pause",
          "state:paused",
          "native:resume",
          "state:recording",
          "native:stop",
          "state:stopped",
        ]);

        // 2. Throwing native start() emits NO phantom "recording" before "aborted".
        events.length = 0;
        recorderRef.clearClip();
        events.length = 0;
        failOn = "start";
        expect((yield* failReasonOf(recorderRef.start())).reason._tag).toBe("HostFailure");
        expect(events).toEqual(["native:start", "state:aborted"]);
        expect(recorderRef.state()).toBe("aborted");

        // 3. Throwing native pause() emits NO phantom "paused" before "aborted".
        failOn = undefined;
        recorderRef.clearClip();
        yield* recorderRef.start();
        events.length = 0;
        failOn = "pause";
        expect((yield* failReasonOf(recorderRef.pause())).reason._tag).toBe("HostFailure");
        expect(events).toEqual(["native:pause", "native:abort", "state:aborted"]);

        // 4. Throwing native resume() emits NO phantom "recording" before "aborted".
        failOn = undefined;
        recorderRef.clearClip();
        yield* recorderRef.start();
        yield* recorderRef.pause();
        events.length = 0;
        failOn = "resume";
        expect((yield* failReasonOf(recorderRef.resume())).reason._tag).toBe("HostFailure");
        expect(events).toEqual(["native:resume", "native:abort", "state:aborted"]);

        // 5. Throwing native stop() emits NO phantom "stopped" before "aborted".
        failOn = undefined;
        recorderRef.clearClip();
        yield* recorderRef.start();
        events.length = 0;
        failOn = "stop";
        expect((yield* failReasonOf(recorderRef.stop())).reason._tag).toBe("HostFailure");
        expect(events).toEqual(["native:stop", "state:aborted"]);
      }),
    );
  });
});

describe("WechatServices share menu coordination", () => {
  test("setTimelineContent and Share.setMenuContent preserve the union of wx.showShareMenu menus regardless of call order", () => {
    const shownMenus: (readonly string[])[] = [];
    const api: WechatServicesApi = {
      shareAppMessage() {},
      onShareAppMessage() {},
      offShareAppMessage() {},
      onShareTimeline() {},
      offShareTimeline() {},
      showShareMenu({ menus }) {
        shownMenus.push([...menus]);
      },
    };

    // Order A: timeline first, then menu -> must NOT clobber shareTimeline.
    const scopeA = Effect.runSync(Scope.make());
    const appA = buildTestApp(createApp().use(wechatServices({}, api)), scopeA);
    appA.get(WechatServices).setTimelineContent(() => ({ title: "Moments" }));
    appA.get(Share).setMenuContent(() => ({ title: "Friend" }));
    expect(shownMenus).toEqual([
      ["shareAppMessage", "shareTimeline"],
      ["shareAppMessage", "shareTimeline"],
    ]);
    Effect.runSync(Scope.close(scopeA, Exit.void));

    // Order B: after Scope close, menu first then timeline works cleanly with no stale state.
    shownMenus.length = 0;
    const scopeB = Effect.runSync(Scope.make());
    const appB = buildTestApp(createApp().use(wechatServices({}, api)), scopeB);
    appB.get(Share).setMenuContent(() => ({ title: "Friend" }));
    appB.get(WechatServices).setTimelineContent(() => ({ title: "Moments" }));
    expect(shownMenus).toEqual([["shareAppMessage"], ["shareAppMessage", "shareTimeline"]]);
    Effect.runSync(Scope.close(scopeB, Exit.void));
  });
});

describe("multiplexHostLifecycle safety", () => {
  test("works on frozen/non-configurable wx host objects, cleans up when offShow/offHide are absent, and recovers from throwing onShow", async () => {
    await runTest(
      Effect.gen(function* () {
        const showCallbacks: ((entry: HostEntry | undefined) => void)[] = [];
        const hideCallbacks: (() => void)[] = [];
        const frozenWx: WechatServicesApi = Object.freeze({
          getLaunchOptionsSync: () => ({ query: { from: "boot" } }),
          onShow: (cb: (entry: HostEntry | undefined) => void) => void showCallbacks.push(cb),
          onHide: (cb: () => void) => void hideCallbacks.push(cb),
          login: ({ success }: HostCallbacks<{ readonly code?: string }>) =>
            success({ code: "frozen-code" }),
        });

        const scope1 = Effect.runSync(Scope.make());
        const app1 = buildTestApp(createApp().use(wechatServices({}, frozenWx)), scope1);
        expect(yield* app1.get(Login).login()).toEqual({ code: "frozen-code" });
        const seen1: string[] = [];
        app1.get(Entry).onEnter((e) => seen1.push(e.query.from ?? ""));
        expect(showCallbacks).toHaveLength(1);
        expect(hideCallbacks).toHaveLength(1);

        // Close scope1 on a host without offShow/offHide -> internal listener must still be removed.
        Effect.runSync(Scope.close(scope1, Exit.void));
        hideCallbacks[0]!();
        showCallbacks[0]!({ query: { from: "after-dispose" } });
        expect(seen1).toEqual(["boot"]);

        // Re-subscribing with a second scope reuses the single native registration without duplicating it.
        const scope2 = Effect.runSync(Scope.make());
        const app2 = buildTestApp(createApp().use(wechatServices({}, frozenWx)), scope2);
        const seen2: string[] = [];
        app2.get(Entry).onEnter((e) => seen2.push(e.query.from ?? ""));
        expect(showCallbacks).toHaveLength(1);
        hideCallbacks[0]!();
        showCallbacks[0]!({ query: { from: "scope2" } });
        expect(seen2).toEqual(["boot", "scope2"]);
        Effect.runSync(Scope.close(scope2, Exit.void));

        // Synchronous throw in native onShow does not poison subsequent subscriptions.
        let failFirst = true;
        let registered: ((entry: HostEntry | undefined) => void) | undefined;
        const flakyWx: WechatServicesApi = {
          getLaunchOptionsSync: () => ({ query: {} }),
          onShow(cb) {
            if (failFirst) {
              failFirst = false;
              throw new Error("transient host onShow failure");
            }
            registered = cb;
          },
          offShow() {
            registered = undefined;
          },
        };
        expect(() => buildTestApp(createApp().use(wechatServices({}, flakyWx)))).toThrow(
          "transient host onShow failure",
        );
        const recovered = buildTestApp(createApp().use(wechatServices({}, flakyWx)));
        expect(registered).toBeDefined();
        expect(recovered.get(Entry).current.query).toEqual({});
      }),
    );
  });
});

describe("WechatServices.posterTopic", () => {
  test("opens native photo topic when supported, does not degrade on user cancel, and degrades explicitly on native error or old base library", async () => {
    await runTest(
      Effect.gen(function* () {
        const topicCalls: WxOpenPhotoTopicViewOptions[] = [];
        const shareCalls: { title?: string; imageUrl?: string; query: string }[] = [];
        let answer: (opts: WxOpenPhotoTopicViewOptions) => void = ({ success }) =>
          success(undefined);

        const modernApi: WechatServicesApi = {
          openPhotoTopicView: (opts) => {
            topicCalls.push(opts);
            answer(opts);
          },
          shareAppMessage: (card) => void shareCalls.push(card),
        };
        const modern = buildTestApp(createApp().use(wechatServices({}, modernApi))).get(
          WechatServices,
        ).posterTopic;

        expect(modern.isAvailable()).toBe(true);
        expect(modern.supportsNative()).toBe(true);
        expect(
          yield* modern.open({
            query: { topicId: "chaos", score: "42000" },
            extraData: { halfscreen: true },
            fallbackTitle: "Battle Report",
            fallbackImageUrl: "wxfile://tmp/poster.jpg",
          }),
        ).toEqual({ mode: "photoTopic" });
        expect(topicCalls[0]).toMatchObject({
          queryString: "topicId=chaos&score=42000",
          extraData: { halfscreen: true },
        });
        expect(shareCalls).toHaveLength(0);

        // Player cancellation fails with Cancelled and does NOT trigger share fallback.
        answer = ({ fail }) => fail({ errMsg: "openPhotoTopicView:fail cancel" });
        const cancelled = yield* failReasonOf(
          modern.open({
            fallbackTitle: "Battle Report",
            fallbackImageUrl: "wxfile://tmp/poster.jpg",
          }),
        );
        expect(cancelled.reason._tag).toBe("Cancelled");
        expect(shareCalls).toHaveLength(0);

        // Non-cancel native failure explicitly degrades to shareFallback with reason "nativeFailed".
        answer = ({ fail }) => fail({ errCode: 500, errMsg: "openPhotoTopicView:fail system err" });
        const degraded = yield* modern.open({
          query: { topicId: "chaos" },
          fallbackTitle: "Battle Report",
          fallbackImageUrl: "wxfile://tmp/poster.jpg",
        });
        expect(degraded).toEqual({
          mode: "shareFallback",
          reason: "nativeFailed",
          imageUrl: "wxfile://tmp/poster.jpg",
        });
        expect(shareCalls[0]).toEqual({
          title: "Battle Report",
          imageUrl: "wxfile://tmp/poster.jpg",
          query: "topicId=chaos",
        });

        // Old base library lacking wx.openPhotoTopicView degrades explicitly with reason "unsupported".
        const legacyShares: { title?: string; imageUrl?: string; query: string }[] = [];
        const legacyApi: WechatServicesApi = {
          shareAppMessage: (card) => void legacyShares.push(card),
        };
        const legacy = buildTestApp(createApp().use(wechatServices({}, legacyApi))).get(
          WechatServices,
        ).posterTopic;
        expect(legacy.isAvailable()).toBe(true);
        expect(legacy.supportsNative()).toBe(false);
        expect(
          yield* legacy.open({
            query: { topicId: "chaos" },
            fallbackTitle: "Legacy Battle Report",
            fallbackImageUrl: "wxfile://tmp/legacy.jpg",
          }),
        ).toEqual({
          mode: "shareFallback",
          reason: "unsupported",
          imageUrl: "wxfile://tmp/legacy.jpg",
        });
        expect(legacyShares[0]).toEqual({
          title: "Legacy Battle Report",
          imageUrl: "wxfile://tmp/legacy.jpg",
          query: "topicId=chaos",
        });

        // Disabling fallback on old base library fails with Unavailable.
        const noFallback = yield* failReasonOf(legacy.open({ allowShareFallback: false }));
        expect(noFallback.reason._tag).toBe("Unavailable");
      }),
    );
  });
});

describe("WechatServices.arena", () => {
  test("native RankManager enforces wx.login gate, strict one-to-one finalScore->openChallenge ticket, abort, and challenge launch events", async () => {
    await runTest(
      Effect.gen(function* () {
        let loginCount = 0;
        const middles: WxRankManagerScoreOptions[] = [];
        const updates: WxRankManagerScoreOptions[] = [];
        const challenges: WxRankManagerCreateChallengeOptions[] = [];
        const startListeners = new Set<(event: WxRankManagerChallengeStartEvent) => void>();
        let aborted = 0;

        const rankManager: WxRankManager = {
          middleUpdate(opts) {
            middles.push(opts);
            opts.success(undefined);
          },
          update(opts) {
            updates.push(opts);
            opts.success(undefined);
          },
          createChallenge(opts) {
            challenges.push(opts);
            opts.success(undefined);
          },
          onChallengeStart: (l) => void startListeners.add(l),
          offChallengeStart: (l) => void startListeners.delete(l),
          abort: () => void aborted++,
        };

        const api: WechatServicesApi = {
          getRankManager: () => rankManager,
          login: ({ success }: HostCallbacks<{ readonly code?: string }>) => {
            loginCount++;
            success({ code: "arena-login-code" });
          },
        };
        const scope = Effect.runSync(Scope.make());
        const arena = buildTestApp(
          createApp().use(wechatServices({ arena: { scoreKeys: ["daily", "open"] } }, api)),
          scope,
        ).get(WechatServices).arena;

        expect(arena.nativeSupported).toBe(true);

        // Opening challenge before reportFinalScore fails with InvalidState.
        expect(
          (yield* failReasonOf(arena.openChallenge({ scoreKey: "daily", subScoreKey: 12 }))).reason
            ._tag,
        ).toBe("InvalidState");

        // Middle + final score share a single cached wx.login().
        yield* arena.reportMiddleScore({ scoreKey: "daily", score: 1200.9, subScoreKey: 12 });
        yield* arena.reportFinalScore({ scoreKey: "daily", score: 5400, subScoreKey: 12 });
        expect(loginCount).toBe(1);
        expect(middles[0]).toMatchObject({ scoreKey: "daily", score: 1200, subScoreKey: 12 });
        expect(updates[0]).toMatchObject({ scoreKey: "daily", score: 5400, subScoreKey: 12 });

        // Mismatched key is rejected.
        expect((yield* failReasonOf(arena.openChallenge({ scoreKey: "open" }))).reason._tag).toBe(
          "InvalidState",
        );

        // Matching openChallenge succeeds once and consumes the ticket (second call fails).
        expect(
          yield* arena.openChallenge({ scoreKey: "daily", subScoreKey: 12, title: "Challenge" }),
        ).toEqual({ mode: "rankManager" });
        expect(challenges).toHaveLength(1);
        expect(
          (yield* failReasonOf(arena.openChallenge({ scoreKey: "daily", subScoreKey: 12 }))).reason
            ._tag,
        ).toBe("InvalidState");

        // abortChallenge invalidates a fresh ticket and notifies native RankManager.
        yield* arena.reportFinalScore({ scoreKey: "daily", score: 6000, subScoreKey: 12 });
        arena.abortChallenge();
        expect(aborted).toBe(1);
        expect(
          (yield* failReasonOf(arena.openChallenge({ scoreKey: "daily", subScoreKey: 12 }))).reason
            ._tag,
        ).toBe("InvalidState");

        // Incoming native challenge queued before listener subscribes is delivered on subscribe.
        for (const l of startListeners) l({ scoreKey: "ignored_key", subScoreKey: 1 });
        for (const l of startListeners) l({ scoreKey: "daily", subScoreKey: "20260320" });
        const launches: WechatArenaChallengeLaunch[] = [];
        arena.onChallengeStart((launch) => launches.push(launch));
        expect(launches).toEqual([
          { scoreKey: "daily", subScoreKey: 20260320, source: "wx_rank_manager" },
        ]);

        Effect.runSync(Scope.close(scope, Exit.void));
        expect(startListeners.size).toBe(0);
      }),
    );
  });

  test("legacy clients without RankManager degrade openChallenge to share card and parse fallback query launches", async () => {
    await runTest(
      Effect.gen(function* () {
        const shares: { title?: string; imageUrl?: string; query: string }[] = [];
        let showListener: ((entry: HostEntry | undefined) => void) | undefined;
        const api: WechatServicesApi = {
          shareAppMessage: (card) => void shares.push(card),
          getLaunchOptionsSync: () => ({
            query: { mode: "daily", subKey: "99", targetScore: "8800" },
          }),
          onShow: (l) => void (showListener = l),
          offShow: () => void (showListener = undefined),
        };
        const arena = buildTestApp(createApp().use(wechatServices({}, api))).get(
          WechatServices,
        ).arena;

        expect(arena.nativeSupported).toBe(false);
        expect(
          (yield* failReasonOf(arena.reportMiddleScore({ scoreKey: "daily", score: 100 }))).reason
            ._tag,
        ).toBe("Unavailable");

        // Cold-start challenge launch parsed from launch query.
        expect(arena.consumePendingChallenge()).toEqual({
          scoreKey: "daily",
          subScoreKey: 99,
          targetScore: 8800,
          source: "share_query_fallback",
        });
        expect(arena.consumePendingChallenge()).toBeUndefined();

        // Final score + openChallenge degrades to shareAppMessage with encoded query.
        yield* arena.reportFinalScore({ scoreKey: "daily", score: 9200, subScoreKey: 99 });
        const outcome = yield* arena.openChallenge({
          scoreKey: "daily",
          subScoreKey: 99,
          title: "Beat my 9200 score",
        });
        expect(outcome).toEqual({
          mode: "shareFallback",
          query: "mode=daily&subKey=99&targetScore=9200",
        });
        expect(shares[0]).toEqual({
          title: "Beat my 9200 score",
          query: "mode=daily&subKey=99&targetScore=9200",
        });

        // Hot re-entry via onShow fires fallback challenge launch.
        const launches: WechatArenaChallengeLaunch[] = [];
        arena.onChallengeStart((l) => launches.push(l));
        showListener?.({ query: { mode: "open", targetScore: "15000" } });
        expect(launches).toEqual([
          { scoreKey: "open", targetScore: 15000, source: "share_query_fallback" },
        ]);
      }),
    );
  });

  test("ensureLogin self-heals after TestClock timeout, cold-start onShow deduplicates, and concurrent openChallenge preserves ticket identity", async () => {
    await runTest(
      Effect.gen(function* () {
        const loginCalls: HostCallbacks<{ readonly code?: string }>[] = [];
        const createCalls: WxRankManagerCreateChallengeOptions[] = [];
        let showListener: ((entry: HostEntry | undefined) => void) | undefined;
        let hideListener: (() => void) | undefined;

        const rankManager: WxRankManager = {
          middleUpdate: ({ success }) => success(undefined),
          update: ({ success }) => success(undefined),
          createChallenge: (opts) => void createCalls.push(opts),
          onChallengeStart() {},
        };

        const api: WechatServicesApi = {
          getRankManager: () => rankManager,
          login: (cb) => void loginCalls.push(cb),
          getLaunchOptionsSync: () => ({
            query: { mode: "daily", subKey: "7", targetScore: "500" },
          }),
          onShow: (l) => void (showListener = l),
          offShow: () => void (showListener = undefined),
          onHide: (l) => void (hideListener = l),
          offHide: () => void (hideListener = undefined),
        };

        const arena = buildTestApp(
          createApp().use(wechatServices({ timeout: "5 seconds" }, api)),
        ).get(WechatServices).arena;

        // 1. Cold-start launch is not duplicated by the initial onShow before any onHide,
        //    but re-entering after onHide DOES deliver the challenge again.
        const launches: WechatArenaChallengeLaunch[] = [];
        arena.onChallengeStart((l) => launches.push(l));
        showListener?.({ query: { mode: "daily", subKey: "7", targetScore: "500" } });
        expect(launches).toHaveLength(1);
        hideListener?.();
        showListener?.({ query: { mode: "daily", subKey: "7", targetScore: "500" } });
        expect(launches).toHaveLength(2);

        // 2. First wx.login() hangs and times out -> loginWaiters resets so the next attempt self-heals.
        const firstScore = yield* arena
          .reportFinalScore({ scoreKey: "daily", score: 1000, subScoreKey: 7 })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        expect(loginCalls).toHaveLength(1);
        yield* TestClock.adjust("5 seconds");
        const timed = yield* failReasonOf(Fiber.join(firstScore));
        expect(timed.reason).toMatchObject({ _tag: "TimedOut", timeoutMs: 5000 });

        // Second attempt triggers a fresh wx.login(); stale first callback must not clobber the second attempt.
        const secondScore = yield* arena
          .reportFinalScore({ scoreKey: "daily", score: 2000, subScoreKey: 7 })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        expect(loginCalls).toHaveLength(2);
        loginCalls[0]!.fail({ errMsg: "stale failure" });
        loginCalls[1]!.success({ code: "fresh-code" });
        yield* Fiber.join(secondScore);

        // 3. Concurrent reportFinalScore + 2nd openChallenge is not clobbered when 1st openChallenge settles.
        const challenge1 = yield* arena
          .openChallenge({ scoreKey: "daily", subScoreKey: 7 })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        expect(createCalls).toHaveLength(1);

        yield* arena.reportFinalScore({ scoreKey: "daily", score: 3000, subScoreKey: 7 });
        const challenge2 = yield* arena
          .openChallenge({ scoreKey: "daily", subScoreKey: 7 })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        expect(createCalls).toHaveLength(2);

        // First challenge settles -> must NOT overwrite second challenge's inFlight ticket to "consumed".
        createCalls[0]!.success(undefined);
        expect(yield* Fiber.join(challenge1)).toEqual({ mode: "rankManager" });
        // Second challenge is still in-flight (not prematurely consumed), so a 3rd openChallenge sees "inFlight".
        const errWhile2InFlight = yield* failReasonOf(
          arena.openChallenge({ scoreKey: "daily", subScoreKey: 7 }),
        );
        expect(errWhile2InFlight.reason).toMatchObject({ _tag: "InvalidState", state: "inFlight" });

        createCalls[1]!.success(undefined);
        expect(yield* Fiber.join(challenge2)).toEqual({ mode: "rankManager" });
        const errAfter2Done = yield* failReasonOf(
          arena.openChallenge({ scoreKey: "daily", subScoreKey: 7 }),
        );
        expect(errAfter2Done.reason).toMatchObject({ _tag: "InvalidState", state: "consumed" });
      }),
    );
  });
});

describe("FakeServices closed-loop for P1-3 & P1-10", () => {
  test("fakeServicesLayer provides controllable WechatServices, Leaderboard canvas events, and TestClock timeouts", async () => {
    let nowMs = 0;
    await runTest(
      Effect.gen(function* () {
        const control = yield* FakeServicesControl;
        const leaderboard = yield* Leaderboard;
        const wx = yield* WechatServices;

        // 1. Leaderboard extended submit + canvas events.
        const canvasEvents: LeaderboardCanvasEvent[] = [];
        leaderboard.onCanvasEvent((e) => canvasEvents.push(e));
        yield* leaderboard.submit("weekly", 3100, {
          periodId: "2026W12",
          meta: { badge: "Egg", subtitle: "Cleared Floor 12" },
        });
        const canvas = yield* leaderboard.show(
          "weekly",
          { width: 716, height: 238 },
          { layout: "wide" },
          { periodId: "2026W12", dpr: 2 },
        );
        expect(canvas).toMatchObject({ width: 1432, height: 476 });
        leaderboard.scroll(30);
        leaderboard.hide();
        expect(canvasEvents).toEqual([
          { type: "show", board: "weekly", width: 716, height: 238, dpr: 2 },
          { type: "scroll", by: 30 },
          { type: "hide" },
        ]);

        // 2. Fake recorder full lifecycle + memory warning.
        expect(wx.recorder.isSupported()).toBe(true);
        yield* wx.recorder.start();
        nowMs += 4_000;
        const clip = yield* wx.recorder.stop();
        expect(clip.hasHighlight).toBe(true);
        yield* wx.recorder.openShareEditor({ title: "Clip", timeRange: [[0, 4_000]] });
        control.triggerRecorderMemoryWarning();
        expect(wx.recorder.isSupported()).toBe(false);

        // 3. Fake posterTopic native -> legacy fallback toggle + override error + TestClock timeout.
        expect(wx.posterTopic.supportsNative()).toBe(true);
        expect(yield* wx.posterTopic.open({ query: { topicId: "t1" } })).toEqual({
          mode: "photoTopic",
        });
        control.setPosterTopicNative(false);
        expect(wx.posterTopic.supportsNative()).toBe(false);
        expect(
          yield* wx.posterTopic.open({
            query: { topicId: "t1" },
            fallbackImageUrl: "tmp://p.jpg",
          }),
        ).toEqual({ mode: "shareFallback", reason: "unsupported", imageUrl: "tmp://p.jpg" });

        control.outcomes.posterTopic = Effect.fail(
          new WechatPosterTopicError({ reason: new CancelledReason({}) }),
        );
        expect((yield* failReasonOf(wx.posterTopic.open({}))).reason._tag).toBe("Cancelled");

        control.outcomes.posterTopic = Effect.never;
        const timedFiber = yield* wx.posterTopic.open({}).pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        const timedOut = yield* failReasonOf(Fiber.join(timedFiber));
        expect(timedOut.reason).toMatchObject({ _tag: "TimedOut", timeoutMs: 5000 });

        // 4. Fake arena cold-start launch + reportFinalScore -> openChallenge + live launch trigger.
        const seenLaunches: WechatArenaChallengeLaunch[] = [];
        wx.arena.onChallengeStart((l) => seenLaunches.push(l));
        control.triggerChallengeStart({
          scoreKey: "daily",
          subScoreKey: 42,
          source: "wx_rank_manager",
        });
        expect(seenLaunches).toEqual([
          { scoreKey: "daily", subScoreKey: 7, source: "wx_rank_manager" },
          { scoreKey: "daily", subScoreKey: 42, source: "wx_rank_manager" },
        ]);
        yield* wx.arena.reportFinalScore({ scoreKey: "daily", score: 5000, subScoreKey: 42 });
        expect(yield* wx.arena.openChallenge({ scoreKey: "daily", subScoreKey: 42 })).toEqual({
          mode: "rankManager",
        });
      }),
      fakeServicesLayer({
        timeout: "5 seconds",
        createCanvas: (width, height) => ({ width, height }) as HTMLCanvasElement,
        wechat: {
          now: () => nowMs,
          pendingChallenge: { scoreKey: "daily", subScoreKey: 7, source: "wx_rank_manager" },
        },
      }),
    );
  });

  test("fakeServices plugin supports disabled recorder tier and opting out of WechatServices", async () => {
    await runTest(
      Effect.gen(function* () {
        const disabledApp = buildTestApp(
          createApp().use(
            fakeServices({ wechat: { recorderTier: "disabled", arenaNative: false } }),
          ),
        );
        const wx = disabledApp.get(WechatServices);
        expect(wx.recorder.profile.tier).toBe("disabled");
        expect(wx.recorder.isSupported()).toBe(false);
        expect((yield* failReasonOf(wx.recorder.start())).reason._tag).toBe("Unavailable");
        expect(wx.arena.nativeSupported).toBe(false);
        expect(
          yield* wx.arena.openChallenge({ scoreKey: "daily", subScoreKey: 1, targetScore: 300 }),
        ).toEqual({ mode: "shareFallback", query: "mode=daily&subKey=1&targetScore=300" });

        const withoutWx = buildTestApp(
          createApp().use(fakeServices({ without: [WechatServices] })),
        );
        expect(withoutWx.tryGet(WechatServices)).toBeUndefined();
      }),
    );
  });
});
