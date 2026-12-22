import {
  WECHAT_MAX_ITEM_BYTES,
  WECHAT_MAX_TOTAL_BYTES,
  WECHAT_WARNING_ITEM_BYTES,
  utf8Length,
  type SandboxStorage,
} from "@takten/platform";
import type { JsonValue } from "@takten/scene";
import { Effect } from "effect";

import type {
  InspectKvEntry,
  InspectLeaderboardView,
  InspectLockEntry,
  InspectStepResult,
  SandboxControlCommand,
  SandboxControlResult,
} from "../../sandboxServer";
import type { HttpWriteMethod, NetworkCallRecord, NetworkChannel } from "./liveDevGuard";
import {
  AdError,
  Analytics,
  CancelledReason,
  CrashReporter,
  DeniedReason,
  DouyinError,
  DouyinServices,
  Entry,
  HostFailureReason,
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
  TimedOutReason,
  Updates,
  Vibration,
  WechatRecorderError,
  WechatServices,
  diffSaves,
  inspectSave,
  type FakeCall,
  type FakeServicesController,
  type Inspection,
  type SaveDifference,
  type SaveKind,
} from "./sandboxDeps";

export type QuotaSeverity = "ok" | "warn" | "over";

export interface StorageItemView {
  readonly key: string;
  readonly bytes: number;
  readonly severity: QuotaSeverity;
  readonly preview: string;
  readonly inspection: Inspection | undefined;
}

export interface DualRecordDiffView {
  readonly prefix: string;
  readonly slot0Bytes: number | null;
  readonly slot1Bytes: number | null;
  readonly slot0Rev: number | null;
  readonly slot1Rev: number | null;
  readonly activeSlot: 0 | 1 | null;
  readonly diffs: readonly SaveDifference[];
}

export interface SandboxStorageView {
  readonly usedBytes: number;
  readonly maxTotalBytes: number;
  readonly maxItemBytes: number;
  readonly warningItemBytes: number;
  readonly quotaSeverity: QuotaSeverity;
  readonly faults: {
    readonly quotaFull: boolean;
    readonly halfWriteArmed: boolean;
    readonly powerLost: boolean;
  };
  readonly items: readonly StorageItemView[];
  readonly dualRecords: readonly DualRecordDiffView[];
}

export type ServiceOutcomePreset = "success" | "cancelled" | "timed_out" | "error";

export type PlatformContractId =
  | "Login"
  | "Privacy"
  | "Share"
  | "Entry"
  | "Profile"
  | "RewardedAd"
  | "InterstitialAd"
  | "Payment"
  | "Leaderboard"
  | "Vibration"
  | "Analytics"
  | "Updates"
  | "CrashReporter"
  | "WechatServices"
  | "DouyinServices";

export interface PlatformContractSpec {
  readonly id: PlatformContractId;
  readonly serviceKey: string;
  readonly callTypes: readonly FakeCall["type"][];
  readonly supportsPresets: boolean;
}

export interface PlatformContractRowView {
  readonly id: PlatformContractId;
  readonly available: boolean;
  readonly callCount: number;
  readonly preset: ServiceOutcomePreset;
  readonly supportsPresets: boolean;
  readonly summary: string;
}

export interface PlatformServicesView {
  readonly contracts: readonly PlatformContractRowView[];
  readonly recentCalls: readonly FakeCall[];
  readonly state: Record<string, JsonValue>;
}

/** Matrix covering all 15 `@takten/platform-services` contracts. */
export const PLATFORM_CONTRACT_MATRIX: readonly PlatformContractSpec[] = [
  { id: "Login", serviceKey: Login.key, callTypes: ["login"], supportsPresets: true },
  { id: "Privacy", serviceKey: Privacy.key, callTypes: ["openPolicy"], supportsPresets: false },
  { id: "Share", serviceKey: Share.key, callTypes: ["share"], supportsPresets: true },
  { id: "Entry", serviceKey: Entry.key, callTypes: [], supportsPresets: false },
  { id: "Profile", serviceKey: Profile.key, callTypes: [], supportsPresets: true },
  {
    id: "RewardedAd",
    serviceKey: RewardedAd.key,
    callTypes: ["rewardedAd"],
    supportsPresets: true,
  },
  {
    id: "InterstitialAd",
    serviceKey: InterstitialAd.key,
    callTypes: ["interstitialAd"],
    supportsPresets: true,
  },
  {
    id: "Payment",
    serviceKey: Payment.key,
    callTypes: ["payment", "payForItem"],
    supportsPresets: true,
  },
  {
    id: "Leaderboard",
    serviceKey: Leaderboard.key,
    callTypes: ["submitScore", "postToOpenDataContext"],
    supportsPresets: true,
  },
  { id: "Vibration", serviceKey: Vibration.key, callTypes: ["vibrate"], supportsPresets: false },
  { id: "Analytics", serviceKey: Analytics.key, callTypes: ["track"], supportsPresets: false },
  { id: "Updates", serviceKey: Updates.key, callTypes: ["restart"], supportsPresets: false },
  {
    id: "CrashReporter",
    serviceKey: CrashReporter.key,
    callTypes: ["crash"],
    supportsPresets: false,
  },
  {
    id: "WechatServices",
    serviceKey: WechatServices.key,
    callTypes: [
      "recorderStart",
      "recorderPause",
      "recorderResume",
      "recorderStop",
      "recorderAbort",
      "recorderOpenShareEditor",
      "openPosterTopic",
      "arenaMiddleScore",
      "arenaFinalScore",
      "arenaOpenChallenge",
      "arenaAbort",
    ],
    supportsPresets: true,
  },
  {
    id: "DouyinServices",
    serviceKey: DouyinServices.key,
    callTypes: [
      "douyinAnonymousLogin",
      "douyinHasSidebar",
      "douyinOpenSidebar",
      "douyinSubmitRank",
      "douyinShowRank",
    ],
    supportsPresets: true,
  },
];

export function itemQuotaSeverity(bytes: number): QuotaSeverity {
  if (bytes > WECHAT_MAX_ITEM_BYTES) return "over";
  if (bytes >= WECHAT_WARNING_ITEM_BYTES) return "warn";
  return "ok";
}

function parseJsonBody(text: string): unknown {
  const trimmed = text.trim();
  const nl = trimmed.indexOf("\n");
  const candidate = nl >= 0 && trimmed.startsWith("#") ? trimmed.slice(nl + 1).trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    return trimmed;
  }
}

function collectJsonDiff(
  path: string,
  before: unknown,
  after: unknown,
  out: SaveDifference[],
): void {
  if (Object.is(before, after)) return;
  if (
    before !== null &&
    after !== null &&
    typeof before === "object" &&
    typeof after === "object" &&
    !Array.isArray(before) &&
    !Array.isArray(after)
  ) {
    const a = before as Record<string, unknown>;
    const b = after as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of [...keys].sort()) {
      collectJsonDiff(path ? `${path}.${key}` : key, a[key], b[key], out);
    }
    return;
  }
  out.push({ path: path || "$", before, after });
}

function diffDualPair(
  text0: string | undefined,
  text1: string | undefined,
  insp0: Inspection | undefined,
  insp1: Inspection | undefined,
  kinds: readonly SaveKind<never>[],
): readonly SaveDifference[] {
  if (text0 === undefined || text1 === undefined) {
    return text0 === text1
      ? []
      : [{ path: "presence", before: text0 !== undefined, after: text1 !== undefined }];
  }
  const saveName = insp0?.save ?? insp1?.save;
  const kind = saveName ? kinds.find((k) => k.name === saveName) : undefined;
  if (kind && insp0?.intact && insp1?.intact) {
    try {
      return diffSaves(kind, text0, text1);
    } catch {
      // Fallback to raw JSON structural diff when custom runtime payload format differs.
    }
  }
  const diffs: SaveDifference[] = [];
  collectJsonDiff("", parseJsonBody(text0), parseJsonBody(text1), diffs);
  return diffs;
}

/** Inspects live `SandboxStorage` entries, UTF-8 byte quotas, injected faults, and `DualRecord` / `@takten/save` diffs. */
export function inspectSandboxStorage(
  storage: SandboxStorage,
  kinds: readonly SaveKind<never>[] = [],
): SandboxStorageView {
  const snapshot = storage.entries();
  const rawInspect = storage.inspect() as {
    readonly usedBytes?: number;
    readonly faults?: {
      readonly quotaFull?: boolean;
      readonly halfWriteArmed?: boolean;
      readonly powerLost?: boolean;
    };
  };

  let usedBytes = 0;
  const items: StorageItemView[] = [];
  const sortedKeys = [...snapshot.keys()].sort();
  const inspections = new Map<string, Inspection | undefined>();

  for (const key of sortedKeys) {
    const text = snapshot.get(key)!;
    const bytes = utf8Length(text);
    usedBytes += bytes;
    const inspection = inspectSave(text);
    inspections.set(key, inspection);
    items.push({
      key,
      bytes,
      severity: itemQuotaSeverity(bytes),
      preview: text.length > 160 ? `${text.slice(0, 160)}…` : text,
      inspection,
    });
  }

  const prefixes = new Set<string>();
  for (const key of sortedKeys) {
    if (key.endsWith("/0") || key.endsWith("/1")) {
      prefixes.add(key.slice(0, -2));
    }
  }

  const dualRecords: DualRecordDiffView[] = [...prefixes].sort().map((prefix) => {
    const k0 = `${prefix}/0`;
    const k1 = `${prefix}/1`;
    const text0 = snapshot.get(k0);
    const text1 = snapshot.get(k1);
    const insp0 = inspections.get(k0);
    const insp1 = inspections.get(k1);
    const rev0 = insp0?.rev ?? null;
    const rev1 = insp1?.rev ?? null;
    let activeSlot: 0 | 1 | null = null;
    if (text0 !== undefined && text1 === undefined) activeSlot = 0;
    else if (text1 !== undefined && text0 === undefined) activeSlot = 1;
    else if (rev0 !== null && rev1 !== null) {
      activeSlot = rev1 >= rev0 ? 1 : 0;
    } else if (text0 !== undefined) {
      activeSlot = 0;
    }

    return {
      prefix,
      slot0Bytes: text0 !== undefined ? utf8Length(text0) : null,
      slot1Bytes: text1 !== undefined ? utf8Length(text1) : null,
      slot0Rev: rev0,
      slot1Rev: rev1,
      activeSlot,
      diffs: diffDualPair(text0, text1, insp0, insp1, kinds),
    };
  });

  const quotaSeverity: QuotaSeverity =
    usedBytes > WECHAT_MAX_TOTAL_BYTES
      ? "over"
      : usedBytes >= Math.floor(WECHAT_MAX_TOTAL_BYTES * 0.8)
        ? "warn"
        : "ok";

  return {
    usedBytes: rawInspect.usedBytes ?? usedBytes,
    maxTotalBytes: WECHAT_MAX_TOTAL_BYTES,
    maxItemBytes: WECHAT_MAX_ITEM_BYTES,
    warningItemBytes: WECHAT_WARNING_ITEM_BYTES,
    quotaSeverity,
    faults: {
      quotaFull: rawInspect.faults?.quotaFull ?? false,
      halfWriteArmed: rawInspect.faults?.halfWriteArmed ?? false,
      powerLost: rawInspect.faults?.powerLost ?? false,
    },
    items,
    dualRecords,
  };
}

/** Captures a shallow clone of default `FakeOutcomes` for resetting to `"success"`. */
export type OutcomeDefaults = Readonly<Record<keyof FakeServicesController["outcomes"], unknown>>;

export function snapshotOutcomeDefaults(controller: FakeServicesController): OutcomeDefaults {
  return { ...controller.outcomes } as OutcomeDefaults;
}

/** Applies a failure/cancel/timeout/success preset to a contract on `FakeServicesController`. */
export function applyContractOutcomePreset(
  controller: FakeServicesController,
  defaults: OutcomeDefaults,
  contractId: PlatformContractId,
  preset: ServiceOutcomePreset,
): void {
  const { outcomes } = controller;
  const reset = <K extends keyof FakeServicesController["outcomes"]>(key: K) => {
    (outcomes as unknown as Record<string, unknown>)[key] = defaults[key];
  };

  switch (contractId) {
    case "Login": {
      if (preset === "success") reset("login");
      else if (preset === "cancelled") {
        outcomes.login = Effect.fail(new LoginError({ reason: new DeniedReason() }));
      } else if (preset === "timed_out") {
        outcomes.login = Effect.fail(
          new LoginError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.login = Effect.fail(
          new LoginError({
            reason: new HostFailureReason({ hostMessage: "simulated login error" }),
          }),
        );
      }
      return;
    }
    case "Share": {
      if (preset === "success") reset("share");
      else if (preset === "cancelled") {
        outcomes.share = Effect.fail(new ShareError({ reason: new CancelledReason() }));
      } else if (preset === "timed_out") {
        outcomes.share = Effect.fail(
          new ShareError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.share = Effect.fail(
          new ShareError({
            reason: new HostFailureReason({ hostMessage: "simulated share error" }),
          }),
        );
      }
      return;
    }
    case "Profile": {
      if (preset === "success") reset("profile");
      else if (preset === "cancelled") {
        outcomes.profile = Effect.fail(
          new ProfileError({ reason: new HostFailureReason({ hostMessage: "cancelled" }) }),
        );
      } else if (preset === "timed_out") {
        outcomes.profile = Effect.fail(
          new ProfileError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.profile = Effect.fail(
          new ProfileError({
            reason: new HostFailureReason({ hostMessage: "simulated profile error" }),
          }),
        );
      }
      return;
    }
    case "RewardedAd": {
      if (preset === "success") reset("rewardedAd");
      else if (preset === "cancelled") {
        outcomes.rewardedAd = "closed-early";
      } else if (preset === "timed_out") {
        outcomes.rewardedAd = Effect.fail(
          new AdError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.rewardedAd = Effect.fail(
          new AdError({ reason: new HostFailureReason({ hostMessage: "simulated ad error" }) }),
        );
      }
      return;
    }
    case "InterstitialAd": {
      if (preset === "success") reset("interstitialAd");
      else if (preset === "cancelled" || preset === "error") {
        outcomes.interstitialAd = Effect.fail(
          new AdError({
            reason: new HostFailureReason({ hostMessage: "simulated interstitial error" }),
          }),
        );
      } else {
        outcomes.interstitialAd = Effect.fail(
          new AdError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      }
      return;
    }
    case "Payment": {
      if (preset === "success") {
        reset("payment");
        reset("payForItem");
      } else if (preset === "cancelled") {
        outcomes.payment = Effect.fail(new PaymentError({ reason: new CancelledReason() }));
        outcomes.payForItem = Effect.fail(new PaymentError({ reason: new CancelledReason() }));
      } else if (preset === "timed_out") {
        outcomes.payment = Effect.fail(
          new PaymentError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
        outcomes.payForItem = Effect.fail(
          new PaymentError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.payment = Effect.fail(
          new PaymentError({
            reason: new HostFailureReason({ hostMessage: "simulated payment error" }),
          }),
        );
        outcomes.payForItem = Effect.fail(
          new PaymentError({
            reason: new HostFailureReason({ hostMessage: "simulated payment error" }),
          }),
        );
      }
      return;
    }
    case "Leaderboard": {
      if (preset === "success") reset("submitScore");
      else if (preset === "timed_out") {
        outcomes.submitScore = Effect.fail(
          new LeaderboardError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.submitScore = Effect.fail(
          new LeaderboardError({
            reason: new HostFailureReason({ hostMessage: "simulated leaderboard error" }),
          }),
        );
      }
      return;
    }
    case "WechatServices": {
      if (preset === "success") {
        reset("recorderStart");
      } else if (preset === "timed_out") {
        outcomes.recorderStart = Effect.fail(
          new WechatRecorderError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.recorderStart = Effect.fail(
          new WechatRecorderError({
            reason: new HostFailureReason({ hostMessage: "simulated wechat error" }),
          }),
        );
      }
      return;
    }
    case "DouyinServices": {
      if (preset === "success") reset("douyinAnonymousLogin");
      else if (preset === "timed_out") {
        outcomes.douyinAnonymousLogin = Effect.fail(
          new DouyinError({ reason: new TimedOutReason({ timeoutMs: 5000 }) }),
        );
      } else {
        outcomes.douyinAnonymousLogin = Effect.fail(
          new DouyinError({
            reason: new HostFailureReason({ hostMessage: "simulated douyin error" }),
          }),
        );
      }
      return;
    }
    default:
      return;
  }
}

/** Builds a snapshot view of all 15 platform contracts + recent calls for Tab 4. */
export function inspectPlatformServices(
  controller: FakeServicesController,
  providedKeys: ReadonlySet<string>,
  presets: Readonly<Partial<Record<PlatformContractId, ServiceOutcomePreset>>>,
): PlatformServicesView {
  const inspected = controller.inspect() as Record<string, JsonValue>;
  const counts = new Map<string, number>();
  for (const call of controller.calls) {
    counts.set(call.type, (counts.get(call.type) ?? 0) + 1);
  }

  const contracts: PlatformContractRowView[] = PLATFORM_CONTRACT_MATRIX.map((spec) => {
    const callCount = spec.callTypes.reduce((sum, type) => sum + (counts.get(type) ?? 0), 0);
    const available = providedKeys.has(spec.serviceKey);
    let summary = available ? "ready" : "missing";
    if (spec.id === "Entry") {
      const entry = inspected.entry as { readonly scene?: string } | undefined;
      summary = `scene ${entry?.scene ?? 1001}`;
    } else if (spec.id === "DouyinServices") {
      const douyin = inspected.douyin as { readonly hasSidebar?: boolean } | undefined;
      summary = douyin?.hasSidebar ? "sidebar: on" : "sidebar: off";
    } else if (spec.id === "Updates") {
      summary = inspected.updatesReady ? "update: ready" : "update: none";
    } else if (spec.id === "WechatServices") {
      const wechat = inspected.wechat as { readonly recorderState?: string } | undefined;
      summary = wechat?.recorderState ? `rec: ${wechat.recorderState}` : "ready";
    }

    return {
      id: spec.id,
      available,
      callCount,
      preset: presets[spec.id] ?? "success",
      supportsPresets: spec.supportsPresets,
      summary,
    };
  });

  return {
    contracts,
    recentCalls: controller.calls.slice(-30).reverse(),
    state: inspected,
  };
}

export type NetworkFilterMode = "all" | "current-step";

export interface NetworkEndpointRule {
  readonly tag: string;
  readonly mode: "passthrough" | "value" | "error";
  readonly delayMs?: number;
  readonly valueJson?: string;
  readonly errorTag?: string;
  readonly errorMessage?: string;
}

export interface NetworkCallRowView {
  readonly seq: number;
  readonly stepIndex: number;
  readonly timelineEpoch: number;
  readonly channel: NetworkChannel;
  readonly tag: string;
  readonly method?: HttpWriteMethod;
  readonly payloadText: string;
  readonly responseText: string;
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly durationMs: number;
  readonly sqlDurationMs?: number;
  readonly errorTag?: string;
  readonly errorMessage?: string;
  readonly idempotencyKey?: string;
  readonly atCurrentStep: boolean;
  readonly isFutureStep: boolean;
  readonly raw: NetworkCallRecord;
}

export interface SandboxNetworkView {
  readonly currentStep: number;
  readonly filter: NetworkFilterMode;
  readonly totalCount: number;
  readonly dryRunCount: number;
  readonly calls: readonly NetworkCallRowView[];
  readonly rules: readonly NetworkEndpointRule[];
}

function formatCompactJson(value: unknown, maxChars = 180): string {
  if (value === undefined) return "—";
  let text: string;
  try {
    text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  } catch {
    text = String(value);
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** Converts active DevTools endpoint rules into `EditorVirtualRpcLayer` overrides. */
export function buildVirtualRpcOverrides(
  rules: readonly NetworkEndpointRule[],
): Record<
  string,
  | { readonly _tag: "value"; readonly value: unknown; readonly delayMs?: number }
  | { readonly _tag: "error"; readonly error: unknown; readonly delayMs?: number }
> {
  const out: Record<
    string,
    | { readonly _tag: "value"; readonly value: unknown; readonly delayMs?: number }
    | { readonly _tag: "error"; readonly error: unknown; readonly delayMs?: number }
  > = {};

  for (const rule of rules) {
    if (rule.mode === "passthrough") continue;
    const delayOpt =
      rule.delayMs !== undefined && Number.isFinite(rule.delayMs) && rule.delayMs >= 0
        ? { delayMs: rule.delayMs }
        : {};
    if (rule.mode === "value") {
      let parsed: unknown = null;
      if (rule.valueJson !== undefined && rule.valueJson.trim().length > 0) {
        try {
          parsed = JSON.parse(rule.valueJson);
        } catch {
          parsed = rule.valueJson;
        }
      }
      out[rule.tag] = { _tag: "value", value: parsed, ...delayOpt };
    } else {
      const errorTag = rule.errorTag?.trim() || "InjectedRpcError";
      const message = rule.errorMessage?.trim() || `Injected ${errorTag} for ${rule.tag}`;
      out[rule.tag] = {
        _tag: "error",
        error: { _tag: errorTag, message },
        ...delayOpt,
      };
    }
  }
  return out;
}

/** Builds a step-anchored view of Unary / Stream / HttpApi / RoomPacket calls for Tab 2. */
export function inspectSandboxNetwork(
  records: readonly NetworkCallRecord[],
  rules: readonly NetworkEndpointRule[],
  currentStep: number,
  filter: NetworkFilterMode = "all",
): SandboxNetworkView {
  let dryRunCount = 0;
  const rows: NetworkCallRowView[] = [];
  for (const rec of records) {
    if (rec.dryRun) dryRunCount += 1;
    if (filter === "current-step" && rec.stepIndex !== currentStep) continue;
    rows.push({
      seq: rec.seq,
      stepIndex: rec.stepIndex,
      timelineEpoch: rec.timelineEpoch,
      channel: rec.channel,
      tag: rec.tag,
      ...(rec.method !== undefined && { method: rec.method }),
      payloadText: formatCompactJson(rec.payload),
      responseText: formatCompactJson(rec.response),
      ok: rec.ok,
      dryRun: rec.dryRun,
      durationMs: rec.durationMs,
      ...(rec.sqlDurationMs !== undefined && { sqlDurationMs: rec.sqlDurationMs }),
      ...(rec.errorTag !== undefined && { errorTag: rec.errorTag }),
      ...(rec.errorMessage !== undefined && { errorMessage: rec.errorMessage }),
      ...(rec.idempotencyKey !== undefined && { idempotencyKey: rec.idempotencyKey }),
      atCurrentStep: rec.stepIndex === currentStep,
      isFutureStep: rec.stepIndex > currentStep,
      raw: rec,
    });
  }

  return {
    currentStep,
    filter,
    totalCount: records.length,
    dryRunCount,
    calls: rows,
    rules,
  };
}

export type RowDiffStatus = "unchanged" | "added" | "modified" | "removed";

export interface DbRowView {
  readonly key: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly displayText: string;
  readonly beforeValues?: Readonly<Record<string, unknown>>;
  readonly changedColumns: readonly string[];
  readonly diffStatus: RowDiffStatus;
}

export interface DbTableView {
  readonly name: string;
  readonly columns: readonly string[];
  readonly totalRows: number;
  readonly truncated: boolean;
  readonly addedCount: number;
  readonly modifiedCount: number;
  readonly removedCount: number;
  readonly rows: readonly DbRowView[];
  readonly removedRows: readonly DbRowView[];
}

export interface ObjectBlobView {
  readonly key: string;
  readonly sha256Short: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly diffStatus: RowDiffStatus;
}

export interface SandboxDbCacheView {
  readonly dbCheckpointId: number;
  readonly prevCheckpointId?: number;
  readonly step: number;
  readonly truncated: boolean;
  readonly tables: readonly DbTableView[];
  readonly kv: readonly InspectKvEntry[];
  readonly locks: readonly InspectLockEntry[];
  readonly leaderboards: readonly InspectLeaderboardView[];
  readonly blobs: readonly ObjectBlobView[];
  readonly uniqueBlobCount: number;
  readonly totalLogicalBytes: number;
  readonly totalDeduplicatedBytes: number;
}

/** Transforms a `SandboxServer` `InspectStepResult` into row/blob diff-highlighted view models for Tab 3. */
export function inspectSandboxDbCache(snapshot: InspectStepResult): SandboxDbCacheView {
  const diffByTable = new Map(snapshot.sqlite.diffs.map((d) => [d.table, d]));

  const tables: DbTableView[] = snapshot.sqlite.tables.map((table) => {
    const diff = diffByTable.get(table.name);
    const addedSet = new Set(diff?.added.map((a) => a.key) ?? []);
    const modMap = new Map(diff?.modified.map((m) => [m.key, m]) ?? []);

    const rows: DbRowView[] = table.rows.map((row) => {
      const displayText = JSON.stringify(row.values);
      if (addedSet.has(row.key)) {
        return {
          key: row.key,
          values: row.values,
          displayText,
          changedColumns: table.columns,
          diffStatus: "added",
        };
      }
      const mod = modMap.get(row.key);
      if (mod) {
        return {
          key: row.key,
          values: row.values,
          displayText: `${JSON.stringify(mod.before)} → ${displayText}`,
          beforeValues: mod.before,
          changedColumns: mod.changedColumns,
          diffStatus: "modified",
        };
      }
      return {
        key: row.key,
        values: row.values,
        displayText,
        changedColumns: [],
        diffStatus: "unchanged",
      };
    });

    const removedRows: DbRowView[] = (diff?.removed ?? []).map((rem) => ({
      key: rem.key,
      values: rem.row,
      displayText: JSON.stringify(rem.row),
      changedColumns: table.columns,
      diffStatus: "removed",
    }));

    return {
      name: table.name,
      columns: table.columns,
      totalRows: table.totalRows,
      truncated: table.truncated,
      addedCount: diff?.added.length ?? 0,
      modifiedCount: diff?.modified.length ?? 0,
      removedCount: diff?.removed.length ?? 0,
      rows,
      removedRows,
    };
  });

  const addedBlobs = new Set(snapshot.objectStore.diff.added.map((b) => b.key));
  const modifiedBlobs = new Set(snapshot.objectStore.diff.modified.map((b) => b.key));
  const blobs: ObjectBlobView[] = snapshot.objectStore.entries.map((entry) => ({
    key: entry.key,
    sha256Short: entry.sha256.slice(0, 12),
    byteLength: entry.byteLength,
    contentType: entry.contentType,
    diffStatus: addedBlobs.has(entry.key)
      ? "added"
      : modifiedBlobs.has(entry.key)
        ? "modified"
        : "unchanged",
  }));
  for (const rem of snapshot.objectStore.diff.removed) {
    blobs.push({
      key: rem.key,
      sha256Short: rem.sha256.slice(0, 12),
      byteLength: rem.byteLength,
      contentType: rem.contentType,
      diffStatus: "removed",
    });
  }

  return {
    dbCheckpointId: snapshot.dbCheckpointId,
    ...(snapshot.prevCheckpointId !== undefined && {
      prevCheckpointId: snapshot.prevCheckpointId,
    }),
    step: snapshot.step,
    truncated: snapshot.sqlite.truncated,
    tables,
    kv: snapshot.cache.kv,
    locks: snapshot.cache.locks,
    leaderboards: snapshot.cache.leaderboards,
    blobs,
    uniqueBlobCount: snapshot.objectStore.uniqueBlobCount,
    totalLogicalBytes: snapshot.objectStore.totalLogicalBytes,
    totalDeduplicatedBytes: snapshot.objectStore.totalDeduplicatedBytes,
  };
}

export interface SandboxDbBridge {
  /** Save the original step mapping while the attempt uses the same service checkpoint store. */
  readonly beginAttempt: () => void;
  readonly returnToOriginal: () => void;
  readonly resetRun: (
    runId: string,
    seed: number,
    epoch: number,
    signal?: AbortSignal,
  ) => Promise<number>;
  readonly captureStep: (step: number, epoch: number) => Promise<number>;
  /** Shows the service as it was at `step`. Scrubbing is a view: what was captured after `step` stays. */
  readonly restoreForSeek: (
    step: number,
    nextEpoch: number,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  /** The game goes on from `step`: what was captured after it belongs to a future that is gone. */
  readonly discardAfter: (step: number) => void;
  readonly inspectStep: (step: number) => Promise<InspectStepResult | null>;
  readonly checkpointForStep: (step: number) => number | undefined;
  readonly latestSnapshot: () => InspectStepResult | null;
  readonly stepCheckpoints: () => ReadonlyMap<number, number>;
}

const DEFAULT_MAX_DB_INSPECT_CACHE = 64;

/** Client-side bridge synchronizing `timeline.step` <-> `/_sandbox/ctl` checkpoints with local inspect caching. */
export function createSandboxDbBridge(options: {
  readonly postControl: (
    command: SandboxControlCommand,
    signal?: AbortSignal,
  ) => Promise<SandboxControlResult>;
  readonly onSnapshot?: (snapshot: InspectStepResult) => void;
  readonly maxCacheEntries?: number;
}): SandboxDbBridge {
  const maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_MAX_DB_INSPECT_CACHE);
  let stepToCheckpoint = new Map<number, number>();
  let stepToPrevCheckpoint = new Map<number, number>();
  let original: { steps: Map<number, number>; previous: Map<number, number> } | null = null;
  const inspectCache = new Map<string, InspectStepResult>();
  let latest: InspectStepResult | null = null;
  let lastCheckpointId: number | undefined;
  let inspections = 0;
  let restores = 0;

  const findNearestCheckpoint = (step: number): number | undefined => {
    const exact = stepToCheckpoint.get(step);
    if (exact !== undefined) return exact;
    let bestStep = -1;
    let bestId: number | undefined;
    for (const [s, id] of stepToCheckpoint) {
      if (s <= step && s > bestStep) {
        bestStep = s;
        bestId = id;
      }
    }
    return bestId;
  };

  const pruneStepsAfter = (step: number): void => {
    for (const s of stepToCheckpoint.keys()) {
      if (s > step) stepToCheckpoint.delete(s);
    }
    for (const s of stepToPrevCheckpoint.keys()) {
      if (s > step) stepToPrevCheckpoint.delete(s);
    }
  };

  const setInspectCache = (cacheKey: string, snapshot: InspectStepResult): void => {
    inspectCache.delete(cacheKey);
    inspectCache.set(cacheKey, snapshot);
    while (inspectCache.size > maxCacheEntries) {
      const oldestKey = inspectCache.keys().next().value;
      if (oldestKey === undefined) break;
      inspectCache.delete(oldestKey);
    }
  };

  return {
    checkpointForStep: (step) => findNearestCheckpoint(step),
    latestSnapshot: () => latest,
    stepCheckpoints: () => stepToCheckpoint,

    beginAttempt() {
      if (original) return;
      original = { steps: stepToCheckpoint, previous: stepToPrevCheckpoint };
      stepToCheckpoint = new Map(stepToCheckpoint);
      stepToPrevCheckpoint = new Map(stepToPrevCheckpoint);
    },

    returnToOriginal() {
      if (!original) return;
      stepToCheckpoint = original.steps;
      stepToPrevCheckpoint = original.previous;
      original = null;
      latest = null;
    },

    async resetRun(runId, seed, epoch, signal) {
      original = null;
      stepToCheckpoint = new Map();
      stepToPrevCheckpoint = new Map();
      const target = stepToCheckpoint;
      inspections++;
      restores++;
      lastCheckpointId = undefined;
      inspectCache.clear();
      latest = null;
      const res = await options.postControl({ _tag: "ResetRun", runId, seed, epoch }, signal);
      signal?.throwIfAborted();
      if (
        res._tag !== "ResetRun" ||
        res.runId !== runId ||
        res.epoch !== epoch ||
        res.seed !== seed
      ) {
        throw new Error(
          `[sandbox] mismatched ResetRun response for run ${runId} at epoch ${epoch}`,
        );
      }
      if (target !== stepToCheckpoint) throw new Error(`[sandbox] run ${runId} was replaced`);
      stepToCheckpoint.set(0, res.dbCheckpointId);
      lastCheckpointId = res.dbCheckpointId;
      return res.dbCheckpointId;
    },

    async captureStep(step, epoch) {
      const target = stepToCheckpoint;
      const res = await options.postControl({ _tag: "CaptureCheckpoint", step, epoch });
      if (res._tag !== "CaptureCheckpoint") {
        throw new Error(`[sandbox] unexpected CaptureCheckpoint response: ${res._tag}`);
      }
      if (target !== stepToCheckpoint) return res.dbCheckpointId;
      target.set(step, res.dbCheckpointId);
      if (lastCheckpointId !== undefined && lastCheckpointId !== res.dbCheckpointId) {
        stepToPrevCheckpoint.set(step, lastCheckpointId);
      }
      lastCheckpointId = res.dbCheckpointId;
      return res.dbCheckpointId;
    },

    async restoreForSeek(step, nextEpoch, signal) {
      signal?.throwIfAborted();
      const target = stepToCheckpoint;
      const request = ++restores;
      const dbCheckpointId = findNearestCheckpoint(step);
      if (dbCheckpointId === undefined) return false;
      const res = await options.postControl(
        { _tag: "RestoreCheckpoint", dbCheckpointId, nextEpoch },
        signal,
      );
      signal?.throwIfAborted();
      if (request !== restores || target !== stepToCheckpoint) return false;
      if (
        res._tag !== "RestoreCheckpoint" ||
        res.nextEpoch !== nextEpoch ||
        res.dbCheckpointId !== dbCheckpointId
      ) {
        throw new Error(
          `[sandbox] mismatched restore response for checkpoint ${dbCheckpointId} at epoch ${nextEpoch}`,
        );
      }
      lastCheckpointId = dbCheckpointId;
      return true;
    },

    discardAfter: pruneStepsAfter,

    async inspectStep(step) {
      const dbCheckpointId = findNearestCheckpoint(step);
      if (dbCheckpointId === undefined) return null;
      const prevCheckpointId = stepToPrevCheckpoint.get(step);
      const cacheKey = `${dbCheckpointId}:${prevCheckpointId ?? ""}`;
      const cached = inspectCache.get(cacheKey);
      if (cached) {
        inspectCache.delete(cacheKey);
        inspectCache.set(cacheKey, cached);
        inspections++;
        const changed = latest !== cached;
        latest = cached;
        if (changed) {
          options.onSnapshot?.(cached);
        }
        return cached;
      }
      const asked = ++inspections;
      const res = await options.postControl({
        _tag: "InspectStep",
        dbCheckpointId,
        ...(prevCheckpointId !== undefined && { prevCheckpointId }),
      });
      if (res._tag !== "InspectStep") return null;
      setInspectCache(cacheKey, res);
      // An answer that comes after a later question was asked is not what is looked at any more.
      if (asked === inspections) {
        latest = res;
        options.onSnapshot?.(res);
      }
      return res;
    },
  };
}
