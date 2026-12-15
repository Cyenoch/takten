export interface PlayBarLabels {
  readonly running: string;
  readonly stepBackward: string;
  readonly atFirstStep: string;
  readonly playSpeed: string;
  readonly liveEdits: (count: number) => string;
  readonly sandboxMenu: string;
  readonly openDevtools: string;
  readonly envLiveShort: string;
  readonly envLiveDivergedShort: (step: number) => string;
  readonly envRemoteShort: string;
  readonly unsavedContentTitle: string;
  readonly unsavedContentDetail: (files: string) => string;
}

const PLAY_BAR_EN = {
  running: "Running",
  stepBackward: "Step Backward",
  atFirstStep: "At the first recorded step",
  playSpeed: "Play speed",
  liveEdits: (count: number) => (count === 1 ? "1 edit" : `${count} edits`),
  sandboxMenu: "Environment & Sandbox",
  openDevtools: "Open Sandbox Devtools",
  envLiveShort: "LIVE DEV",
  envLiveDivergedShort: (step: number) => `LIVE DEV (@${step})`,
  envRemoteShort: "Remote Room",
  unsavedContentTitle: "Unsaved table or text changes",
  unsavedContentDetail: (files: string) =>
    `Play mode will use the latest saved snapshot (unsaved: ${files})`,
} as const satisfies PlayBarLabels;

const PLAY_BAR_ZH = {
  running: "运行中",
  stepBackward: "后退一步",
  atFirstStep: "已到首个已记录步",
  playSpeed: "播放速度",
  liveEdits: (count: number) => `${count} 项运行时修改`,
  sandboxMenu: "运行环境与沙箱",
  openDevtools: "打开沙箱调试面板",
  envLiveShort: "LIVE DEV",
  envLiveDivergedShort: (step: number) => `LIVE DEV (@${step})`,
  envRemoteShort: "远程只读房间",
  unsavedContentTitle: "存在未保存的表格或文本修改",
  unsavedContentDetail: (files: string) => `试玩将使用最近一次已保存快照（未保存: ${files}）`,
} as const satisfies PlayBarLabels;

export const PLAY_BAR_COPY = {
  en: PLAY_BAR_EN,
  "zh-CN": PLAY_BAR_ZH,
} as const satisfies Readonly<Record<"en" | "zh-CN", PlayBarLabels>>;

export const play = {
  ...PLAY_BAR_EN,
  start: "Play",
  fromStart: "Play from Start",
  importRepro: "Import .takten-repro…",
  startMenu: "Play Options",
  viewportFit: "Viewport fit",
  fit16by9: "Fit 16:9",
  fill: "Fill",
  playingScene: (scene: string) => `Playing: ${scene}`,
  returnToPlay: "Return to Play",
  livePlayBanner: (scene: string) => `Live Play (${scene})`,
  reproTruncatedTitle: "Repro export truncated to size budget",
  reproTruncatedDetail: (firstStep: number, diagTruncated: boolean) =>
    diagTruncated
      ? `Trimmed oldest history to step ${firstStep} (with snapshot) and older logs/network entries.`
      : `Trimmed oldest steps to start cleanly from step ${firstStep} with a packed World snapshot.`,
  reproMismatchTitle: "Project changed since .takten-repro was exported",
  reproMismatchDetail: (scene: string) =>
    `Replaying recorded inputs in "${scene}", though scene content or code hashes differ.`,
  stop: "Stop",
  pause: "Pause",
  paused: "Paused",
  scrubbing: "Scrubbing",
  replaying: "Replaying",
  faultedShort: "Faulted",
  divergedShort: "Diverged",
  sandboxNotReadyShort: "No sandbox",
  sandboxNotReady: (reason: string) =>
    `The sandbox of the service is not where the game is, so the game waits: ${reason} Resume, Step or a jump asks it again.`,
  diverged: (step: number) =>
    `Replaying could not reproduce the game after step ${step}: it changes state outside of its steps, or a step is not deterministic. Frames from there on are approximate, and Resume goes on from the last frame.`,
  resume: "Resume",
  resumeBranch: (steps: number) =>
    `Resume from here · discards ${steps} later ${steps === 1 ? "step" : "steps"}`,
  resumeLatest: "Resume from the last frame",
  stepBackward10: "Step Backward 10",
  step10: "Step Forward 10",
  stepAt: (step: number, time: string) => `Step ${step} · ${time}`,
  step: "Step Forward",
  stepRunning: "Pause & Step Forward",
  controls: "Play Controls",
  position: "Step",
  steps: (step: number, end: number) => `${step} / ${end} steps`,
  timeline: "Timeline",
  time: "Game time",
  onlyScenes: "Only scenes can be played",
  writeBack: "Write runtime edits back to source files",
  write: (count: number) => `Write ${count} ${count === 1 ? "item" : "items"}`,
  cancel: "Cancel",
  /** Back to the run that the question has stopped, which goes on or was paused already. */
  back: { running: "Continue Playing", paused: "Back to Game" },
  /** The answers, with what comes next. */
  discard: {
    stop: "Discard & Stop",
    restart: "Discard & Restart",
    nothing: "Discard All",
  },
  keep: {
    stop: (count: number) => `Keep ${count} & Stop`,
    restart: (count: number) => `Keep ${count} & Restart`,
    nothing: (count: number) => `Keep ${count}`,
  },
  writeBackTo: (files: string) => `Write runtime edits back to ${files}`,
  keepIn: (files: string) => `Keep runtime edits in ${files}`,
  clash: (others: string) => `Differs from ${others}; a prefab can only store one value`,
  rewound: "Not present in this run after rewinding",
  stepOverrideTag: "Step Override",
  liveEditsTooltip: "Inspect or discard pending scene edits",
  scope: {
    label: "Edit Scope",
    retroactiveInitial: "Update Initial State",
    stepOverride: "Current Step Only",
    retroactiveInitialHelp:
      "Patches the initial scene state (step 0) and replays forward; included when keeping edits on Stop.",
    stepOverrideHelp:
      "Temporary override at the current step only; not persisted back to scene files on Stop.",
  },
  faulted: (step: number, restoredStep: number) =>
    `Faulted at step ${step} · Reverted to step ${restoredStep}`,
  scrubSlicing: (current: number, target: number) => `Replaying ${current} → ${target} steps`,
  sandbox: {
    panel: "Sandbox",
    tabStorage: "Virtual Storage & Save",
    tabPlatform: "Platform Services Simulator",
    quotaLabel: (used: string, total: string) => `${used} / ${total}`,
    itemBytes: (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`,
    itemWarn: "≥800 KiB",
    itemOver: ">1 MiB over limit",
    injectQuotaFull: "Inject Quota Full",
    injectHalfWrite: "Inject Next Half-Write",
    clearRestart: "Clear & Restart",
    faultActive: (name: string) => `Fault active: ${name}`,
    diffTitle: "Save Diff (0 / 1)",
    emptyStorage: "Run a scene to inspect sandbox storage and saves",
    tabNetwork: "Virtual RPC & Network",
    tabDatabase: "Virtual DB & Cache",
    filterAll: "All Steps",
    filterCurrentStep: (step: number) => `Step #${step}`,
    dryRunBadge: "DRY-RUN",
    replayIdempotent: "Replay with same idempotencyKey",
    ruleApply: "Apply Rule",
    ruleModeLabel: "Rule Mode",
    delayMsLabel: "Delay (ms)",
    ruleTagPlaceholder: "RPC / endpoint (e.g. POST /api/auth/guest)",
    ruleValuePlaceholder: 'Override JSON (e.g. {"ok":true})',
    ruleErrorTagPlaceholder: "ErrorTag",
    callsCount: (count: number) => (count === 1 ? "1 call" : `${count} calls`),
    noNetworkCalls: "No RPC / network calls yet",
    captureCheckpoint: "Capture Checkpoint",
    refreshInspect: "Refresh View",
    tablesTitle: "In-Memory SQLite Tables",
    kvTitle: "Virtual KV",
    locksTitle: "Distributed Locks",
    leaderboardsTitle: "Leaderboards",
    blobsTitle: "MemoryObjectStore Blobs",
    noDbSnapshot: "No server checkpoint snapshot yet",
    truncatedNote: "Truncated at safety limit",
    envSandbox: (backend: string) => `Sandbox (${backend})`,
    envLiveAttached: "LIVE DEV · Live External I/O",
    envLiveDiverged: (step: number) => `LIVE DEV · Diverged from live (@${step})`,
    switchToLive: "Live Dev",
    switchToSandbox: "Sandbox",
    reconnectLive: "Reconnect Live",
    restartLive: "Restart Live Play",
    presetSuccess: "Success",
    presetCancelled: "Cancelled",
    presetTimedOut: "Timed Out",
    presetError: "Error",
    triggerEnter: "Trigger onShow / Scene Enter",
    triggerMemoryWarning: "Trigger Memory Warning",
    triggerSidebar: "Toggle Douyin Sidebar State",
    triggerUpdateReady: "Trigger Update Ready",
    callsTitle: "Call Log",
    noCalls: "No calls recorded",
    exportRepro: "Export .takten-repro",
    remoteReplayStatus: (behindSeconds: number, behindSteps: number) =>
      `Remote Room · Read-only replay (${behindSeconds.toFixed(1)}s · ${behindSteps} steps behind)`,
    remoteReplayReadOnly:
      "Remote authoritative room is in read-only replay and cannot be edited or stepped",
    catchUpLive: "Catch Up to Live",
    twoPlayerBadge: (rollbacks: number) =>
      `2P Rollback Sandbox · ${rollbacks} ${rollbacks === 1 ? "rollback" : "rollbacks"}`,
    rttLabel: "RTT (ms)",
    jitterLabel: "Jitter (ms)",
    lossLabel: "Loss (%)",
  },
  lost: {
    spawned: "Spawned by the game; not in the scene",
    gone: "No longer in the scene",
    outside: "Not in the prefab",
    exists: "An entity with that name already exists in the scene",
  },
  entityCreate: "Create initial entity",
  entityDelete: "Delete initial entity",
  into: {
    label: "Write to",
    scene: "This entity only",
    prefab: (name: string) => `Prefab ${name}`,
  },
  nothingToWrite: "No values changed by the game on the selected entities",
  pushOutMtv: "Push Out by MTV",
  overlapBadge: (count: number) => `${count} ${count === 1 ? "overlap" : "overlaps"}`,
  noOverlap: "No physics overlaps",
  restart: "Restart",
  display: "Display",
  channels: "Debug Channels",
  layers: {
    physics: "Physics",
    navigation: "Navigation",
    lights: "Lights",
    ai: "AI",
    animation: "Skeleton",
    "tile chunks": "Tile Chunks",
    "tile areas": "Tile Areas",
    "tile terrains": "Tile Terrains",
  } as Readonly<Record<string, string>>,
} as const;

/** Names of its commands and drags. */
export const playCommands = {
  "play.writeBack": "Write back runtime values",
  "play.pushOutMtv": "Push out overlapping entities by MTV",
  "play.exportRepro": "Export .takten-repro",
  "play.importRepro": "Import .takten-repro",
} as const;
