import { Context, type Effect, type Result, Schema } from "effect";

import type {
  LeaderboardMeta,
  LeaderboardShowOptions,
  LeaderboardStyle,
} from "./openData/messages";

/**
 * Every service is optional: get it with `app.tryGet(Login)` and leave out the button when there is none.
 *
 * Asynchronous host calls return `Effect.Effect<A, E>` with `Schema.TaggedError` errors carrying a tagged `reason`
 * field so callers can recover selectively with `Effect.catchReason` / `Effect.catchReasons` / `Effect.unwrapReason`.
 * Mistakes in the game itself (e.g. an unconfigured ad placement or invalid order) remain defects.
 *
 * Results come from the player's device and can be forged. Anything of value is confirmed by your server.
 */

// ---------------------------------------------------------------------------
// Shared tagged error reasons (for `Effect.catchReason` / `Effect.catchReasons`)
// ---------------------------------------------------------------------------

/** The host refused for a reason the player did not choose. */
export class HostFailureReason extends Schema.TaggedError<HostFailureReason>()("HostFailure", {
  /** The host's error code, where it gives one. */
  hostCode: Schema.optional(Schema.Finite),
  /** The host's own words, for the developer. Not for players, logs or analytics: they may quote the request. */
  hostMessage: Schema.String,
}) {}

/** Not possible here or now; the host is fine. `hostCode` tells why, where the host does. */
export class UnavailableReason extends Schema.TaggedError<UnavailableReason>()("Unavailable", {
  hostCode: Schema.optional(Schema.Finite),
}) {}

/** The host did not answer within the configured timeout. */
export class TimedOutReason extends Schema.TaggedError<TimedOutReason>()("TimedOut", {
  timeoutMs: Schema.Finite,
}) {}

/** The player is not signed in to the host app and did not want to, or was not asked. */
export class DeniedReason extends Schema.TaggedError<DeniedReason>()("Denied", {}) {}

/** The player dismissed the flow (e.g. closed the payment or share sheet). */
export class CancelledReason extends Schema.TaggedError<CancelledReason>()("Cancelled", {}) {}

/** Another ad is on screen or loading, e.g. after a double tap. */
export class AdBusyReason extends Schema.TaggedError<AdBusyReason>()("Busy", {}) {}

/** The player did not agree to the privacy policy. Offer the rest of the game as usual. */
export class PrivacyDeniedReason extends Schema.TaggedError<PrivacyDeniedReason>()(
  "PrivacyDenied",
  {},
) {}

/** `hide` or another `show` came before the player had answered about privacy. */
export class SupersededReason extends Schema.TaggedError<SupersededReason>()("Superseded", {}) {}

/** The operation is not valid in the current lifecycle state (e.g. starting while already recording, or opening an arena challenge without a final score). */
export class InvalidStateReason extends Schema.TaggedError<InvalidStateReason>()("InvalidState", {
  state: Schema.String,
  detail: Schema.optional(Schema.String),
}) {}

// ---------------------------------------------------------------------------
// Domain tagged errors with typed `reason` unions
// ---------------------------------------------------------------------------

export class LoginError extends Schema.TaggedError<LoginError>()("LoginError", {
  reason: Schema.Union([DeniedReason, HostFailureReason, TimedOutReason]),
}) {}

export class PrivacyError extends Schema.TaggedError<PrivacyError>()("PrivacyError", {
  reason: Schema.Union([PrivacyDeniedReason, UnavailableReason, HostFailureReason, TimedOutReason]),
}) {}

export class ShareError extends Schema.TaggedError<ShareError>()("ShareError", {
  reason: Schema.Union([CancelledReason, HostFailureReason, TimedOutReason]),
}) {}

export class ProfileError extends Schema.TaggedError<ProfileError>()("ProfileError", {
  reason: Schema.Union([PrivacyDeniedReason, HostFailureReason, TimedOutReason]),
}) {}

export class AdError extends Schema.TaggedError<AdError>()("AdError", {
  reason: Schema.Union([UnavailableReason, AdBusyReason, HostFailureReason, TimedOutReason]),
}) {}

export class PaymentError extends Schema.TaggedError<PaymentError>()("PaymentError", {
  reason: Schema.Union([CancelledReason, UnavailableReason, HostFailureReason, TimedOutReason]),
}) {}

export class LeaderboardError extends Schema.TaggedError<LeaderboardError>()("LeaderboardError", {
  reason: Schema.Union([PrivacyDeniedReason, SupersededReason, HostFailureReason, TimedOutReason]),
}) {}

export class DouyinError extends Schema.TaggedError<DouyinError>()("DouyinError", {
  reason: Schema.Union([UnavailableReason, HostFailureReason, TimedOutReason]),
}) {}

export class WechatRecorderError extends Schema.TaggedError<WechatRecorderError>()(
  "WechatRecorderError",
  {
    reason: Schema.Union([
      UnavailableReason,
      InvalidStateReason,
      HostFailureReason,
      TimedOutReason,
    ]),
  },
) {}

export class WechatPosterTopicError extends Schema.TaggedError<WechatPosterTopicError>()(
  "WechatPosterTopicError",
  {
    reason: Schema.Union([CancelledReason, UnavailableReason, HostFailureReason, TimedOutReason]),
  },
) {}

export class WechatArenaError extends Schema.TaggedError<WechatArenaError>()("WechatArenaError", {
  reason: Schema.Union([
    CancelledReason,
    UnavailableReason,
    InvalidStateReason,
    HostFailureReason,
    TimedOutReason,
  ]),
}) {}

// ---------------------------------------------------------------------------
// Service contracts (`Context.Service` with `@takten/platform-services/<Name>`)
// ---------------------------------------------------------------------------

/**
 * `code` is a one-time code, valid for minutes. Send it to your server, which exchanges it for the player's id with
 * the app secret; it proves nothing by itself. Never store or log it.
 */
export interface LoginSuccess {
  readonly code: string;
}

export interface LoginApi {
  /**
   * WeChat never shows anything. Douyin asks a player who is not signed in to the host app, unless `ask` is false
   * (default true).
   */
  login(options?: { readonly ask?: boolean }): Effect.Effect<LoginSuccess, LoginError>;
}
export class Login extends Context.Service<Login, LoginApi>()("@takten/platform-services/Login") {}

export type PrivacyStatus = "granted" | "denied" | "unneeded" | "undecided";
export type PrivacyGranted = "granted" | "unneeded";

export interface PrivacyRequest {
  /**
   * What `ensure` was given, or "profile" for the button of `Profile`; undefined when the host asks because of another
   * call the game made itself.
   */
  readonly reason: string | undefined;
  /** Call it from the touch handler of the player's button: hosts refuse it without a touch. The first call counts. */
  answer(agreed: boolean): void;
}

/**
 * Consent to the privacy policy that the game declared in the host's console. Services that need it ask by themselves
 * and fail with `PrivacyDenied` if the player refuses. Ask yourself only before handling personal data without a service.
 *
 * Missing where the host has no such call: old WeChat clients, which restrict nothing, and Douyin (unverified).
 */
export interface PrivacyApi {
  /** Without asking. `"undecided"`: the next `ensure` asks the player. */
  status(): Effect.Effect<PrivacyStatus, PrivacyError>;
  /**
   * Asks the player if needed. `reason` is a name for the dialog to choose its text by; the services use `"friends"`.
   * Calls at the same time share one dialog. After a refusal nobody is asked again until the game restarts, unless
   * `again` is true: for a button with which the player changes their mind.
   */
  ensure(
    reason: string,
    options?: { readonly again?: boolean },
  ): Effect.Effect<PrivacyGranted, PrivacyError>;
  /**
   * Draws the dialog of the game: what the data is for, a link that calls `openPolicy`, agree and refuse. Without it
   * the host shows its own, if that was switched on in its console.
   */
  setPrompt(show: (request: PrivacyRequest) => void): void;
  openPolicy(): Effect.Effect<void, PrivacyError>;
}
export class Privacy extends Context.Service<Privacy, PrivacyApi>()(
  "@takten/platform-services/Privacy",
) {}

export interface ShareContent {
  readonly title?: string;
  /** A package path or URL. Douyin shows the approved template from the config instead. */
  readonly imageUrl?: string;
  /** Who opens the shared card has these in `Entry`. Anyone can edit them: validate on your server. */
  readonly query?: Readonly<Record<string, string>>;
}

/**
 * - `"opened"`: the share sheet opened (WeChat never tells what the player did there, so do not reward it as a share).
 * - `"shared"`: the host says it was shared (Douyin).
 */
export type ShareOutcome = "opened" | "shared";

export interface ShareApi {
  /** Call it from a touch handler; hosts refuse it otherwise. */
  share(content: ShareContent): Effect.Effect<ShareOutcome, ShareError>;
  /** What the share entry of the host's own menu sends; asked each time the player uses it. */
  setMenuContent(content: () => ShareContent): void;
}
export class Share extends Context.Service<Share, ShareApi>()("@takten/platform-services/Share") {}

/** How the player came into the game. Anyone can edit a link: validate what `query` says on your server. */
export interface EntryInfo {
  /** Of the link or card; empty for any other way. */
  readonly query: Readonly<Record<string, string>>;
  /** The host's own number for the place, e.g. "1007" for a card in a WeChat chat. */
  readonly scene?: string;
  /** WeChat group share ticket when launched or re-entered from a group chat card. */
  readonly shareTicket?: string;
  /** "sidebar": Douyin's sidebar, for whose use the review wants a reward. */
  readonly from: "sidebar" | "other";
}

export interface EntryApi {
  /** The last time: the launch, or the return from the background. */
  readonly current: EntryInfo;
  /**
   * Calls `listener` now with `current`, then each time the player comes back, once per visit. How often a visit is
   * rewarded, e.g. once a day, is up to your server or save. Returns the function that stops it.
   */
  onEnter(listener: (entry: EntryInfo) => void): () => void;
}
export class Entry extends Context.Service<Entry, EntryApi>()("@takten/platform-services/Entry") {}

/** `avatarUrl` is "" for a player without a picture. Both can change and are personal data: never log them. */
export interface PlayerProfile {
  readonly name: string;
  readonly avatarUrl: string;
}

export type ProfileResult = Result.Result<PlayerProfile, ProfileError>;

/** The player's name and picture in the host app. Have a name and a picture of your own for everybody who refuses. */
export interface ProfileApi {
  /** Without asking: `undefined` unless the player has agreed before. */
  known(): Effect.Effect<PlayerProfile | undefined, ProfileError>;
  /**
   * For a button "use my name and picture". WeChat only tells after a tap on a button of its own, so an invisible one is
   * laid over `area` (canvas CSS px), above everything the game draws. Other hosts ask when `press` is called: call it
   * when your button is pressed. Remove it when the button moves, is covered or goes away.
   */
  button(
    area: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    },
    done: (result: ProfileResult) => void,
  ): { press(): void; remove(): void };
}
export class Profile extends Context.Service<Profile, ProfileApi>()(
  "@takten/platform-services/Profile",
) {}

/**
 * - `"completed"`: the host says the ad was watched to the end. A modified client can claim this, so for rewards of
 *   value let the server grant them, with its own limits per player and day.
 * - `"closed-early"`: the player closed the ad before the end.
 */
export type RewardedAdOutcome = "completed" | "closed-early";

/** `"none"`: there is no ad now, or `preload` was not called. */
export type AdState = "loading" | "ready" | "none";

export interface RewardedAdApi {
  /** Starts loading, so that `show` is quick. After `"none"` it tries again: call it whenever the menu opens. */
  preload(placement: string): void;
  /** Show the button while it is `"ready"`. */
  state(placement: string): AdState;
  /** Calls `listener` after every change of a state. Returns the function that stops it. */
  onState(listener: (placement: string, state: AdState) => void): () => void;
  /** Completes when the ad is gone. Pause the game meanwhile: hosts do not always report the game as hidden. */
  show(placement: string): Effect.Effect<RewardedAdOutcome, AdError>;
}
export class RewardedAd extends Context.Service<RewardedAd, RewardedAdApi>()(
  "@takten/platform-services/RewardedAd",
) {}

export interface InterstitialAdApi {
  preload(placement: string): void;
  show(placement: string): Effect.Effect<void, AdError>;
}
export class InterstitialAd extends Context.Service<InterstitialAd, InterstitialAdApi>()(
  "@takten/platform-services/InterstitialAd",
) {}

export interface PaymentOrder {
  /** Created by your server for this purchase, unique. The host's payment notice to the server carries it. */
  readonly orderId: string;
  /** How many units of the game currency configured with the host. Only certain total prices are allowed. */
  readonly quantity: number;
}

export interface PaymentApi {
  /**
   * Succeeds when the host accepted the payment (not proof that it was paid: confirm with your server).
   * Fails with `PaymentError` (`Cancelled`, `Unavailable`, `HostFailure`, `TimedOut`).
   */
  pay(order: PaymentOrder): Effect.Effect<void, PaymentError>;
}
export class Payment extends Context.Service<Payment, PaymentApi>()(
  "@takten/platform-services/Payment",
) {}

/** Options for storing period-scoped scores and compact metadata under a fixed board key. */
export interface LeaderboardSubmitOptions {
  /** Optional period identifier (e.g. `"2026W12"`) stored under the fixed board key so prior periods are filtered out without key sprawl. */
  readonly periodId?: string;
  /** Compact metadata rendered in the open data context (e.g. `badge`, `badgeColor`, `subtitle`, or structured fields). Must fit within the host's 1024 B KV limit. */
  readonly meta?: LeaderboardMeta;
  /** Optional numeric tie-breaker tuple evaluated descending after `score` (negate lower-is-better metrics). */
  readonly tieBreak?: readonly number[];
}

/** Shared-canvas lifecycle events for driving throttled GPU texture uploads without per-frame polling. */
export type LeaderboardCanvasEvent =
  | {
      readonly type: "show";
      readonly board: string;
      readonly width: number;
      readonly height: number;
      readonly dpr: number;
    }
  | { readonly type: "scroll"; readonly by: number }
  | { readonly type: "hide" };

/**
 * Scores among friends or WeChat groups. Only the host's open data context, a separate script, may read friends' data;
 * it draws the list on a canvas it shares with the game. The package ships that script as `@takten/platform-services/open-data`.
 */
export interface LeaderboardApi {
  /**
   * Replaces the player's score; hosts do not keep the best one. Friends see what the client sends, so rank anything
   * of value on your server instead.
   */
  submit(
    board: string,
    score: number,
    options?: LeaderboardSubmitOptions,
  ): Effect.Effect<void, LeaderboardError>;
  /**
   * Asks the open data context to draw `board` and returns the shared canvas.
   * Draw the canvas in the game and upload it again while it is visible; it cannot be read back.
   */
  show(
    board: string,
    size: { readonly width: number; readonly height: number },
    style?: LeaderboardStyle,
    options?: LeaderboardShowOptions,
  ): Effect.Effect<HTMLCanvasElement, LeaderboardError>;
  /** Moves the list by pixels of the canvas, down if positive, as far as it goes. */
  scroll(by: number): void;
  hide(): void;
  /** Subscribes to open/scroll/hide events so renderers can drive dirty-window texture uploads. */
  onCanvasEvent(listener: (event: LeaderboardCanvasEvent) => void): () => void;
}
export class Leaderboard extends Context.Service<Leaderboard, LeaderboardApi>()(
  "@takten/platform-services/Leaderboard",
) {}

export type VibrationStrength = "light" | "medium" | "heavy" | "long";

export interface VibrationApi {
  /** Does nothing on devices that cannot vibrate. Douyin has one short strength for the first three. */
  vibrate(strength: VibrationStrength): void;
}
export class Vibration extends Context.Service<Vibration, VibrationApi>()(
  "@takten/platform-services/Vibration",
) {}

export interface AnalyticsApi {
  /** Events are defined in the host's console first. Never put names, ids or codes of players in `data`. */
  track(event: string, data?: Readonly<Record<string, string | number | boolean>>): void;
}
export class Analytics extends Context.Service<Analytics, AnalyticsApi>()(
  "@takten/platform-services/Analytics",
) {}

/**
 * A new version of the game that the host downloaded while the old one runs. Without `restart` it is used from the next
 * cold start on. Nothing appears by itself: offer it in the main menu, never during a run.
 */
export interface UpdatesApi {
  /** Look at it when the main menu opens. */
  readonly ready: boolean;
  /** For a menu that is already open. Returns the function that stops it. */
  onReady(listener: () => void): () => void;
  /** Ends the game at once and starts the new version. Store everything first. */
  restart(): void;
}
export class Updates extends Context.Service<Updates, UpdatesApi>()(
  "@takten/platform-services/Updates",
) {}

/**
 * Sends errors to the host's log console. Uncaught errors and rejections are reported by themselves. Each distinct error
 * is sent once per run, up to a limit, so one that repeats every frame does not flood the log. Only the type of the error
 * and the places in the code are sent: a message can hold a login code or a player's name, and no filter finds them all.
 */
export interface CrashReporterApi {
  /** `where` is sent as it is; use a fixed text. */
  report(error: unknown, where?: string): void;
}
export class CrashReporter extends Context.Service<CrashReporter, CrashReporterApi>()(
  "@takten/platform-services/CrashReporter",
) {}

// ---------------------------------------------------------------------------
// WeChat growth capabilities: GameRecorder, PosterTopic, Arena (RankManager)
// ---------------------------------------------------------------------------

export type WechatRecorderTier = "high" | "medium" | "disabled";
export type WechatRecorderState = "idle" | "recording" | "paused" | "stopped" | "aborted";
export type WechatRecorderAbortReason = "user" | "memoryWarning" | "frameBudget" | "error";
export type WechatRecorderTimeRange = readonly [startMs: number, endMs: number];

export interface WechatRecorderProfile {
  readonly tier: WechatRecorderTier;
  readonly fps: number;
  readonly bitrate: number;
  readonly gop: number;
}

export interface WechatRecorderStartOptions {
  /** Set `true` when game audio is muted so iOS `hookBgm` is disabled and a local BGM track can be mixed on share. */
  readonly muted?: boolean;
  /** Override max segment duration in seconds (clamped to `[5, 150]`). */
  readonly durationSec?: number;
}

export interface WechatRecorderClipInfo {
  readonly durationMs: number;
  readonly hasHighlight: boolean;
  readonly usedHookBgm: boolean;
}

export interface WechatHighlightClip {
  readonly title: string;
  readonly desc?: string;
  readonly query?: Readonly<Record<string, string>> | string;
  readonly timeRange: readonly WechatRecorderTimeRange[];
  /** Local BGM path used when `hookBgm` was not active. */
  readonly bgm?: string;
  readonly volume?: number;
  readonly atempo?: number;
  readonly audioMix?: boolean;
}

/**
 * WeChat `wx.getGameRecorder` wrapper with device-tier auto-gating, strict single-segment state machine
 * (preventing host errors 22143/22153), frame-time & memory circuit breakers, and synchronous share-editor launch.
 */
export interface WechatGameRecorderApi {
  /** Resolved device profile (`tier: "disabled"` automatically disables recording on low-end devices). */
  readonly profile: WechatRecorderProfile;
  /** Whether recording is currently allowed (supported by host, tier not disabled, not circuit-broken). */
  isSupported(): boolean;
  state(): WechatRecorderState;
  /** Active recorded milliseconds excluding paused time, calibrated by native `timeUpdate`. */
  activeRecMs(): number;
  /** Whether a stopped clip meets the minimum highlight duration and is ready for `openShareEditor`. */
  hasHighlight(): boolean;
  onState(listener: (state: WechatRecorderState) => void): () => void;
  start(options?: WechatRecorderStartOptions): Effect.Effect<void, WechatRecorderError>;
  pause(): Effect.Effect<void, WechatRecorderError>;
  resume(): Effect.Effect<void, WechatRecorderError>;
  /** Stops recording and locks the clip for sharing (`recording | paused -> stopped`). */
  stop(): Effect.Effect<WechatRecorderClipInfo, WechatRecorderError>;
  /** Discards an active segment back to `"idle"` without tripping circuit breakers (e.g. floor transition). */
  rollingReset(): void;
  /** Immediately aborts recording; `"memoryWarning"` breaks the session and `"frameBudget"` breaks the current run. */
  abort(reason?: WechatRecorderAbortReason): void;
  /** Clears a locked clip / aborted state back to `"idle"` and resets the per-run `"frameBudget"` breaker. */
  clearClip(): void;
  /** Hot-path presentation frame-time hook for baseline learning and frame-budget circuit breaking. */
  reportFrameTime(frameMs: number): void;
  /**
   * Opens WeChat's native clip editor (`wx.operateGameRecorderVideo`).
   * Invokes the host synchronously on fiber start so it stays inside the player's touch handler stack.
   */
  openShareEditor(clip: WechatHighlightClip): Effect.Effect<void, WechatRecorderError>;
}

export interface WechatPosterTopicRequest {
  readonly query?: Readonly<Record<string, string>>;
  readonly extraData?: Readonly<Record<string, unknown>>;
  /** Share card title used when degrading to `wx.shareAppMessage` on older base libraries. */
  readonly fallbackTitle?: string;
  /** Share card image path/URL (e.g. a poster exported to a temp file) used on fallback. */
  readonly fallbackImageUrl?: string;
  /** Whether to degrade to `wx.shareAppMessage` when `openPhotoTopicView` is missing or fails non-cancel. Default `true`. */
  readonly allowShareFallback?: boolean;
}

export type WechatPosterTopicOutcome =
  | { readonly mode: "photoTopic" }
  | {
      readonly mode: "shareFallback";
      readonly reason: "unsupported" | "nativeFailed";
      readonly imageUrl?: string;
    };

/** WeChat photo-topic view (`wx.openPhotoTopicView`) with capability detection and explicit fallback result. */
export interface WechatPosterTopicApi {
  /** True when either native `openPhotoTopicView` or fallback `shareAppMessage` is available. */
  isAvailable(): boolean;
  /** True only when native `wx.openPhotoTopicView` exists on this client. */
  supportsNative(): boolean;
  open(
    request: WechatPosterTopicRequest,
  ): Effect.Effect<WechatPosterTopicOutcome, WechatPosterTopicError>;
}

export interface WechatArenaScoreInput {
  readonly scoreKey: string;
  readonly score: number;
  readonly subScoreKey?: number;
}

export interface WechatArenaChallengeOptions {
  readonly scoreKey: string;
  readonly subScoreKey?: number;
  readonly title?: string;
  readonly imageUrl?: string;
  /** Target score included in fallback share query (defaults to the last reported final score for this key). */
  readonly targetScore?: number;
  /** Additional query parameters merged into fallback share cards. */
  readonly extraQuery?: Readonly<Record<string, string>>;
  /** Whether to degrade to `wx.shareAppMessage` when native `RankManager` is unavailable. Default `true`. */
  readonly allowShareFallback?: boolean;
}

export type WechatArenaChallengeOutcome =
  { readonly mode: "rankManager" } | { readonly mode: "shareFallback"; readonly query: string };

export interface WechatArenaChallengeLaunch {
  readonly scoreKey: string;
  readonly subScoreKey?: number;
  readonly targetScore?: number;
  readonly source: "wx_rank_manager" | "share_query_fallback";
}

/**
 * WeChat `wx.getRankManager` arena challenge wrapper (base library >= 3.14.2) with login gating,
 * strict one-to-one `reportFinalScore -> openChallenge` ticketing, and share-card fallback on older clients.
 */
export interface WechatArenaApi {
  /** True when `wx.getRankManager()` is supported by this client. */
  readonly nativeSupported: boolean;
  reportMiddleScore(input: WechatArenaScoreInput): Effect.Effect<void, WechatArenaError>;
  reportFinalScore(input: WechatArenaScoreInput): Effect.Effect<void, WechatArenaError>;
  openChallenge(
    options: WechatArenaChallengeOptions,
  ): Effect.Effect<WechatArenaChallengeOutcome, WechatArenaError>;
  /** Subscribes to incoming challenge launches (native or fallback share query), replaying any queued launch once. */
  onChallengeStart(listener: (launch: WechatArenaChallengeLaunch) => void): () => void;
  /** Pops any queued launch that arrived before a listener subscribed. */
  consumePendingChallenge(): WechatArenaChallengeLaunch | undefined;
  /** Cancels the current arena run and invalidates any unconsumed challenge ticket. */
  abortChallenge(): void;
}

/** What only WeChat has. `app.tryGet(WechatServices)` is undefined elsewhere. */
export interface WechatServicesApiContract {
  /** Adds "share to Moments" to the host's menu (Android only, by its documentation). */
  setTimelineContent(content: () => ShareContent): void;
  /**
   * Buys an item directly. Your server builds and signs all three values with keys that never reach the client; see
   * `wx.requestMidasPaymentGameItem`.
   */
  payForItem(signed: {
    readonly signData: string;
    readonly paySig: string;
    readonly signature: string;
  }): Effect.Effect<void, PaymentError>;
  /** For messages of your own to the open data context. */
  postToOpenDataContext(message: Readonly<Record<string, unknown>>): void;
  readonly recorder: WechatGameRecorderApi;
  readonly posterTopic: WechatPosterTopicApi;
  readonly arena: WechatArenaApi;
}
export class WechatServices extends Context.Service<WechatServices, WechatServicesApiContract>()(
  "@takten/platform-services/WechatServices",
) {}

export interface DouyinRankOptions {
  readonly period: "day" | "week" | "month" | "all";
  readonly title?: string;
  /** Shown after each score, e.g. a unit. */
  readonly suffix?: string;
}

/** What only Douyin has. `app.tryGet(DouyinServices)` is undefined elsewhere. */
export interface DouyinServicesApiContract {
  /** Identifies the device without a sign-in. Like a login code: for your server only, never logged. */
  anonymousLogin(): Effect.Effect<LoginSuccess, DouyinError>;
  /** Whether this client has the sidebar that players can come back through. */
  hasSidebar(): Effect.Effect<boolean, DouyinError>;
  openSidebar(): Effect.Effect<void, DouyinError>;
  /** The ranking Douyin draws itself, without an open data context. `score` is a whole number from 0 to 2^31 - 2. */
  submitRank(score: number): Effect.Effect<void, DouyinError>;
  showRank(options: DouyinRankOptions): Effect.Effect<void, DouyinError>;
}
export class DouyinServices extends Context.Service<DouyinServices, DouyinServicesApiContract>()(
  "@takten/platform-services/DouyinServices",
) {}
