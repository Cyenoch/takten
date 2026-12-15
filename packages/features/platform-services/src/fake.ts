import {
  CurrentApp,
  SandboxRegistry,
  type App,
  type Capabilities,
  type JsonValue,
  type Plugin,
  type SandboxParticipant,
} from "@takten/core";
import {
  Context,
  type Duration,
  Effect,
  type Fiber,
  FiberSet,
  Layer,
  Option,
  Result,
  type Scope,
} from "effect";

import {
  AdError,
  Analytics,
  CrashReporter,
  DouyinError,
  DouyinServices,
  Entry,
  InterstitialAd,
  Leaderboard,
  LeaderboardError,
  Login,
  LoginError,
  Payment,
  PaymentError,
  Privacy,
  Profile,
  ProfileError,
  RewardedAd,
  Share,
  ShareError,
  SupersededReason,
  UnavailableReason,
  Updates,
  Vibration,
  WechatArenaError,
  WechatPosterTopicError,
  WechatRecorderError,
  WechatServices,
  type AdState,
  type AnalyticsApi,
  type CrashReporterApi,
  type DouyinRankOptions,
  type DouyinServicesApiContract,
  type EntryApi,
  type EntryInfo,
  type InterstitialAdApi,
  type LeaderboardApi,
  type LeaderboardCanvasEvent,
  type LeaderboardSubmitOptions,
  type LoginApi,
  type LoginSuccess,
  type PaymentApi,
  type PaymentOrder,
  type PlayerProfile,
  type PrivacyApi,
  type ProfileApi,
  type RewardedAdApi,
  type RewardedAdOutcome,
  type ShareApi,
  type ShareContent,
  type ShareOutcome,
  type UpdatesApi,
  type VibrationApi,
  type VibrationStrength,
  type WechatArenaChallengeLaunch,
  type WechatArenaChallengeOptions,
  type WechatArenaChallengeOutcome,
  type WechatArenaScoreInput,
  type WechatHighlightClip,
  type WechatPosterTopicOutcome,
  type WechatPosterTopicRequest,
  type WechatRecorderAbortReason,
  type WechatRecorderStartOptions,
  type WechatRecorderTier,
  type WechatServicesApiContract,
} from "./contracts";
import { DEFAULT_HOST_TIMEOUT, withTimeout } from "./minigame/host";
import { createPrivacy, type HostPrivacyApi, type PrivacySnapshot } from "./minigame/privacy";
import { createPressButton } from "./minigame/profile";
import {
  formatScoreEntry,
  mapPrivacyToLeaderboardError,
  normalizePeriodId,
  PREFLIGHT_SCORE_NOW_MS,
} from "./minigame/services";
import { createUpdates } from "./minigame/updates";
import type {
  LeaderboardMeta,
  LeaderboardShowOptions,
  LeaderboardStyle,
} from "./openData/messages";
import {
  createWechatArena,
  type WechatArenaHost,
  type WechatArenaSnapshot,
  type WxRankManager,
  type WxRankManagerChallengeStartEvent,
} from "./wechat/arena";
import { createWechatPosterTopic, type WechatPosterTopicHost } from "./wechat/posterTopic";
import {
  createWechatRecorder,
  type WechatRecorderHost,
  type WechatRecorderSnapshot,
  type WxGameRecorder,
  type WxGameRecorderEvent,
  type WxGameRecorderListener,
  type WxRecorderDeviceInfo,
} from "./wechat/recorder";

export interface FakeOutcomes {
  login: LoginSuccess | Effect.Effect<LoginSuccess, LoginError>;
  share: ShareOutcome | Effect.Effect<ShareOutcome, ShareError>;
  rewardedAd: RewardedAdOutcome | Effect.Effect<RewardedAdOutcome, AdError>;
  interstitialAd: void | Effect.Effect<void, AdError>;
  payment: void | Effect.Effect<void, PaymentError>;
  payForItem: void | Effect.Effect<void, PaymentError>;
  submitScore: void | Effect.Effect<void, LeaderboardError>;
  profile: PlayerProfile | Effect.Effect<PlayerProfile, ProfileError>;
  /** Optional override for `WechatServices.recorder.start`. Undefined uses the stateful fake recorder. */
  recorderStart: Effect.Effect<void, WechatRecorderError> | undefined;
  /** Optional override for `WechatServices.recorder.openShareEditor`. Undefined uses the stateful fake recorder. */
  recorderOpenShareEditor: Effect.Effect<void, WechatRecorderError> | undefined;
  /** Optional override for `WechatServices.posterTopic.open`. Undefined uses fake native/fallback host logic. */
  posterTopic:
    | WechatPosterTopicOutcome
    | Effect.Effect<WechatPosterTopicOutcome, WechatPosterTopicError>
    | undefined;
  /** Optional override for `WechatServices.arena.reportMiddleScore`. */
  arenaMiddleScore: Effect.Effect<void, WechatArenaError> | undefined;
  /** Optional override for `WechatServices.arena.reportFinalScore`. */
  arenaFinalScore: Effect.Effect<void, WechatArenaError> | undefined;
  /** Optional override for `WechatServices.arena.openChallenge`. */
  arenaOpenChallenge:
    | WechatArenaChallengeOutcome
    | Effect.Effect<WechatArenaChallengeOutcome, WechatArenaError>
    | undefined;
  /** Outcome for `DouyinServices.anonymousLogin`. */
  douyinAnonymousLogin: LoginSuccess | Effect.Effect<LoginSuccess, DouyinError>;
  /** Optional override for `DouyinServices.hasSidebar` (defaults to `hasSidebar` state). */
  douyinHasSidebar: boolean | Effect.Effect<boolean, DouyinError> | undefined;
  /** Optional override for `DouyinServices.openSidebar`. */
  douyinOpenSidebar: void | Effect.Effect<void, DouyinError> | undefined;
  /** Outcome for `DouyinServices.submitRank`. */
  douyinSubmitRank: void | Effect.Effect<void, DouyinError>;
  /** Outcome for `DouyinServices.showRank`. */
  douyinShowRank: void | Effect.Effect<void, DouyinError>;
}

export type FakeCall =
  | { readonly type: "login" }
  | { readonly type: "share"; readonly content: ShareContent }
  | { readonly type: "rewardedAd" | "interstitialAd"; readonly placement: string }
  | { readonly type: "payment"; readonly order: PaymentOrder }
  | {
      readonly type: "payForItem";
      readonly signed: {
        readonly signData: string;
        readonly paySig: string;
        readonly signature: string;
      };
    }
  | {
      readonly type: "submitScore";
      readonly board: string;
      readonly score: number;
      readonly periodId?: string;
      readonly meta?: LeaderboardMeta;
      readonly tieBreak?: readonly number[];
    }
  | { readonly type: "postToOpenDataContext"; readonly message: Readonly<Record<string, unknown>> }
  | { readonly type: "openPolicy" | "restart" }
  | { readonly type: "vibrate"; readonly strength: VibrationStrength }
  | { readonly type: "track"; readonly event: string; readonly data: object }
  | { readonly type: "crash"; readonly error: unknown; readonly where: string | undefined }
  | { readonly type: "recorderStart"; readonly options?: WechatRecorderStartOptions }
  | { readonly type: "recorderPause" | "recorderResume" | "recorderStop" }
  | { readonly type: "recorderAbort"; readonly reason?: WechatRecorderAbortReason }
  | { readonly type: "recorderOpenShareEditor"; readonly clip: WechatHighlightClip }
  | { readonly type: "openPosterTopic"; readonly request: WechatPosterTopicRequest }
  | { readonly type: "arenaMiddleScore" | "arenaFinalScore"; readonly input: WechatArenaScoreInput }
  | { readonly type: "arenaOpenChallenge"; readonly options: WechatArenaChallengeOptions }
  | { readonly type: "arenaAbort" }
  | { readonly type: "douyinAnonymousLogin" }
  | { readonly type: "douyinHasSidebar" }
  | { readonly type: "douyinOpenSidebar" }
  | { readonly type: "douyinSubmitRank"; readonly score: number }
  | { readonly type: "douyinShowRank"; readonly options: DouyinRankOptions };

export interface FakeWechatOptions {
  /** Simulated recorder device tier (default `"high"`). */
  readonly recorderTier?: WechatRecorderTier;
  /** Simulated minimum highlight duration in ms (default `3500`). */
  readonly recorderMinClipMs?: number;
  /** Injectable monotonic clock in ms for deterministic fake recorder timing. */
  readonly now?: () => number;
  /** Whether fake `posterTopic` supports native `openPhotoTopicView` (default `true`). */
  readonly posterTopicNative?: boolean;
  /** Whether fake `posterTopic` can degrade to `shareAppMessage` (default `true`). */
  readonly posterTopicShareFallback?: boolean;
  /** Whether fake `arena` supports native `RankManager` (default `true`). */
  readonly arenaNative?: boolean;
  /** Whether fake `arena` can degrade to `shareAppMessage` (default `true`). */
  readonly arenaShareFallback?: boolean;
  /** Optional cold-start arena challenge launch queued before listeners subscribe. */
  readonly pendingChallenge?: WechatArenaChallengeLaunch;
}

export interface FakeDouyinOptions {
  /** Whether simulated Douyin host reports sidebar entry support (default `true`). */
  readonly hasSidebar?: boolean;
}

export interface FakeServicesOptions {
  /** Services to leave out, to see the game without them. */
  readonly without?: readonly Context.Key<any, any>[];
  /** How the game was launched. */
  readonly entry?: Partial<EntryInfo>;
  /** The player has not agreed to the privacy policy yet, so the game's own dialog appears. Default false. */
  readonly asksPrivacy?: boolean;
  /** Backs `Leaderboard.show`, e.g. `platform.createCanvas`. */
  readonly createCanvas?: (width: number, height: number) => HTMLCanvasElement;
  /** Optional timeout applied to fake async outcomes (for testing timeouts with `TestClock`). */
  readonly timeout?: Duration.Input;
  /** Configuration for fake `WechatServices` growth capabilities. */
  readonly wechat?: FakeWechatOptions;
  /** Configuration for fake `DouyinServices` capabilities. */
  readonly douyin?: FakeDouyinOptions;
}

export interface FakeServicesSnapshot {
  readonly calls: readonly FakeCall[];
  readonly entry: EntryInfo;
  readonly adStates: ReadonlyMap<string, AdState>;
  readonly knownProfile: PlayerProfile | undefined;
  readonly menu: (() => ShareContent) | undefined;
  readonly timeline: (() => ShareContent) | undefined;
  readonly needAuthorization: boolean;
  readonly privacy: PrivacySnapshot | undefined;
  readonly updatesReady: boolean | undefined;
  readonly posterTopicNative: boolean;
  readonly recorder: WechatRecorderSnapshot | undefined;
  readonly arena: WechatArenaSnapshot | undefined;
  readonly douyinHasSidebar: boolean;
  readonly douyinLastRankScore: number | undefined;
}

export interface FakeServicesController extends SandboxParticipant<FakeServicesSnapshot> {
  /** What the next calls give. Assign a value or an `Effect` (e.g. `Effect.fail(...)`, `Effect.sleep(...)`, `Effect.never`). */
  readonly outcomes: FakeOutcomes;
  /** What the game asked for, oldest first. */
  readonly calls: FakeCall[];
  /** What the host's menu would share now. */
  menuContent(): ShareContent | undefined;
  /** What WeChat's Moments menu would share now. */
  timelineContent(): ShareContent | undefined;
  /** The player comes back from the background. */
  enter(entry: Partial<EntryInfo>): void;
  /** A new version was downloaded. */
  finishUpdate(): void;
  /** An ad is `"ready"` from `preload` on, until this says otherwise. */
  setAdState(placement: string, state: AdState): void;
  /** Triggers a simulated host memory warning on the fake WeChat game recorder. */
  triggerRecorderMemoryWarning(): void;
  /** Emits a native `timeUpdate` calibration event to the fake WeChat game recorder. */
  emitRecorderTimeUpdate(currentTimeMs: number): void;
  /** Toggles whether fake `posterTopic` reports native `openPhotoTopicView` support. */
  setPosterTopicNative(supported: boolean): void;
  /** Triggers an incoming arena challenge launch (native or fallback query). */
  triggerChallengeStart(launch: WechatArenaChallengeLaunch): void;
  /** Toggles whether fake `DouyinServices` reports sidebar support. */
  setDouyinSidebar(hasSidebar: boolean): void;
}

export class FakeServicesControl extends Context.Service<
  FakeServicesControl,
  FakeServicesController
>()("@takten/platform-services/FakeServicesControl") {}

export type FakeProvidedServices =
  | FakeServicesControl
  | Login
  | Share
  | Entry
  | Profile
  | RewardedAd
  | InterstitialAd
  | Payment
  | Privacy
  | Leaderboard
  | Updates
  | Vibration
  | Analytics
  | CrashReporter
  | WechatServices
  | DouyinServices;

export interface FakeServices extends Plugin, FakeServicesController {
  /** Standalone Effect `Layer` backed by the same controller (usable directly with `Effect.provide`). */
  readonly layer: Layer.Layer<FakeProvidedServices>;
}

const CAPABILITIES: Capabilities = {
  deterministic: true,
  rollback: true,
  presentationOnly: true,
};

function resolveOutcome<A, E>(value: A | Effect.Effect<A, E>): Effect.Effect<A, E> {
  return Effect.isEffect(value) ? (value as Effect.Effect<A, E>) : Effect.succeed(value);
}

/** The host's side of the privacy dialog, with the error texts of WeChat. */
function fakePrivacyHost(
  asks: boolean,
  opened: () => void,
): {
  readonly api: HostPrivacyApi;
  getNeedAuthorization(): boolean;
  setNeedAuthorization(next: boolean): void;
} {
  let needAuthorization = asks;
  let listener: Parameters<NonNullable<HostPrivacyApi["onNeedPrivacyAuthorization"]>>[0];
  return {
    getNeedAuthorization: () => needAuthorization,
    setNeedAuthorization(next) {
      needAuthorization = next;
    },
    api: {
      getPrivacySetting: ({ success }) => success({ needAuthorization }),
      requirePrivacyAuthorize({ success, fail }) {
        if (!listener) {
          return fail({ errno: 1025, errMsg: "please implement the privacy pop-up feature" });
        }
        listener(({ event }) => {
          if (event === "exposureAuthorization") return;
          needAuthorization = event !== "agree";
          if (needAuthorization) {
            fail({ errno: 104, errMsg: "privacy permission is not authorized" });
          } else {
            success(undefined);
          }
        });
      },
      onNeedPrivacyAuthorization: (next) => void (listener = next),
      openPrivacyContract({ success }) {
        opened();
        success(undefined);
      },
    },
  };
}

function deviceInfoForTier(tier: WechatRecorderTier): WxRecorderDeviceInfo {
  if (tier === "high") return { platform: "ios", benchmarkLevel: 35 };
  if (tier === "medium") return { platform: "android", benchmarkLevel: 22 };
  return { platform: "android", benchmarkLevel: 10 };
}

interface FakeBundle {
  readonly controller: FakeServicesController;
  attachApp(app: App | undefined): void;
  readonly services: {
    readonly login: LoginApi;
    readonly share: ShareApi;
    readonly entry: EntryApi;
    readonly profile: (
      runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void, never>,
      onDispose: (cleanup: () => void) => void,
    ) => ProfileApi;
    readonly rewardedAd: RewardedAdApi;
    readonly interstitialAd: InterstitialAdApi;
    readonly payment: PaymentApi;
    readonly privacy: PrivacyApi;
    readonly leaderboard: (onDispose: (cleanup: () => void) => void) => LeaderboardApi;
    readonly updates: (onDispose: (cleanup: () => void) => void) => UpdatesApi;
    readonly vibration: VibrationApi;
    readonly analytics: AnalyticsApi;
    readonly crashReporter: CrashReporterApi;
    readonly wechatServices: (
      onDispose: (cleanup: () => void) => void,
    ) => WechatServicesApiContract;
    readonly douyinServices: DouyinServicesApiContract;
  };
}

function createFakeBundle(options: FakeServicesOptions): FakeBundle {
  const calls: FakeCall[] = [];
  const outcomes: FakeOutcomes = {
    login: { code: "fake-code" },
    share: "opened",
    rewardedAd: "completed",
    interstitialAd: undefined,
    payment: undefined,
    payForItem: undefined,
    submitScore: undefined,
    profile: { name: "Player", avatarUrl: "" },
    recorderStart: undefined,
    recorderOpenShareEditor: undefined,
    posterTopic: undefined,
    arenaMiddleScore: undefined,
    arenaFinalScore: undefined,
    arenaOpenChallenge: undefined,
    douyinAnonymousLogin: { code: "fake-anon-code" },
    douyinHasSidebar: undefined,
    douyinOpenSidebar: undefined,
    douyinSubmitRank: undefined,
    douyinShowRank: undefined,
  };
  const entryOf = (entry: Partial<EntryInfo> = {}): EntryInfo => ({
    query: {},
    from: "other",
    ...entry,
  });
  let entry = entryOf(options.entry);
  const entered = new Set<(entry: EntryInfo) => void>();
  const adStates = new Map<string, AdState>();
  const adListeners = new Set<(placement: string, state: AdState) => void>();
  const setAdState = (placement: string, state: AdState) => {
    adStates.set(placement, state);
    for (const listener of adListeners) listener(placement, state);
  };
  let knownProfile: PlayerProfile | undefined;
  let menu: (() => ShareContent) | undefined;
  let timeline: (() => ShareContent) | undefined;
  let updateReady = () => {};

  // Controllable state shared between FakeServicesController and fake WeChat/Douyin host adapters.
  const wechatOpts = options.wechat ?? {};
  const douyinOpts = options.douyin ?? {};
  let posterTopicNative = wechatOpts.posterTopicNative ?? true;
  const posterTopicShareFallback = wechatOpts.posterTopicShareFallback ?? true;
  const arenaNative = wechatOpts.arenaNative ?? true;
  const arenaShareFallback = wechatOpts.arenaShareFallback ?? true;
  let douyinHasSidebar = douyinOpts.hasSidebar ?? true;
  let douyinLastRankScore: number | undefined;
  let restoreEpoch = 0;
  let attachedApp: App | undefined;
  const getAppEpoch = (): number => attachedApp?.timelineEpoch ?? 0;
  const activeButtons = new Set<{ cancelInFlight(): void }>();
  const memoryListeners = new Set<(event?: { readonly level?: number }) => void>();
  const recorderEventListeners = new Map<WxGameRecorderEvent, Set<WxGameRecorderListener>>();
  const nativeChallengeListeners = new Set<(event: WxRankManagerChallengeStartEvent) => void>();
  const arenaShowListeners = new Set<
    (entry: { readonly query?: Readonly<Record<string, string>> }) => void
  >();
  const arenaHideListeners = new Set<() => void>();

  let privacyHook:
    { capture(): PrivacySnapshot; restore(snapshot: PrivacySnapshot): void } | undefined;
  let updatesHook: { capture(): boolean; restore(nextReady: boolean): void } | undefined;
  let recorderHook:
    | { capture(): WechatRecorderSnapshot; restore(snapshot: WechatRecorderSnapshot): void }
    | undefined;
  let arenaHook:
    { capture(): WechatArenaSnapshot; restore(snapshot: WechatArenaSnapshot): void } | undefined;

  const privacyHost = fakePrivacyHost(
    options.asksPrivacy ?? false,
    () => void calls.push({ type: "openPolicy" }),
  );
  const privacy = createPrivacy(privacyHost.api, {
    ...(options.timeout !== undefined && {
      timeout: options.timeout,
      interactiveTimeout: options.timeout,
    }),
    onStateHook: (hook) => {
      privacyHook = hook;
    },
  })!;

  const controller: FakeServicesController = {
    id: "@takten/platform-services/FakeServices",
    outcomes,
    calls,
    menuContent: () => menu?.(),
    timelineContent: () => timeline?.(),
    enter(next) {
      entry = entryOf(next);
      for (const listener of Array.from(entered)) listener(entry);
    },
    setAdState,
    finishUpdate: () => updateReady(),
    triggerRecorderMemoryWarning() {
      for (const listener of Array.from(memoryListeners)) listener({ level: 15 });
    },
    emitRecorderTimeUpdate(currentTimeMs) {
      const listeners = recorderEventListeners.get("timeUpdate");
      if (!listeners) return;
      for (const listener of Array.from(listeners)) listener({ currentTime: currentTimeMs });
    },
    setPosterTopicNative(supported) {
      posterTopicNative = supported;
    },
    triggerChallengeStart(launch) {
      if (launch.source === "wx_rank_manager") {
        for (const listener of Array.from(nativeChallengeListeners)) {
          listener({
            scoreKey: launch.scoreKey,
            ...(launch.subScoreKey !== undefined && { subScoreKey: launch.subScoreKey }),
          });
        }
      } else {
        const query: Record<string, string> = {
          mode: launch.scoreKey,
          ...(launch.subScoreKey !== undefined && { subKey: String(launch.subScoreKey) }),
          ...(launch.targetScore !== undefined && { targetScore: String(launch.targetScore) }),
        };
        for (const listener of Array.from(arenaHideListeners)) listener();
        for (const listener of Array.from(arenaShowListeners)) listener({ query });
      }
    },
    setDouyinSidebar(hasSidebar) {
      douyinHasSidebar = hasSidebar;
    },
    capture(): FakeServicesSnapshot {
      return {
        calls: calls.slice(),
        entry: { ...entry, query: { ...entry.query } },
        adStates: new Map(adStates),
        knownProfile: knownProfile ? { ...knownProfile } : undefined,
        menu,
        timeline,
        needAuthorization: privacyHost.getNeedAuthorization(),
        privacy: privacyHook?.capture(),
        updatesReady: updatesHook?.capture(),
        posterTopicNative,
        recorder: recorderHook?.capture(),
        arena: arenaHook?.capture(),
        douyinHasSidebar,
        douyinLastRankScore,
      };
    },
    restore(snapshot: FakeServicesSnapshot): void {
      restoreEpoch += 1;
      for (const btn of Array.from(activeButtons)) {
        btn.cancelInFlight();
      }
      calls.splice(0, calls.length, ...snapshot.calls);
      entry = { ...snapshot.entry, query: { ...snapshot.entry.query } };

      const prevAdKeys = new Set([...adStates.keys(), ...snapshot.adStates.keys()]);
      adStates.clear();
      for (const [k, v] of snapshot.adStates) adStates.set(k, v);
      for (const k of prevAdKeys) {
        const nextState = adStates.get(k) ?? "none";
        for (const listener of Array.from(adListeners)) listener(k, nextState);
      }

      knownProfile = snapshot.knownProfile ? { ...snapshot.knownProfile } : undefined;
      menu = snapshot.menu;
      timeline = snapshot.timeline;
      privacyHost.setNeedAuthorization(snapshot.needAuthorization);
      if (snapshot.privacy && privacyHook) privacyHook.restore(snapshot.privacy);
      if (snapshot.updatesReady !== undefined && updatesHook) {
        updatesHook.restore(snapshot.updatesReady);
      }
      posterTopicNative = snapshot.posterTopicNative;
      if (snapshot.recorder && recorderHook) recorderHook.restore(snapshot.recorder);
      if (snapshot.arena && arenaHook) arenaHook.restore(snapshot.arena);
      douyinHasSidebar = snapshot.douyinHasSidebar;
      douyinLastRankScore = snapshot.douyinLastRankScore;
    },
    inspect(): JsonValue {
      const adsObj: Record<string, string> = {};
      for (const [k, v] of [...adStates.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        adsObj[k] = v;
      }
      return {
        callCount: calls.length,
        recentCalls: calls.slice(-20).map((c) => c.type),
        entry: {
          from: entry.from,
          query: entry.query,
          ...(entry.scene !== undefined && { scene: entry.scene }),
          ...(entry.shareTicket !== undefined && { shareTicket: entry.shareTicket }),
        },
        adStates: adsObj,
        hasKnownProfile: knownProfile !== undefined,
        privacyStatus:
          privacyHook?.capture().decided ??
          (privacyHost.getNeedAuthorization() ? "undecided" : "unneeded"),
        updatesReady: updatesHook?.capture() ?? false,
        wechat: {
          posterTopicNative,
          recorderState: recorderHook?.capture().state ?? "idle",
          arenaTicket: arenaHook?.capture().ticket._tag ?? "none",
        },
        douyin: {
          hasSidebar: douyinHasSidebar,
          ...(douyinLastRankScore !== undefined && { lastRankScore: douyinLastRankScore }),
        },
      };
    },
  };

  const login: LoginApi = {
    login: Effect.fn("FakeLogin.login")(function* () {
      calls.push({ type: "login" });
      return yield* withTimeout(
        resolveOutcome(outcomes.login),
        options.timeout,
        (timedOut) => new LoginError({ reason: timedOut }),
      );
    }),
  };

  const share: ShareApi = {
    share: Effect.fn("FakeShare.share")(function* (content: ShareContent) {
      calls.push({ type: "share", content });
      return yield* withTimeout(
        resolveOutcome(outcomes.share),
        options.timeout,
        (timedOut) => new ShareError({ reason: timedOut }),
      );
    }),
    setMenuContent(content) {
      menu = content;
    },
  };

  const entryApi: EntryApi = {
    get current() {
      return entry;
    },
    onEnter(listener) {
      const own = (info: EntryInfo) => listener(info);
      entered.add(own);
      listener(entry);
      return () => void entered.delete(own);
    },
  };

  const profile = (
    runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void, never>,
    onDispose: (cleanup: () => void) => void,
  ): ProfileApi => {
    onDispose(() => {
      for (const btn of Array.from(activeButtons)) btn.cancelInFlight();
      activeButtons.clear();
    });
    return {
      known: () => Effect.succeed(knownProfile),
      button: (_area, done) => {
        let pressRestoreEpoch = restoreEpoch;
        let pressAppEpoch = getAppEpoch();
        const handle = createPressButton(
          (effect) => {
            pressRestoreEpoch = restoreEpoch;
            pressAppEpoch = getAppEpoch();
            return attachedApp ? attachedApp.fork(effect) : runFork(effect);
          },
          () =>
            withTimeout(
              resolveOutcome(outcomes.profile),
              options.timeout,
              (timedOut) => new ProfileError({ reason: timedOut }),
            ),
          (result) => {
            if (pressRestoreEpoch !== restoreEpoch || pressAppEpoch !== getAppEpoch()) return;
            knownProfile = Result.isSuccess(result) ? result.success : undefined;
            done(result);
          },
          () => {
            activeButtons.delete(handle);
          },
        );
        activeButtons.add(handle);
        return handle;
      },
    };
  };

  const rewardedAd: RewardedAdApi = {
    preload: (placement) => setAdState(placement, "ready"),
    state: (placement) => adStates.get(placement) ?? "none",
    onState(listener) {
      const own = (placement: string, state: AdState) => listener(placement, state);
      adListeners.add(own);
      return () => void adListeners.delete(own);
    },
    show: Effect.fn("FakeRewardedAd.show")(function* (placement: string) {
      calls.push({ type: "rewardedAd", placement });
      return yield* withTimeout(
        resolveOutcome(outcomes.rewardedAd),
        options.timeout,
        (timedOut) => new AdError({ reason: timedOut }),
      );
    }),
  };

  const interstitialAd: InterstitialAdApi = {
    preload() {},
    show: Effect.fn("FakeInterstitialAd.show")(function* (placement: string) {
      calls.push({ type: "interstitialAd", placement });
      yield* withTimeout(
        resolveOutcome(outcomes.interstitialAd),
        options.timeout,
        (timedOut) => new AdError({ reason: timedOut }),
      );
    }),
  };

  const payment: PaymentApi = {
    pay: Effect.fn("FakePayment.pay")(function* (order: PaymentOrder) {
      calls.push({ type: "payment", order });
      yield* withTimeout(
        resolveOutcome(outcomes.payment),
        options.timeout,
        (timedOut) => new PaymentError({ reason: timedOut }),
      );
    }),
  };

  const leaderboard = (onDispose: (cleanup: () => void) => void): LeaderboardApi => {
    const canvasListeners = new Set<(event: LeaderboardCanvasEvent) => void>();
    const notifyCanvas = (event: LeaderboardCanvasEvent) => {
      for (const listener of Array.from(canvasListeners)) listener(event);
    };
    onDispose(() => canvasListeners.clear());
    return {
      submit: Effect.fn("FakeLeaderboard.submit")(function* (
        board: string,
        score: number,
        submitOptions?: LeaderboardSubmitOptions,
      ) {
        formatScoreEntry(board, "wxgame", score, PREFLIGHT_SCORE_NOW_MS, submitOptions);
        const epoch = restoreEpoch;
        const appEpoch = getAppEpoch();
        yield* privacy.ensure("friends").pipe(Effect.mapError(mapPrivacyToLeaderboardError));
        if (epoch !== restoreEpoch || appEpoch !== getAppEpoch()) {
          return yield* new LeaderboardError({ reason: new SupersededReason({}) });
        }
        const periodId = normalizePeriodId(board, submitOptions?.periodId);
        calls.push({
          type: "submitScore",
          board,
          score,
          ...(periodId !== undefined && { periodId }),
          ...(submitOptions?.meta !== undefined && { meta: submitOptions.meta }),
          ...(submitOptions?.tieBreak !== undefined && { tieBreak: submitOptions.tieBreak }),
        });
        yield* withTimeout(
          resolveOutcome(outcomes.submitScore),
          options.timeout,
          (timedOut) => new LeaderboardError({ reason: timedOut }),
        );
      }),
      show: Effect.fn("FakeLeaderboard.show")(function* (
        board: string,
        { width, height }: { readonly width: number; readonly height: number },
        _style?: LeaderboardStyle,
        showOptions?: LeaderboardShowOptions,
      ) {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          throw new Error(
            `[platform-services] leaderboard "${board}" size ${width}x${height} must be positive`,
          );
        }
        normalizePeriodId(board, showOptions?.periodId);
        const epoch = restoreEpoch;
        const appEpoch = getAppEpoch();
        yield* privacy.ensure("friends").pipe(Effect.mapError(mapPrivacyToLeaderboardError));
        if (epoch !== restoreEpoch || appEpoch !== getAppEpoch()) {
          return yield* new LeaderboardError({ reason: new SupersededReason({}) });
        }
        if (!options.createCanvas) {
          throw new Error(
            `[platform-services/fake] cannot show "${board}": pass the createCanvas option`,
          );
        }
        const dpr =
          showOptions?.dpr !== undefined && Number.isFinite(showOptions.dpr)
            ? Math.min(2, Math.max(1, showOptions.dpr))
            : 1;
        const canvas = options.createCanvas(Math.round(width * dpr), Math.round(height * dpr));
        notifyCanvas({ type: "show", board, width, height, dpr });
        return canvas;
      }),
      scroll(by) {
        notifyCanvas({ type: "scroll", by });
      },
      hide() {
        notifyCanvas({ type: "hide" });
      },
      onCanvasEvent(listener) {
        const own = (event: LeaderboardCanvasEvent) => listener(event);
        canvasListeners.add(own);
        return () => void canvasListeners.delete(own);
      },
    };
  };

  const updates = (onDispose: (cleanup: () => void) => void): UpdatesApi => {
    onDispose(() => {
      updatesHook = undefined;
    });
    return createUpdates(
      onDispose,
      {
        onUpdateReady: (listener) => void (updateReady = listener),
        applyUpdate: () => void calls.push({ type: "restart" }),
      },
      (hook) => {
        updatesHook = hook;
      },
    );
  };

  const vibration: VibrationApi = {
    vibrate: (strength) => void calls.push({ type: "vibrate", strength }),
  };

  const analytics: AnalyticsApi = {
    track: (event, data = {}) => void calls.push({ type: "track", event, data }),
  };

  const crashReporter: CrashReporterApi = {
    report: (error, where) => void calls.push({ type: "crash", error, where }),
  };

  const wechatServices = (onDispose: (cleanup: () => void) => void): WechatServicesApiContract => {
    const fakeWxRecorder: WxGameRecorder = {
      isFrameSupported: () => true,
      isSoundSupported: () => true,
      start() {},
      pause() {},
      resume() {},
      stop() {},
      abort() {},
      on(event, listener) {
        let set = recorderEventListeners.get(event);
        if (!set) {
          set = new Set();
          recorderEventListeners.set(event, set);
        }
        set.add(listener);
      },
      off(event, listener) {
        recorderEventListeners.get(event)?.delete(listener);
      },
    };

    const recorderHost: WechatRecorderHost = {
      getDeviceInfo: () => deviceInfoForTier(wechatOpts.recorderTier ?? "high"),
      getGameRecorder: () => fakeWxRecorder,
      operateGameRecorderVideo: ({ success }) => success(undefined),
      onMemoryWarning: (listener) => void memoryListeners.add(listener),
      offMemoryWarning: (listener) => void memoryListeners.delete(listener),
    };

    onDispose(() => {
      recorderHook = undefined;
      arenaHook = undefined;
    });

    const innerRecorder = createWechatRecorder(
      recorderHost,
      onDispose,
      {
        ...(wechatOpts.now !== undefined && { now: wechatOpts.now }),
        ...(wechatOpts.recorderMinClipMs !== undefined && {
          minClipMs: wechatOpts.recorderMinClipMs,
        }),
        onStateHook: (hook) => {
          recorderHook = hook;
        },
      },
      options.timeout,
    );

    const topicHost: WechatPosterTopicHost = {
      get openPhotoTopicView() {
        return posterTopicNative
          ? ({ success }: { readonly success: (value: unknown) => void }) => success(undefined)
          : undefined;
      },
      ...(posterTopicShareFallback && { shareAppMessage() {} }),
    };

    const innerTopic = createWechatPosterTopic(topicHost, onDispose, options.timeout);

    const fakeRankManager: WxRankManager = {
      middleUpdate: ({ success }) => success(undefined),
      update: ({ success }) => success(undefined),
      createChallenge: ({ success }) => success(undefined),
      onChallengeStart: (listener) => void nativeChallengeListeners.add(listener),
      offChallengeStart: (listener) => void nativeChallengeListeners.delete(listener),
      abort() {},
    };

    const initialLaunchQuery =
      wechatOpts.pendingChallenge?.source === "share_query_fallback"
        ? {
            mode: wechatOpts.pendingChallenge.scoreKey,
            ...(wechatOpts.pendingChallenge.subScoreKey !== undefined && {
              subKey: String(wechatOpts.pendingChallenge.subScoreKey),
            }),
            ...(wechatOpts.pendingChallenge.targetScore !== undefined && {
              targetScore: String(wechatOpts.pendingChallenge.targetScore),
            }),
          }
        : undefined;

    const arenaHost: WechatArenaHost = {
      ...(arenaNative && { getRankManager: () => fakeRankManager }),
      login: ({ success }) => success({ code: "fake-arena-code" }),
      ...(arenaShareFallback && { shareAppMessage() {} }),
      ...(initialLaunchQuery && { getLaunchOptionsSync: () => ({ query: initialLaunchQuery }) }),
      onShow: (listener) => void arenaShowListeners.add(listener),
      offShow: (listener) => void arenaShowListeners.delete(listener),
      onHide: (listener) => void arenaHideListeners.add(listener),
      offHide: (listener) => void arenaHideListeners.delete(listener),
    };

    const innerArena = createWechatArena(
      arenaHost,
      onDispose,
      {
        onStateHook: (hook) => {
          arenaHook = hook;
        },
      },
      {
        timeout: options.timeout ?? DEFAULT_HOST_TIMEOUT,
        ...(options.timeout !== undefined && { interactiveTimeout: options.timeout }),
      },
    );
    if (wechatOpts.pendingChallenge?.source === "wx_rank_manager") {
      controller.triggerChallengeStart(wechatOpts.pendingChallenge);
    }

    return {
      setTimelineContent(content) {
        timeline = content;
      },
      payForItem: Effect.fn("FakeWechatServices.payForItem")(function* (signed) {
        calls.push({ type: "payForItem", signed });
        yield* withTimeout(
          resolveOutcome(outcomes.payForItem),
          options.timeout,
          (timedOut) => new PaymentError({ reason: timedOut }),
        );
      }),
      postToOpenDataContext(message) {
        calls.push({ type: "postToOpenDataContext", message });
      },
      recorder: {
        profile: innerRecorder.profile,
        isSupported: innerRecorder.isSupported,
        state: innerRecorder.state,
        activeRecMs: innerRecorder.activeRecMs,
        hasHighlight: innerRecorder.hasHighlight,
        onState: innerRecorder.onState,
        start: Effect.fn("FakeWechatRecorder.start")(function* (startOpts) {
          calls.push({
            type: "recorderStart",
            ...(startOpts !== undefined && { options: startOpts }),
          });
          if (outcomes.recorderStart !== undefined) {
            return yield* withTimeout(
              outcomes.recorderStart,
              options.timeout,
              (timedOut) => new WechatRecorderError({ reason: timedOut }),
            );
          }
          return yield* innerRecorder.start(startOpts);
        }),
        pause: Effect.fn("FakeWechatRecorder.pause")(function* () {
          calls.push({ type: "recorderPause" });
          return yield* innerRecorder.pause();
        }),
        resume: Effect.fn("FakeWechatRecorder.resume")(function* () {
          calls.push({ type: "recorderResume" });
          return yield* innerRecorder.resume();
        }),
        stop: Effect.fn("FakeWechatRecorder.stop")(function* () {
          calls.push({ type: "recorderStop" });
          return yield* innerRecorder.stop();
        }),
        rollingReset: innerRecorder.rollingReset,
        abort(reason) {
          calls.push({ type: "recorderAbort", ...(reason !== undefined && { reason }) });
          innerRecorder.abort(reason);
        },
        clearClip: innerRecorder.clearClip,
        reportFrameTime: innerRecorder.reportFrameTime,
        openShareEditor: Effect.fn("FakeWechatRecorder.openShareEditor")(function* (clip) {
          calls.push({ type: "recorderOpenShareEditor", clip });
          if (outcomes.recorderOpenShareEditor !== undefined) {
            return yield* withTimeout(
              outcomes.recorderOpenShareEditor,
              options.timeout,
              (timedOut) => new WechatRecorderError({ reason: timedOut }),
            );
          }
          return yield* innerRecorder.openShareEditor(clip);
        }),
      },
      posterTopic: {
        isAvailable: innerTopic.isAvailable,
        supportsNative: innerTopic.supportsNative,
        open: Effect.fn("FakeWechatPosterTopic.open")(function* (request) {
          calls.push({ type: "openPosterTopic", request });
          if (outcomes.posterTopic !== undefined) {
            return yield* withTimeout(
              resolveOutcome(outcomes.posterTopic),
              options.timeout,
              (timedOut) => new WechatPosterTopicError({ reason: timedOut }),
            );
          }
          return yield* innerTopic.open(request);
        }),
      },
      arena: {
        nativeSupported: innerArena.nativeSupported,
        reportMiddleScore: Effect.fn("FakeWechatArena.reportMiddleScore")(function* (input) {
          calls.push({ type: "arenaMiddleScore", input });
          if (outcomes.arenaMiddleScore !== undefined) {
            return yield* withTimeout(
              outcomes.arenaMiddleScore,
              options.timeout,
              (timedOut) => new WechatArenaError({ reason: timedOut }),
            );
          }
          return yield* innerArena.reportMiddleScore(input);
        }),
        reportFinalScore: Effect.fn("FakeWechatArena.reportFinalScore")(function* (input) {
          calls.push({ type: "arenaFinalScore", input });
          if (outcomes.arenaFinalScore !== undefined) {
            return yield* withTimeout(
              outcomes.arenaFinalScore,
              options.timeout,
              (timedOut) => new WechatArenaError({ reason: timedOut }),
            );
          }
          return yield* innerArena.reportFinalScore(input);
        }),
        openChallenge: Effect.fn("FakeWechatArena.openChallenge")(function* (challengeOptions) {
          calls.push({ type: "arenaOpenChallenge", options: challengeOptions });
          if (outcomes.arenaOpenChallenge !== undefined) {
            return yield* withTimeout(
              resolveOutcome(outcomes.arenaOpenChallenge),
              options.timeout,
              (timedOut) => new WechatArenaError({ reason: timedOut }),
            );
          }
          return yield* innerArena.openChallenge(challengeOptions);
        }),
        onChallengeStart: innerArena.onChallengeStart,
        consumePendingChallenge: innerArena.consumePendingChallenge,
        abortChallenge() {
          calls.push({ type: "arenaAbort" });
          innerArena.abortChallenge();
        },
      },
    };
  };

  const douyinServices: DouyinServicesApiContract = {
    anonymousLogin: Effect.fn("FakeDouyinServices.anonymousLogin")(function* () {
      calls.push({ type: "douyinAnonymousLogin" });
      return yield* withTimeout(
        resolveOutcome(outcomes.douyinAnonymousLogin),
        options.timeout,
        (timedOut) => new DouyinError({ reason: timedOut }),
      );
    }),
    hasSidebar: Effect.fn("FakeDouyinServices.hasSidebar")(function* () {
      calls.push({ type: "douyinHasSidebar" });
      if (outcomes.douyinHasSidebar !== undefined) {
        return yield* withTimeout(
          resolveOutcome(outcomes.douyinHasSidebar),
          options.timeout,
          (timedOut) => new DouyinError({ reason: timedOut }),
        );
      }
      return douyinHasSidebar;
    }),
    openSidebar: Effect.fn("FakeDouyinServices.openSidebar")(function* () {
      calls.push({ type: "douyinOpenSidebar" });
      if (outcomes.douyinOpenSidebar !== undefined) {
        yield* withTimeout(
          resolveOutcome(outcomes.douyinOpenSidebar),
          options.timeout,
          (timedOut) => new DouyinError({ reason: timedOut }),
        );
        return;
      }
      if (!douyinHasSidebar) {
        return yield* new DouyinError({ reason: new UnavailableReason({}) });
      }
    }),
    submitRank: Effect.fn("FakeDouyinServices.submitRank")(function* (score: number) {
      if (!Number.isInteger(score) || score < 0 || score > 2 ** 31 - 2) {
        throw new Error(`[platform-services] rank score ${score} is not 0 to 2^31 - 2`);
      }
      const epoch = restoreEpoch;
      const appEpoch = getAppEpoch();
      calls.push({ type: "douyinSubmitRank", score });
      yield* withTimeout(
        resolveOutcome(outcomes.douyinSubmitRank),
        options.timeout,
        (timedOut) => new DouyinError({ reason: timedOut }),
      );
      if (epoch !== restoreEpoch || appEpoch !== getAppEpoch()) return;
      douyinLastRankScore = score;
    }),
    showRank: Effect.fn("FakeDouyinServices.showRank")(function* (rankOptions: DouyinRankOptions) {
      calls.push({ type: "douyinShowRank", options: rankOptions });
      yield* withTimeout(
        resolveOutcome(outcomes.douyinShowRank),
        options.timeout,
        (timedOut) => new DouyinError({ reason: timedOut }),
      );
    }),
  };

  return {
    controller,
    attachApp(app) {
      attachedApp = app;
    },
    services: {
      login,
      share,
      entry: entryApi,
      profile,
      rewardedAd,
      interstitialAd,
      payment,
      privacy,
      leaderboard,
      updates,
      vibration,
      analytics,
      crashReporter,
      wechatServices,
      douyinServices,
    },
  };
}

function buildFakeContext(
  bundle: FakeBundle,
  options: FakeServicesOptions,
): Effect.Effect<Context.Context<FakeProvidedServices>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const cleanups: (() => void)[] = [];
    const onDispose = (cleanup: () => void) => cleanups.push(cleanup);
    const runFork = yield* FiberSet.makeRuntime<never, void, never>();
    const appOpt = yield* Effect.serviceOption(CurrentApp);
    if (Option.isSome(appOpt)) {
      bundle.attachApp(appOpt.value);
      onDispose(() => bundle.attachApp(undefined));
    }
    const registryOpt = yield* Effect.serviceOption(SandboxRegistry);
    if (Option.isSome(registryOpt)) {
      onDispose(registryOpt.value.register(bundle.controller));
    }
    const skip = (contract: Context.Key<any, any>): boolean =>
      options.without?.some((left) => left.key === contract.key) ?? false;

    let ctx = Context.empty().pipe(
      Context.add(FakeServicesControl, bundle.controller),
    ) as Context.Context<any>;
    const add = <Id, Api>(contract: Context.Key<Id, Api>, api: Api) => {
      if (!skip(contract)) ctx = Context.add(ctx, contract, api);
    };
    const { services } = bundle;
    add(Login, services.login);
    add(Share, services.share);
    add(Entry, services.entry);
    if (!skip(Profile)) add(Profile, services.profile(runFork, onDispose));
    add(RewardedAd, services.rewardedAd);
    add(InterstitialAd, services.interstitialAd);
    add(Payment, services.payment);
    add(Privacy, services.privacy);
    if (!skip(Leaderboard)) add(Leaderboard, services.leaderboard(onDispose));
    if (!skip(Updates)) add(Updates, services.updates(onDispose));
    add(Vibration, services.vibration);
    add(Analytics, services.analytics);
    add(CrashReporter, services.crashReporter);
    if (!skip(WechatServices)) add(WechatServices, services.wechatServices(onDispose));
    add(DouyinServices, services.douyinServices);

    if (cleanups.length > 0) {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]!();
        }),
      );
    }
    return ctx as Context.Context<FakeProvidedServices>;
  });
}

/**
 * Pure Effect test `Layer` providing fake platform services plus `FakeServicesControl`.
 * Works directly with `Effect.provide(fakeServicesLayer(...))` and `TestClock`.
 */
export function fakeServicesLayer(
  options: FakeServicesOptions = {},
): Layer.Layer<FakeProvidedServices> {
  return Layer.effectContext(
    Effect.suspend(() => buildFakeContext(createFakeBundle(options), options)),
  );
}

/** For development and tests: everything succeeds until told otherwise. */
export function fakeServices(options: FakeServicesOptions = {}): FakeServices {
  const bundle = createFakeBundle(options);
  const { controller, services } = bundle;
  const layer = Layer.effectContext(buildFakeContext(bundle, options));
  return {
    name: "platform-services",
    ...controller,
    layer,
    build(b) {
      const skip = (contract: Context.Key<any, any>): boolean =>
        options.without?.some((left) => left.key === contract.key) ?? false;
      const provide = <Id, Api>(contract: Context.Key<Id, Api>, api: Api) => {
        if (skip(contract)) return;
        b.provide(contract, {
          backend: "fake",
          capabilities: CAPABILITIES,
          layer: Layer.succeed(contract, api),
        });
      };
      const provideScoped = <Id, Api>(
        contract: Context.Key<Id, Api>,
        make: (onDispose: (cleanup: () => void) => void) => Api,
      ) => {
        if (skip(contract)) return;
        b.provide(contract, {
          backend: "fake",
          capabilities: CAPABILITIES,
          layer: Layer.effect(
            contract,
            Effect.gen(function* () {
              const cleanups: (() => void)[] = [];
              const value = make((cleanup) => cleanups.push(cleanup));
              if (cleanups.length > 0) {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]!();
                  }),
                );
              }
              return value;
            }),
          ),
        });
      };
      provide(FakeServicesControl, controller);
      provide(Login, services.login);
      provide(Share, services.share);
      provide(Entry, services.entry);
      if (!skip(Profile)) {
        b.provide(Profile, {
          backend: "fake",
          capabilities: CAPABILITIES,
          layer: Layer.effect(
            Profile,
            Effect.gen(function* () {
              const cleanups: (() => void)[] = [];
              const appOpt = yield* Effect.serviceOption(CurrentApp);
              const runFork = yield* FiberSet.makeRuntime<never, void, never>();
              if (Option.isSome(appOpt)) {
                bundle.attachApp(appOpt.value);
                cleanups.push(() => bundle.attachApp(undefined));
              }
              const value = services.profile(
                (eff) => (Option.isSome(appOpt) ? appOpt.value.fork(eff) : runFork(eff)),
                (cleanup) => cleanups.push(cleanup),
              );
              if (cleanups.length > 0) {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]!();
                  }),
                );
              }
              return value;
            }),
          ),
        });
      }
      provide(RewardedAd, services.rewardedAd);
      provide(InterstitialAd, services.interstitialAd);
      provide(Payment, services.payment);
      provide(Privacy, services.privacy);
      provideScoped(Leaderboard, services.leaderboard);
      provideScoped(Updates, services.updates);
      provide(Vibration, services.vibration);
      provide(Analytics, services.analytics);
      provide(CrashReporter, services.crashReporter);
      provideScoped(WechatServices, services.wechatServices);
      provide(DouyinServices, services.douyinServices);
      b.layer(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const appOpt = yield* Effect.serviceOption(CurrentApp);
            if (Option.isSome(appOpt)) {
              bundle.attachApp(appOpt.value);
              yield* Effect.addFinalizer(() => Effect.sync(() => bundle.attachApp(undefined)));
            }
            const registryOpt = yield* Effect.serviceOption(SandboxRegistry);
            if (Option.isSome(registryOpt)) {
              const unregister = registryOpt.value.register(controller);
              yield* Effect.addFinalizer(() => Effect.sync(unregister));
            }
          }),
        ),
      );
    },
  };
}
