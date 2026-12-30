import {
  decodeDeviceTrace,
  deviceReplayAt,
  DEVICE_PROTOCOL,
  DEVICE_ROUTE,
} from "@takten/build/reproduction";
import { DEVICE_TRACE_LIMITS, missingDeviceFrames, type DeviceTrace } from "@takten/debug";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { layoutHash } from "@takten/replay";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";
import { useEditor, type PlayService, type PlayRun } from "../../client/api";
import { Button, TextInput, Select, shared } from "../../ui";
import { color, space, size } from "../../ui/tokens.stylex";
import { inspectDeviceFrame, matchingSessionRevision, recordedActor } from "./frameDebugger";
import { formatMs, formatBytes } from "./format";

const styles = stylex.create({
  root: {
    height: "100%",
    overflowY: "auto",
    padding: size.inset,
    userSelect: "text",
    overflowWrap: "anywhere",
  },
  line: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.m,
    marginBottom: space.s,
  },
  field: { width: 160 },
  link: { maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere", textAlign: "start" },
  error: { color: color.error },
  content: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,260px),1fr))",
    gap: space.m,
  },
  row: { paddingBlock: space.xs },
});

type Connection =
  | { kind: "idle" }
  | { kind: "waiting"; socket: WebSocket }
  | { kind: "recording"; socket: WebSocket; run: string };
export function DeviceFrames({ play, run }: { play: PlayService; run: PlayRun | null }) {
  const editor = useEditor();
  const [trace, setTrace] = useState<DeviceTrace>();
  const [verifiedRevision, setVerifiedRevision] = useState<string>();
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState("");
  const [endpoint, setEndpoint] = useState("ws://localhost:3100");
  const [token, setToken] = useState("");
  const [connection, setConnection] = useState<Connection>({ kind: "idle" });
  const source = useRef<WebSocket | null>(null);
  const load = useRef(0);
  const navigation = useRef(0);
  function select(frame: number) {
    navigation.current++;
    setSelected(frame);
  }
  const file = useRef<HTMLInputElement>(null);
  useEffect(
    () => () => {
      load.current++;
      navigation.current++;
      source.current?.close();
      source.current = null;
    },
    [],
  );
  const fail = (reason: unknown) =>
    setError(reason instanceof Error ? reason.message : String(reason));
  function open(text: string, runId?: string) {
    const decoded = decodeDeviceTrace(text);
    if (runId && decoded.run !== runId) throw Error("Expired device session");
    const slowest = decoded.frames.reduce(
      (best, row) => (!best || row.cpuMs > best.cpuMs ? row : best),
      decoded.frames[0],
    );
    setTrace(decoded);
    setVerifiedRevision(undefined);
    select(slowest?.frame ?? 0);
    setError("");
  }
  async function read(input: File) {
    const request = ++load.current;
    try {
      if (input.size > DEVICE_TRACE_LIMITS.bytes) throw Error("Capture exceeds 8 MiB");
      const text = await input.text();
      if (request === load.current) open(text);
    } catch (reason) {
      if (request === load.current) fail(reason);
    }
  }
  function attach() {
    try {
      const url = new URL(endpoint);
      if (
        !["ws:", "wss:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        throw Error("Enter the local dev server WebSocket origin");
      if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token)) throw Error("Invalid pairing token");
      const socket = new WebSocket(
        url.origin + DEVICE_ROUTE + "/editor",
        wsAuthProtocols(DEVICE_PROTOCOL, token),
      );
      load.current++;
      source.current = socket;
      setToken("");
      setError("");
      setConnection({ kind: "waiting", socket });
      let runId: string | undefined;
      socket.onmessage = ({ data }) => {
        if (source.current !== socket) return;
        if (typeof data !== "string") return socket.close();
        if (!runId && data.startsWith("attached ")) {
          runId = data.slice(9);
          setConnection({ kind: "recording", socket, run: runId });
          return;
        }
        try {
          if (!runId) throw Error("Unpaired device");
          open(data, runId);
        } catch (reason) {
          fail(reason);
        }
      };
      socket.onclose = (event) => {
        if (source.current !== socket) return;
        source.current = null;
        setConnection({ kind: "idle" });
        if (event.reason !== "complete") setError(event.reason || "Disconnected before transfer");
      };
    } catch (reason) {
      fail(reason);
    }
  }
  const observed = trace && inspectDeviceFrame(trace, selected);
  const row = observed?.row;
  const gaps = trace ? missingDeviceFrames(trace) : [];
  const exact =
    trace?.revision &&
    run &&
    (run.revision === trace.revision || run.revision === verifiedRevision) &&
    run.timeline.recordingOptions.codeHash === trace.codeHash &&
    run.timeline.recordingOptions.contentHash === trace.contentHash &&
    layoutHash(run.app) === trace.layoutHash;
  const assetLink = (asset: string) => {
    if (!trace?.revision || !editor.connection.state.assets.includes(asset))
      return <span>{asset}</span>;
    return (
      <Button look="link" style={styles.link} onClick={() => void navigate({ asset })}>
        {asset}
      </Button>
    );
  };
  async function navigate(target: { asset: string } | { entityIndex?: number }) {
    if (!trace?.revision || !row) return;
    const request = ++navigation.current;
    try {
      const expected = matchingSessionRevision(
        trace.revision,
        await editor.connection.request({ type: "snapshot" }),
      );
      if (request !== navigation.current) return;
      setError("");
      if ("asset" in target) {
        editor.focusAsset(editor.assetFileOf(target.asset));
        return;
      }
      const before = play.state.state.run;
      await play.importReproJson(deviceReplayAt(trace, row.frame), expected);
      if (request !== navigation.current) return;
      const local = play.state.state.run;
      if (!local || local === before) return;
      if (local.reproResult?.verdict !== "verified" || local.timeline.step !== row.step)
        throw Error("Exact replay unavailable");
      setVerifiedRevision(expected);
      if (target.entityIndex !== undefined) {
        const actor = recordedActor(local.app.world, row.splits[target.entityIndex]!);
        if (!actor) throw Error("Recorded lifetime unavailable at this step");
        editor.select([actor]);
      }
    } catch (reason) {
      if (request === navigation.current) fail(reason);
    }
  }
  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.line)}>
        <input
          hidden
          type="file"
          ref={file}
          accept=".takten-frames,.json"
          onChange={(event) => {
            const item = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (item) void read(item);
          }}
        />
        <Button disabled={connection.kind !== "idle"} onClick={() => file.current?.click()}>
          Open trace
        </Button>
        {connection.kind === "idle" ? (
          <>
            <TextInput
              label="Dev server"
              value={endpoint}
              style={styles.field}
              onChange={setEndpoint}
            />
            <TextInput
              label="Pairing token"
              placeholder="Pairing token"
              type="password"
              autoComplete="off"
              style={styles.field}
              value={token}
              onChange={setToken}
            />
            <Button onClick={attach} disabled={!token}>
              Attach
            </Button>
          </>
        ) : (
          <>
            {connection.kind === "recording" ? (
              <Button onClick={() => connection.socket.send("stop")}>Stop and read</Button>
            ) : (
              <span>Waiting for device</span>
            )}
            <Button
              onClick={() => {
                connection.socket.close();
                source.current = null;
                setConnection({ kind: "idle" });
              }}
            >
              Detach
            </Button>
          </>
        )}
      </div>
      {error && (
        <div role="alert" {...stylex.props(styles.error)}>
          {error}
        </div>
      )}
      {trace && (
        <>
          <div title={trace.revision} {...stylex.props(styles.line, shared.muted)}>
            {trace.host} · {trace.backend} · {trace.width} × {trace.height} @ {trace.dpr} ·{" "}
            {trace.quality} · Build {trace.buildId ?? trace.codeHash} · Revision{" "}
            {trace.revision?.slice(0, 12) ?? "unavailable"} · Run {trace.run}
          </div>
          {gaps.map((gap) => (
            <div key={gap.from}>
              Missing frames {gap.from}–{gap.through}
            </div>
          ))}
          {run && (
            <div {...stylex.props(styles.row)}>
              Local Play · {exact ? "matching build" : "different build"} ·{" "}
              {formatMs(run.app.lastFrameMs)} ms
            </div>
          )}
          {!trace.revision && (
            <div>Use pinned project inputs for exact replays and source links.</div>
          )}
          {trace.replayUnavailable && <div>Replay unavailable · {trace.replayUnavailable}</div>}
          {observed && row && (
            <>
              <div {...stylex.props(styles.line)}>
                <Select
                  label="Original device frame"
                  value={row.frame}
                  items={trace.frames.map((entry) => ({
                    value: entry.frame,
                    title: `Frame ${entry.frame} · ${formatMs(entry.cpuMs)} ms · ${formatBytes(entry.uploadBytes)}`,
                  }))}
                  onChange={select}
                />
                <Button
                  onClick={() =>
                    select(
                      trace.frames.reduce((peak, next) =>
                        next.uploadBytes > peak.uploadBytes ? next : peak,
                      ).frame,
                    )
                  }
                >
                  Peak upload
                </Button>
                <Button
                  disabled={!trace.replay || !trace.revision || row.corrected}
                  onClick={() => void navigate({})}
                >
                  {row.corrected ? "Prediction corrected" : "Replay step " + row.step}
                </Button>
                <span>
                  {row.phase} · Device {row.generation} · Steps {observed.firstStep} → {row.step} ·
                  CPU {formatMs(row.cpuMs)} ms · GPU{" "}
                  {row.gpuMs === undefined ? row.gpuUnavailable : formatMs(row.gpuMs) + " ms"}
                </span>
                <span>
                  {row.draws} draws · Upload {formatBytes(row.uploadBytes)} · Correction{" "}
                  {row.correction
                    ? row.correction.steps + " steps, " + formatMs(row.correction.ms) + " ms"
                    : "unavailable"}
                </span>
              </div>
              <div {...stylex.props(styles.content)}>
                <div>
                  <strong>Systems and callbacks</strong>
                  {observed.systems.map((item, i) => (
                    <div key={i} {...stylex.props(styles.row)}>
                      <Button
                        look="link"
                        style={styles.link}
                        onClick={() =>
                          select(
                            trace.frames.reduce((peak, next) =>
                              next.systems[item.column]! > peak.systems[item.column]! ? next : peak,
                            ).frame,
                          )
                        }
                        title="Open this system’s slowest recorded frame"
                      >
                        {item.phase} · {item.name}
                      </Button>{" "}
                      · {formatMs(item.ms)} ms
                    </div>
                  ))}
                </div>
                <div>
                  <strong>Passes and uploads</strong>
                  {row.passCosts.map((pass, i) => (
                    <div key={i} {...stylex.props(styles.row)}>
                      {pass.id} · {pass.material} {pass.draws} draws · {formatMs(pass.cpuMs)} ms
                    </div>
                  ))}
                  {row.uploads.map((item, i) => (
                    <div key={i}>
                      {assetLink(item.owner)} #{item.id} · {formatBytes(item.bytes)}
                    </div>
                  ))}
                  {row.missing.map((item, i) => (
                    <div key={i} {...stylex.props(shared.muted)}>
                      {item}
                    </div>
                  ))}
                </div>
                <div>
                  <strong>Batch splits</strong>
                  {row.splits.map((split, i) => (
                    <div key={i} {...stylex.props(styles.row)}>
                      {split.passId} #{split.drawIndex} · {split.reason} · {split.material}{" "}
                      {split.detail}{" "}
                      {split.view && `· View ${split.view.world} #${split.view.entity}`}{" "}
                      {split.sourceSlots !== undefined && `· ${split.sourceSlots} sources`}{" "}
                      {split.ineligible}
                      {split.entity !== undefined &&
                        (split.world === "game" ? (
                          <Button
                            look="link"
                            disabled={!trace.replay || !trace.revision || row.corrected}
                            onClick={() => void navigate({ entityIndex: i })}
                          >
                            {split.world} #{split.entity}
                          </Button>
                        ) : (
                          <span>
                            {" "}
                            · {split.world} #{split.entity}
                          </span>
                        ))}
                      {split.asset && <> · {assetLink(split.asset)}</>}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
