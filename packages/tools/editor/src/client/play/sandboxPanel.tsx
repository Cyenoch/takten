import * as stylex from "@stylexjs/stylex";
import { useMemo, useState } from "react";

import {
  Button,
  Empty,
  Icon,
  PanelToolbar,
  Select,
  Slider,
  Tabs,
  TextInput,
  shared,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { t } from "../messages";
import type { PlayRun } from "./run";
import { useSettledPlay } from "./settled";
import {
  inspectPlatformServices,
  inspectSandboxDbCache,
  inspectSandboxNetwork,
  inspectSandboxStorage,
  type NetworkEndpointRule,
  type NetworkFilterMode,
  type QuotaSeverity,
  type RowDiffStatus,
  type ServiceOutcomePreset,
} from "./sandboxDevtools";

type SandboxTabId = "storage" | "network" | "database" | "platform";

const styles = stylex.create({
  root: {
    height: "100%",
    backgroundColor: color.panel,
    color: color.ink,
    cursor: "default",
  },
  pane: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    overflow: "auto",
  },
  toolbar: {
    flexWrap: "wrap",
    gap: space.m,
    backgroundColor: color.panel,
  },
  rulesBar: {
    flexShrink: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.s,
    paddingInline: size.inset,
    paddingBlock: space.s,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.panel,
  },
  paneBody: {
    flex: "1 0 auto",
    paddingInline: size.inset,
    paddingBottom: size.inset,
    display: "flex",
    flexDirection: "column",
    gap: space.l,
  },
  quotaText: { fontWeight: font.strong, fontVariantNumeric: "tabular-nums" },
  warn: { color: color.warning },
  over: { color: color.error },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    paddingInline: space.s,
    height: 18,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
  },
  badgeWarn: { backgroundColor: color.warningSoft, color: color.warning },
  badgeOver: { backgroundColor: color.errorSoft, color: color.error },
  badgeAdd: { backgroundColor: color.accentSoft, color: color.accent },
  section: { display: "flex", flexDirection: "column", gap: space.xs },
  sectionTop: { paddingTop: space.s },
  sectionTitle: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    backgroundColor: color.rail,
    paddingInline: space.s,
    paddingBlock: space.xs,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    fontSize: size.small,
    fontWeight: font.strong,
    color: color.muted,
    textTransform: "uppercase",
  },
  table: {
    display: "grid",
    gridTemplateColumns: "minmax(140px, 1.4fr) auto auto minmax(0, 1fr)",
    columnGap: space.l,
    rowGap: space.xs,
    alignItems: "center",
  },
  networkGrid: {
    display: "grid",
    gridTemplateColumns: "auto auto auto minmax(110px, 1fr) auto auto minmax(0, 1.2fr) auto",
    columnGap: space.m,
    rowGap: space.xs,
    alignItems: "center",
  },
  dbRowGrid: {
    display: "grid",
    gridTemplateColumns: "auto minmax(90px, 0.8fr) minmax(0, 2fr)",
    columnGap: space.m,
    rowGap: space.xs,
    alignItems: "center",
  },
  platformGrid: {
    display: "grid",
    gridTemplateColumns: "minmax(130px, 1fr) minmax(90px, 1fr) 54px 116px",
    columnGap: space.l,
    rowGap: space.xs,
    alignItems: "center",
  },
  row: {
    gridColumn: "1 / -1",
    display: "grid",
    gridTemplateColumns: "subgrid",
    alignItems: "center",
    minHeight: size.row,
    scrollMarginTop: 26,
    cursor: "default",
  },
  rowButton: {
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "inherit",
    padding: 0,
    font: "inherit",
    textAlign: "start",
    cursor: "default",
  },
  rowCurrent: { backgroundColor: color.accentSoft, borderRadius: radius.control },
  rowFuture: { opacity: 0.55 },
  selectableText: { userSelect: "text", cursor: "text" },
  ruleInput: { width: 112 },
  delayInput: { width: 64 },
  preset: { width: 112 },
  callFeed: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    paddingTop: space.s,
    borderTop: `1px solid ${color.line}`,
    fontSize: size.small,
  },
});

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function severityStyle(severity: QuotaSeverity) {
  if (severity === "over") return styles.over;
  if (severity === "warn") return styles.warn;
  return undefined;
}

function badgeSeverityStyle(severity: QuotaSeverity) {
  if (severity === "over") return styles.badgeOver;
  if (severity === "warn") return styles.badgeWarn;
  return undefined;
}

function StorageSaveTab({
  run,
  onRestart,
}: {
  readonly run: PlayRun;
  readonly onRestart: () => void;
}) {
  const { step, revision } = useSettledPlay(run);
  const view = useMemo(() => {
    void step;
    void revision;
    return inspectSandboxStorage(run.sandboxStorage);
  }, [run, step, revision]);

  return (
    <div {...stylex.props(styles.pane)}>
      <PanelToolbar label={t.play.sandbox.tabStorage} style={styles.toolbar}>
        <span {...stylex.props(styles.quotaText, severityStyle(view.quotaSeverity))}>
          {t.play.sandbox.quotaLabel(formatBytes(view.usedBytes), formatBytes(view.maxTotalBytes))}
        </span>
        {view.faults.quotaFull && (
          <span {...stylex.props(styles.badge, styles.badgeOver)}>
            {t.play.sandbox.faultActive("QuotaFull")}
          </span>
        )}
        {view.faults.halfWriteArmed && (
          <span {...stylex.props(styles.badge, styles.badgeWarn)}>
            {t.play.sandbox.faultActive("HalfWrite")}
          </span>
        )}
        {view.faults.powerLost && (
          <span {...stylex.props(styles.badge, styles.badgeOver)}>
            {t.play.sandbox.faultActive("PowerLost")}
          </span>
        )}
        <Button
          onClick={() => {
            run.sandboxStorage.injectQuotaFull(!view.faults.quotaFull);
            run.bumpRevision();
          }}
        >
          {t.play.sandbox.injectQuotaFull}
        </Button>
        <Button
          onClick={() => {
            run.sandboxStorage.injectNextHalfWrite(0);
            run.bumpRevision();
          }}
        >
          {t.play.sandbox.injectHalfWrite}
        </Button>
        <Button
          look="danger"
          onClick={() => {
            run.clearStorageFaultsAndReset();
            onRestart();
          }}
        >
          {t.play.sandbox.clearRestart}
        </Button>
      </PanelToolbar>

      <div {...stylex.props(styles.paneBody)}>
        <div {...stylex.props(styles.section, styles.sectionTop)}>
          <div {...stylex.props(styles.table)}>
            {view.items.map((item) => (
              <div key={item.key} {...stylex.props(styles.row)}>
                <span
                  data-selectable="true"
                  title={item.key}
                  {...stylex.props(shared.ellipsis, styles.selectableText)}
                >
                  {item.key}
                </span>
                <span {...stylex.props(styles.badge, badgeSeverityStyle(item.severity))}>
                  {formatBytes(item.bytes)}
                  {item.severity === "warn" ? ` ${t.play.sandbox.itemWarn}` : ""}
                  {item.severity === "over" ? ` ${t.play.sandbox.itemOver}` : ""}
                </span>
                <span {...stylex.props(styles.badge)}>
                  {item.inspection
                    ? `${item.inspection.save} r${item.inspection.rev}${item.inspection.intact ? "" : " !"}`
                    : "kv"}
                </span>
                <span
                  data-selectable="true"
                  title={item.preview}
                  {...stylex.props(shared.muted, shared.ellipsis, styles.selectableText)}
                >
                  {item.preview}
                </span>
              </div>
            ))}
          </div>
        </div>

        {view.dualRecords.length > 0 && (
          <div {...stylex.props(styles.section)}>
            <div {...stylex.props(styles.sectionTitle)}>{t.play.sandbox.diffTitle}</div>
            {view.dualRecords.map((record) => (
              <div key={record.prefix} {...stylex.props(styles.section)}>
                <div data-selectable="true" {...stylex.props(shared.number, styles.selectableText)}>
                  <strong>{record.prefix}</strong>{" "}
                  <span {...stylex.props(shared.muted)}>
                    [0: r{record.slot0Rev ?? "-"} ({record.slot0Bytes ?? 0} B) · 1: r
                    {record.slot1Rev ?? "-"} ({record.slot1Bytes ?? 0} B)]
                    {record.activeSlot !== null ? ` · active #${record.activeSlot}` : ""}
                  </span>
                </div>
                {record.diffs.map((diff) => (
                  <div
                    key={`${record.prefix}:${diff.path}`}
                    data-selectable="true"
                    {...stylex.props(shared.number, styles.selectableText)}
                  >
                    <span>{diff.path}: </span>
                    <span {...stylex.props(shared.muted)}>{JSON.stringify(diff.before)}</span>
                    <span> → </span>
                    <span>{JSON.stringify(diff.after)}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function PlatformServicesTab({ run }: { readonly run: PlayRun }) {
  const { step, revision } = useSettledPlay(run);
  const controller = run.fakeServices;
  const presets = run.getServicePresets();
  const providedKeys = useMemo(
    () => new Set(run.app.providedContracts().map((p) => p.service.key)),
    [run],
  );

  if (!controller) {
    return <Empty>FakeServices unavailable</Empty>;
  }

  void step;
  void revision;
  const view = inspectPlatformServices(controller, providedKeys, presets);

  const presetItems = [
    { value: "success", title: t.play.sandbox.presetSuccess },
    { value: "cancelled", title: t.play.sandbox.presetCancelled },
    { value: "timed_out", title: t.play.sandbox.presetTimedOut },
    { value: "error", title: t.play.sandbox.presetError },
  ];

  return (
    <div {...stylex.props(styles.pane)}>
      <PanelToolbar label={t.play.sandbox.tabPlatform} style={styles.toolbar}>
        <Button
          onClick={() => {
            controller.enter({ scene: "1004" });
            run.bumpRevision();
          }}
        >
          {t.play.sandbox.triggerEnter}
        </Button>
        <Button
          onClick={() => {
            controller.finishUpdate();
            run.bumpRevision();
          }}
        >
          {t.play.sandbox.triggerUpdateReady}
        </Button>
        <Button
          onClick={() => {
            controller.triggerRecorderMemoryWarning();
            run.bumpRevision();
          }}
        >
          {t.play.sandbox.triggerMemoryWarning}
        </Button>
        <Button
          onClick={() => {
            const douyin = view.state.douyin as { readonly hasSidebar?: boolean } | undefined;
            const current = Boolean(douyin?.hasSidebar);
            controller.setDouyinSidebar(!current);
            run.bumpRevision();
          }}
        >
          {t.play.sandbox.triggerSidebar}
        </Button>
      </PanelToolbar>

      <div {...stylex.props(styles.paneBody)}>
        <div {...stylex.props(styles.platformGrid, styles.sectionTop)}>
          {view.contracts.map((contract) => (
            <div key={contract.id} {...stylex.props(styles.row)}>
              <span
                data-selectable="true"
                {...stylex.props(shared.ellipsis, styles.selectableText)}
              >
                {contract.id}
              </span>
              <span
                data-selectable="true"
                {...stylex.props(shared.muted, shared.ellipsis, styles.selectableText)}
              >
                {contract.summary}
              </span>
              <span {...stylex.props(styles.badge)}>{contract.callCount}</span>
              {contract.supportsPresets ? (
                <Select
                  label={`${contract.id} preset`}
                  style={styles.preset}
                  value={contract.preset}
                  items={presetItems}
                  onChange={(next) => {
                    run.applyServicePreset(contract.id, next as ServiceOutcomePreset);
                  }}
                />
              ) : (
                <span {...stylex.props(shared.muted)}>—</span>
              )}
            </div>
          ))}
        </div>

        <div {...stylex.props(styles.callFeed)}>
          <div {...stylex.props(styles.sectionTitle)}>{t.play.sandbox.callsTitle}</div>
          {view.recentCalls.length === 0 ? (
            <span {...stylex.props(shared.muted)}>{t.play.sandbox.noCalls}</span>
          ) : (
            view.recentCalls.map((call, idx) => (
              <div
                key={`${call.type}:${idx}`}
                data-selectable="true"
                {...stylex.props(shared.number, shared.ellipsis, styles.selectableText)}
              >
                {call.type} · {JSON.stringify(call)}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function diffBadgeStyle(status: RowDiffStatus) {
  if (status === "added") return styles.badgeAdd;
  if (status === "modified") return styles.badgeWarn;
  if (status === "removed") return styles.badgeOver;
  return undefined;
}

function diffSymbol(status: RowDiffStatus): string {
  if (status === "added") return "+";
  if (status === "modified") return "~";
  if (status === "removed") return "-";
  return "·";
}

function NetworkRpcTab({ run }: { readonly run: PlayRun }) {
  const { step, revision, runEnv, twoPlayer } = useSettledPlay(run);
  const [filter, setFilter] = useState<NetworkFilterMode>("all");
  const [ruleTag, setRuleTag] = useState("");
  const [ruleMode, setRuleMode] = useState<NetworkEndpointRule["mode"]>("value");
  const [ruleDelay, setRuleDelay] = useState("");
  const [ruleValue, setRuleValue] = useState("{}");
  const [ruleErrorTag, setRuleErrorTag] = useState("InjectedError");

  const view = useMemo(() => {
    void revision;
    return inspectSandboxNetwork(run.liveDevGuard.records(), run.getNetworkRules(), step, filter);
  }, [run, step, revision, filter]);

  const applyRule = () => {
    const tag = ruleTag.trim();
    if (!tag) return;
    const delayMs = Number(ruleDelay);
    run.upsertNetworkRule({
      tag,
      mode: ruleMode,
      ...(Number.isFinite(delayMs) && delayMs > 0 ? { delayMs } : {}),
      ...(ruleMode === "value" ? { valueJson: ruleValue } : {}),
      ...(ruleMode === "error" ? { errorTag: ruleErrorTag.trim() || "InjectedError" } : {}),
    });
  };

  return (
    <div {...stylex.props(styles.pane)}>
      <PanelToolbar label={t.play.sandbox.tabNetwork} style={styles.toolbar}>
        {twoPlayer && (
          <>
            <span {...stylex.props(styles.badge)}>
              {t.play.sandbox.twoPlayerBadge(twoPlayer.rollbacks)}
            </span>
            <Slider
              label={t.play.sandbox.rttLabel}
              value={twoPlayer.conditions.rttMs}
              min={0}
              max={500}
              onChange={(rttMs) => run.setTwoPlayerNetworkConditions({ rttMs })}
            />
            <Slider
              label={t.play.sandbox.jitterLabel}
              value={twoPlayer.conditions.jitterMs}
              min={0}
              max={200}
              onChange={(jitterMs) => run.setTwoPlayerNetworkConditions({ jitterMs })}
            />
            <Slider
              label={t.play.sandbox.lossLabel}
              value={Math.round(twoPlayer.conditions.packetLoss * 100)}
              min={0}
              max={50}
              onChange={(pct) => run.setTwoPlayerNetworkConditions({ packetLoss: pct / 100 })}
            />
          </>
        )}
        <Button look="quiet" pressed={filter === "all"} onClick={() => setFilter("all")}>
          {t.play.sandbox.filterAll}
        </Button>
        <Button
          look="quiet"
          pressed={filter === "current-step"}
          onClick={() => setFilter("current-step")}
        >
          {t.play.sandbox.filterCurrentStep(step)}
        </Button>
        <span {...stylex.props(styles.badge)}>{t.play.sandbox.callsCount(view.totalCount)}</span>
        {view.dryRunCount > 0 && (
          <span {...stylex.props(styles.badge, styles.badgeWarn)}>
            {t.play.sandbox.dryRunBadge} {view.dryRunCount}
          </span>
        )}
        <TextInput
          label={t.play.sandbox.ruleTagPlaceholder}
          placeholder={t.play.sandbox.ruleTagPlaceholder}
          value={ruleTag}
          onChange={setRuleTag}
          style={styles.ruleInput}
        />
        <Select
          label={t.play.sandbox.ruleModeLabel}
          style={styles.preset}
          value={ruleMode}
          items={[
            { value: "passthrough", title: "Mode: passthrough" },
            { value: "value", title: "Mode: value" },
            { value: "error", title: "Mode: error" },
          ]}
          onChange={(next) => setRuleMode(next as NetworkEndpointRule["mode"])}
        />
        <TextInput
          label={t.play.sandbox.delayMsLabel}
          placeholder={t.play.sandbox.delayMsLabel}
          title={t.play.sandbox.delayMsLabel}
          value={ruleDelay}
          onChange={setRuleDelay}
          style={styles.delayInput}
        />
        {ruleMode === "value" && (
          <TextInput
            label={t.play.sandbox.ruleValuePlaceholder}
            placeholder={t.play.sandbox.ruleValuePlaceholder}
            title={t.play.sandbox.ruleValuePlaceholder}
            value={ruleValue}
            onChange={setRuleValue}
            style={styles.ruleInput}
          />
        )}
        {ruleMode === "error" && (
          <TextInput
            label={t.play.sandbox.ruleErrorTagPlaceholder}
            placeholder={t.play.sandbox.ruleErrorTagPlaceholder}
            value={ruleErrorTag}
            onChange={setRuleErrorTag}
            style={styles.ruleInput}
          />
        )}
        <Button onClick={applyRule}>{t.play.sandbox.ruleApply}</Button>
      </PanelToolbar>

      {view.rules.length > 0 && (
        <div {...stylex.props(styles.rulesBar)}>
          {view.rules.map((rule) => (
            <Button key={rule.tag} onClick={() => run.removeNetworkRule(rule.tag)}>
              <span>
                {rule.tag}:{rule.mode}
                {rule.delayMs ? ` (${rule.delayMs}ms)` : ""}
              </span>
              <Icon name="close" size={12} />
            </Button>
          ))}
        </div>
      )}

      <div {...stylex.props(styles.paneBody)}>
        {view.calls.length === 0 ? (
          <Empty>{t.play.sandbox.noNetworkCalls}</Empty>
        ) : (
          <div {...stylex.props(styles.networkGrid, styles.sectionTop)}>
            {view.calls.map((call) => (
              <div
                key={call.seq}
                {...stylex.props(
                  styles.row,
                  call.atCurrentStep && styles.rowCurrent,
                  call.isFutureStep && styles.rowFuture,
                )}
              >
                <button
                  type="button"
                  onClick={() => run.requestSeek(call.stepIndex)}
                  {...stylex.props(styles.badge, styles.rowButton)}
                >
                  #{call.stepIndex}
                </button>
                <span {...stylex.props(styles.badge)}>{call.channel}</span>
                <span
                  {...stylex.props(
                    styles.badge,
                    call.dryRun ? styles.badgeWarn : call.ok ? styles.badgeAdd : styles.badgeOver,
                  )}
                >
                  {call.dryRun
                    ? t.play.sandbox.dryRunBadge
                    : (call.errorTag ?? (call.ok ? "OK" : "ERR"))}
                </span>
                <span
                  data-selectable="true"
                  title={call.tag}
                  {...stylex.props(shared.ellipsis, styles.selectableText)}
                >
                  {call.tag}
                </span>
                <span {...stylex.props(shared.number, shared.muted)}>
                  {call.durationMs.toFixed(1)}ms
                  {call.sqlDurationMs !== undefined
                    ? ` · SQL ${call.sqlDurationMs.toFixed(1)}ms`
                    : ""}
                </span>
                <span
                  data-selectable="true"
                  title={call.payloadText}
                  {...stylex.props(shared.muted, shared.ellipsis, styles.selectableText)}
                >
                  {call.payloadText}
                </span>
                <span
                  data-selectable="true"
                  title={call.errorMessage ?? call.responseText}
                  {...stylex.props(shared.ellipsis, styles.selectableText)}
                >
                  {call.errorMessage ?? call.responseText}
                </span>
                {runEnv.mode === "live-dev" && call.idempotencyKey ? (
                  <Button onClick={() => void run.replayNetworkCall(call.raw)}>
                    {t.play.sandbox.replayIdempotent}
                  </Button>
                ) : (
                  <span
                    data-selectable="true"
                    {...stylex.props(shared.muted, styles.selectableText)}
                  >
                    {call.idempotencyKey ?? "—"}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function DbCacheTab({ run }: { readonly run: PlayRun }) {
  const { step, revision } = useSettledPlay(run);
  const bridge = run.dbBridge;
  const view = useMemo(() => {
    void step;
    void revision;
    const snap = bridge?.latestSnapshot();
    return snap ? inspectSandboxDbCache(snap) : null;
  }, [bridge, step, revision]);

  const recordedSteps = useMemo(() => {
    void revision;
    if (!bridge) return [];
    const sorted = [...bridge.stepCheckpoints().keys()].sort((a, b) => a - b);
    return sorted.length > 24 ? sorted.slice(-24) : sorted;
  }, [bridge, revision]);

  return (
    <div {...stylex.props(styles.pane)}>
      <PanelToolbar label={t.play.sandbox.tabDatabase} style={styles.toolbar}>
        <Button onClick={() => void run.captureDbCheckpoint()}>
          {t.play.sandbox.captureCheckpoint}
        </Button>
        <Button onClick={() => void run.refreshDbInspect()}>{t.play.sandbox.refreshInspect}</Button>
        {view && (
          <span {...stylex.props(styles.badge)}>
            cp #{view.dbCheckpointId} · #{view.step}
          </span>
        )}
        {view?.truncated && (
          <span {...stylex.props(styles.badge, styles.badgeWarn)}>
            {t.play.sandbox.truncatedNote}
          </span>
        )}
        {recordedSteps.map((s) => (
          <Button key={s} onClick={() => run.requestSeek(s)}>
            #{s}
          </Button>
        ))}
      </PanelToolbar>

      <div {...stylex.props(styles.paneBody)}>
        {!view ? (
          <Empty>{t.play.sandbox.noDbSnapshot}</Empty>
        ) : (
          <>
            <div {...stylex.props(styles.section)}>
              <div {...stylex.props(styles.sectionTitle)}>{t.play.sandbox.tablesTitle}</div>
              {view.tables.map((table) => (
                <div key={table.name} {...stylex.props(styles.section)}>
                  <div {...stylex.props(shared.number)}>
                    <strong>{table.name}</strong>{" "}
                    <span {...stylex.props(shared.muted)}>
                      ({table.totalRows} rows
                      {table.addedCount ? ` · +${table.addedCount}` : ""}
                      {table.modifiedCount ? ` · ~${table.modifiedCount}` : ""}
                      {table.removedCount ? ` · -${table.removedCount}` : ""})
                    </span>
                  </div>
                  <div {...stylex.props(styles.dbRowGrid)}>
                    {table.rows.map((r) => (
                      <div key={r.key} {...stylex.props(styles.row)}>
                        <span {...stylex.props(styles.badge, diffBadgeStyle(r.diffStatus))}>
                          {diffSymbol(r.diffStatus)}
                        </span>
                        <span
                          data-selectable="true"
                          {...stylex.props(shared.ellipsis, shared.muted, styles.selectableText)}
                        >
                          {r.key}
                        </span>
                        <span
                          data-selectable="true"
                          {...stylex.props(shared.number, shared.ellipsis, styles.selectableText)}
                        >
                          {r.displayText}
                        </span>
                      </div>
                    ))}
                    {table.removedRows.map((r) => (
                      <div key={`rem:${r.key}`} {...stylex.props(styles.row)}>
                        <span {...stylex.props(styles.badge, styles.badgeOver)}>-</span>
                        <span
                          data-selectable="true"
                          {...stylex.props(shared.ellipsis, shared.muted, styles.selectableText)}
                        >
                          {r.key}
                        </span>
                        <span
                          data-selectable="true"
                          {...stylex.props(
                            shared.number,
                            shared.ellipsis,
                            shared.muted,
                            styles.selectableText,
                          )}
                        >
                          {r.displayText}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <div {...stylex.props(styles.section)}>
              <div {...stylex.props(styles.sectionTitle)}>{t.play.sandbox.kvTitle}</div>
              {view.kv.map((entry) => (
                <div
                  key={entry.key}
                  data-selectable="true"
                  {...stylex.props(shared.number, styles.selectableText)}
                >
                  <span>{entry.key}</span> = <span>{entry.value}</span>{" "}
                  <span {...stylex.props(shared.muted)}>
                    (TTL {entry.remainingTtlMs === null ? "∞" : `${entry.remainingTtlMs}ms`})
                  </span>
                </div>
              ))}
            </div>

            <div {...stylex.props(styles.section)}>
              <div {...stylex.props(styles.sectionTitle)}>{t.play.sandbox.locksTitle}</div>
              {view.locks.map((lock) => (
                <div
                  key={lock.key}
                  data-selectable="true"
                  {...stylex.props(shared.number, styles.selectableText)}
                >
                  <span>{lock.key}</span> · holder: <span>{lock.token}</span> ·{" "}
                  <span {...stylex.props(shared.muted)}>{lock.remainingTtlMs}ms</span>
                </div>
              ))}
            </div>

            <div {...stylex.props(styles.section)}>
              <div {...stylex.props(styles.sectionTitle)}>{t.play.sandbox.leaderboardsTitle}</div>
              {view.leaderboards.map((lb) => (
                <div
                  key={lb.board}
                  data-selectable="true"
                  {...stylex.props(shared.number, styles.selectableText)}
                >
                  <strong>{lb.board}</strong>:{" "}
                  {lb.entries.map((e) => `#${e.rank} ${e.member}=${e.score}`).join(" · ")}
                </div>
              ))}
            </div>

            <div {...stylex.props(styles.section)}>
              <div {...stylex.props(styles.sectionTitle)}>
                {t.play.sandbox.blobsTitle} ({view.uniqueBlobCount} ·{" "}
                {formatBytes(view.totalDeduplicatedBytes)} / {formatBytes(view.totalLogicalBytes)})
              </div>
              {view.blobs.map((blob) => (
                <div
                  key={`${blob.diffStatus}:${blob.key}`}
                  data-selectable="true"
                  {...stylex.props(shared.number, styles.selectableText)}
                >
                  <span {...stylex.props(styles.badge, diffBadgeStyle(blob.diffStatus))}>
                    {diffSymbol(blob.diffStatus)}
                  </span>{" "}
                  <span>{blob.key}</span> ·{" "}
                  <span {...stylex.props(shared.muted)}>{blob.sha256Short}</span> ·{" "}
                  {formatBytes(blob.byteLength)} · {blob.contentType}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function SandboxDevtoolsPanel({
  run,
  onRestart,
}: {
  readonly run: PlayRun | null;
  readonly onRestart: () => void;
}) {
  const [tab, setTab] = useState<SandboxTabId>("storage");
  if (!run) {
    return <Empty>{t.play.sandbox.emptyStorage}</Empty>;
  }
  return (
    <Tabs
      label={t.play.sandbox.panel}
      onPanel
      ownScroll
      shown={tab}
      style={styles.root}
      onShow={(id) => setTab(id as SandboxTabId)}
      tabs={[
        { id: "storage", title: t.play.sandbox.tabStorage, icon: "save" },
        { id: "network", title: t.play.sandbox.tabNetwork, icon: "link" },
        { id: "database", title: t.play.sandbox.tabDatabase, icon: "grid" },
        { id: "platform", title: t.play.sandbox.tabPlatform, icon: "settings" },
      ]}
    >
      {tab === "storage" ? (
        <StorageSaveTab run={run} onRestart={onRestart} />
      ) : tab === "network" ? (
        <NetworkRpcTab run={run} />
      ) : tab === "database" ? (
        <DbCacheTab run={run} />
      ) : (
        <PlatformServicesTab run={run} />
      )}
    </Tabs>
  );
}
