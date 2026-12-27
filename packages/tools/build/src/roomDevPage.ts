import {
  ROOM_DEV_CONTROLLER_HEADER,
  ROOM_DEV_ROUTE_BASE,
  type PeerLabel,
  type RoomDevStatus,
} from "./roomDev";
const scriptJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
export function pairedPeerFrameHead(options: {
  readonly peer: PeerLabel;
  readonly generation: string;
  readonly round: number;
  readonly wsPrefix: string;
  readonly apiPrefix: string;
  readonly rpcPrefix: string;
}): string {
  const peer = scriptJson(options.peer);
  const generation = scriptJson(options.generation);
  const wsPrefix = scriptJson(options.wsPrefix);
  return `<base href="/" />
<script>
(() => {
  const PEER = ${peer};
  const GENERATION = ${generation};
  let round = ${scriptJson(options.round)};
  const API_PREFIX = ${scriptJson(options.apiPrefix)};
  const RPC_PREFIX = ${scriptJson(options.rpcPrefix)};
  const WS_PREFIX = ${wsPrefix};
  const ORIGIN = window.location.origin;

  // 1. Per-iframe in-memory Storage isolation (zero shared browser localStorage/sessionStorage).
  const createMemoryStorage = () => {
    const map = new Map();
    return {
      get length() {
        return map.size;
      },
      clear() {
        map.clear();
      },
      getItem(key) {
        const k = String(key);
        return map.has(k) ? map.get(k) : null;
      },
      key(index) {
        return Array.from(map.keys())[index] ?? null;
      },
      removeItem(key) {
        map.delete(String(key));
      },
      setItem(key, value) {
        map.set(String(key), String(value));
      },
    };
  };
  for (const prop of ["localStorage", "sessionStorage"]) {
    const store = createMemoryStorage();
    Object.defineProperty(window, prop, {
      configurable: true,
      enumerable: true,
      get: () => store,
    });
  }

  // 2. Single-owner focus gating + automatic release of held keys & pointers on focus loss.
  let hasFocusOwner = PEER === "A";
  let input = "lobby";
  const enabled = () => hasFocusOwner && input !== "suspended";
  globalThis.__taktenInputEnabled = enabled;
  const heldKeys = new Set();
  const activePointers = new Set();
  let syntheticRelease = false;

  const releaseAllInput = () => {
    syntheticRelease = true;
    try {
      for (const code of Array.from(heldKeys)) {
        heldKeys.delete(code);
        window.dispatchEvent(new KeyboardEvent("keyup", { code, key: code, bubbles: true }));
      }
      const canvas = document.querySelector("canvas");
      for (const pointerId of Array.from(activePointers)) {
        activePointers.delete(pointerId);
        const target = canvas || window;
        if (typeof PointerEvent === "function") {
          target.dispatchEvent(
            new PointerEvent("pointercancel", { pointerId, buttons: 0, bubbles: true }),
          );
        }
      }
      window.dispatchEvent(new Event("blur"));
    } finally {
      syntheticRelease = false;
    }
  };

  window.addEventListener(
    "keydown",
    (event) => {
      if (syntheticRelease) return;
      if (!enabled()) {
        event.stopImmediatePropagation();
        return;
      }
      heldKeys.add(event.code);
    },
    true,
  );

  window.addEventListener(
    "keyup",
    (event) => {
      if (syntheticRelease) return;
      heldKeys.delete(event.code);
      if (!enabled()) {
        event.stopImmediatePropagation();
      }
    },
    true,
  );

  window.addEventListener(
    "pointerdown",
    (event) => {
      if (syntheticRelease) return;
      if (!enabled()) {
        window.parent?.postMessage(
          { type: "takten:room-dev-focus-request", generation: GENERATION, peer: PEER },
          ORIGIN,
        );
        event.stopImmediatePropagation();
        return;
      }
      activePointers.add(event.pointerId);
    },
    true,
  );

  for (const type of ["pointermove", "wheel", "pointerup", "pointercancel"]) {
    window.addEventListener(
      type,
      (event) => {
        if (syntheticRelease) return;
        if (type === "pointerup" || type === "pointercancel")
          activePointers.delete(event.pointerId);
        if (!enabled()) event.stopImmediatePropagation();
      },
      true,
    );
  }

  let attempt;
  let pending;
  let submitted;
  let requestNumber = 0;
  let grantedPool;
  // A new wait can start while the host is still deciding the previous withdrawal.
  function submitRequest() {
    if (!pending || submitted) return;
    const { phase, key, id, done, connectionId } = pending;
    if (!connectionId || pending.round !== round) {
      pending = undefined;
      if (phase === "cancelled") done("ready");
      else if (grantedPool) done(key === grantedPool ? "ready" : "mismatch");
      else done({ reason: "No paired room has been admitted" });
      return;
    }
    submitted = pending;
    const details = phase === "waiting" ? { pool: key } : { roomIncarnation: key };
    report({ phase, connectionId, requestId: id, ...details });
  }
  function finishRequest(answer) {
    const request = submitted;
    submitted = undefined;
    if (request !== pending) {
      submitRequest();
      return;
    }
    pending = undefined;
    request.done(answer);
  }
  window.addEventListener("message", (event) => {
    if (event.origin !== ORIGIN || event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.generation !== GENERATION) return;
    if (msg.type === "takten:room-dev-progress") {
      if (msg.round < round) return;
      const decision = msg.decision;
      const matches = submitted?.phase === "waiting" &&
        submitted.id === decision?.requestId && submitted.round === decision.round;
      if (msg.round > round) {
        grantedPool = matches ? submitted.key : undefined;
        round = msg.round;
        attempt = undefined;
        input = "lobby";
      } else if (msg.phase === "settled" || msg.phase === "waiting") {
        if (input === "playing") releaseAllInput();
        input = "settled";
      }
      if (matches) finishRequest(decision.result);
    } else if (msg.type === "takten:room-dev-reply") {
      if (!submitted || submitted.id !== msg.requestId) return;
      if (!msg.reason && submitted.phase === "cancelled" && attempt === submitted.connectionId)
        attempt = undefined;
      finishRequest(msg.reason ? { reason: msg.reason } : "ready");
    } else if (msg.type === "takten:room-dev-focus") {
      const next = Boolean(msg.focused);
      if (!next && hasFocusOwner) {
        hasFocusOwner = false;
        releaseAllInput();
      } else if (next) {
        hasFocusOwner = true;
        window.focus();
      }
    }
  });

  const report = (details) =>
    window.parent.postMessage(
      { type: "takten:room-dev-peer-status", generation: GENERATION, round, peer: PEER, ...details },
      ORIGIN,
    );
  globalThis.__taktenRoomView = {
    headers(raw) {
      const url = new URL(raw, ORIGIN);
      if (
        url.origin === ORIGIN &&
        (url.pathname === RPC_PREFIX ||
          url.pathname === API_PREFIX ||
          url.pathname.startsWith(API_PREFIX + "/"))
      )
        return { "x-takten-dev-generation": GENERATION };
    },
    admission(raw) {
      const url = new URL(raw, ORIGIN);
      if (url.origin !== ORIGIN || url.pathname !== API_PREFIX + "/session" || attempt) return;
      const requested = round;
      return (status) => {
        if (requested !== round || attempt) return;
        if (status >= 200 && status < 300) {
          report({ phase: "authenticated" });
        } else {
          report({ phase: "failed", reason: "login failed (" + status + ")" });
        }
      };
    },
    settled(roomIncarnation) {
      if (attempt) report({ phase: "settled", connectionId: attempt, roomIncarnation });
    },
    request(phase, key, done) {
      if (pending) {
        done({ reason: "A room request is already pending" });
        return;
      }
      const id = ++requestNumber;
      const connectionId = attempt;
      pending = { id, phase, key, round, connectionId, done };
      submitRequest();
      return () => {
        if (pending?.id !== id) return;
        pending = undefined;
        if (phase === "waiting" && submitted?.id === id)
          report({ phase: "withdrawn", connectionId, requestId: id });
      };
    },
    open(raw) {
      const parsed = new URL(raw, ORIGIN);
      if (
        parsed.origin !== ORIGIN.replace(/^http/, "ws") ||
        !parsed.pathname.startsWith(WS_PREFIX + "/")
      )
        return;
      const connectionId = crypto.randomUUID();
      attempt = connectionId;
      report({ phase: "admitting", connectionId });
      parsed.pathname =
        ${scriptJson(ROOM_DEV_ROUTE_BASE + "/ws/")} + GENERATION + "/" + round + "/" + PEER + "/" + connectionId + parsed.pathname;
      let protocol;
      let admission;
      return {
        url: parsed.href,
        event(event) {
          if (attempt !== connectionId) return;
          if (event.type === "open") {
            protocol = event.protocol;
            grantedPool = undefined;
          } else if (event.type === "close") {
            protocol = undefined;
            if (input === "playing") {
              input = "suspended";
              releaseAllInput();
            }
          }
        },
        phase(phase, seat) {
          if (attempt !== connectionId || !protocol) return;
          if (phase === "playing" && input !== "settled") {
            if (input === "lobby") releaseAllInput();
            input = "playing";
          }
          // A resync installs another baseline on this socket. The controller tracks admission
          // once per connection, so forwarding every new ready/play pair backs up reconnects.
          if (admission?.phase === "playing" && seat === admission.seat && (phase === "ready" || phase === "playing")) return;
          if (
            (!admission && phase === "loading") ||
            (admission?.phase === "loading" && phase === "ready" && seat === admission.seat) ||
            (admission?.phase === "ready" && phase === "playing" && seat === admission.seat)
          ) {
            admission = { phase, seat };
          }
          report({
            connectionId,
            phase,
            seat,
            protocol,
            baselineInstalled: phase !== "loading",
            startMapped: phase === "playing",
          });
        },
      };
    },
  };
  // The game may fail before a socket exists. Never forward arbitrary error text.
  const fail = () =>
    report({
      phase: "failed",
      connectionId: attempt,
      reason: "Game startup or admission failed",
    });
  addEventListener("error", fail);
  addEventListener("unhandledrejection", fail);
})();
</script>`;
}

export interface RenderPairedRoomPageOptions {
  readonly projectName: string;
  readonly generation: string;
  readonly status: RoomDevStatus;
  readonly eventsUrl: string;
}

/**
 * Renders the single paired local development page served at `/` when `--room-peers 2` is active.
 * Keeps labels, status, focus switching, and local reconnect controls strictly outside game content.
 */
export function renderPairedRoomPage({
  projectName,
  generation,
  status,
  eventsUrl,
}: RenderPairedRoomPageOptions): string {
  const safeName = Bun.escapeHTML(projectName);
  const safeGen = Bun.escapeHTML(generation);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — Paired Room Dev (A / B)</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; width: 100%; height: 100%; background: #0c1118; color: #e2e8f0; font: 13px/1.4 system-ui, -apple-system, sans-serif; overflow: hidden; }
    .shell { display: flex; flex-direction: column; width: 100%; height: 100%; }
    .bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 14px; background: #141c27;  flex-shrink: 0; }
    .title { font-weight: 600; color: #f8fafc; }
    .meta { color: #94a3b8; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 8px; padding: 8px; flex: 1; min-height: 0; }
    .pane { display: flex; flex-direction: column; border: 2px solid #243042; border-radius: 8px; overflow: hidden; background: #090d13; min-height: 0; }
    .pane.focused { border-color: #22b8cf; }
    .pane-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; background: #111824;  flex-shrink: 0; }
    .badge { min-width:0; display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
    .pill { padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; background: #1e293b; color: #cbd5e1; }
    .pill.playing { background: #14532d; color: #bbf7d0; }
    .pill.reconnecting { background: #78350f; color: #fde68a; }
    .pill.failed { background: #7f1d1d; color: #fecaca; }
    .badge > span:first-child { white-space:nowrap; }
    .badge .meta { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .actions { display: flex; gap: 6px; flex-shrink:0; }
    @media(max-width: 990px){.pane-head{flex-wrap:wrap}.badge{width:100%}.actions{margin-left:auto}}
    @media(max-width: 660px){.grid{grid-template-columns:1fr;grid-template-rows:repeat(2,minmax(0,1fr))}.bar{flex-wrap:wrap}.pane-head{gap:3px}.bar .meta{font-size:10px}}
    button { cursor: pointer; border: 1px solid #334155; background: #1e293b; color: #f1f5f9; border-radius: 5px; padding: 3px 9px; font: inherit; font-size: 12px; }
    button:hover { background: #334155; }
    button.active { border-color: #22b8cf; color: #67e8f9; }
    iframe { min-height:0; width: 100%; flex: 1; border: 0; background: #000; }
  </style>
</head>
<body>
  <div class="shell" data-generation="${safeGen}">
    <header class="bar">
      <div class="title">${safeName} · Paired Room Dev</div>
      <div class="meta" id="room-summary">gen ${safeGen.slice(0, 8)} · ${Bun.escapeHTML(status.source)}:${Bun.escapeHTML(status.revision.slice(0, 8))}</div>
    </header>
    <main class="grid">
      <section class="pane focused" id="pane-A" data-peer="A">
        <div class="pane-head">
          <div class="badge">
            <span>Peer A</span>
            <span class="pill" id="phase-A">connecting</span>
            <span class="meta" id="detail-A"></span>
          </div>
          <div class="actions">
            <button type="button" id="focus-A" class="active">Focus A</button>
            <button type="button" id="reconnect-A">Reconnect A</button>
          </div>
        </div>
      </section>
      <section class="pane" id="pane-B" data-peer="B">
        <div class="pane-head">
          <div class="badge">
            <span>Peer B</span>
            <span class="pill" id="phase-B">connecting</span>
            <span class="meta" id="detail-B"></span>
          </div>
          <div class="actions">
            <button type="button" id="focus-B">Focus B</button>
            <button type="button" id="reconnect-B">Reconnect B</button>
          </div>
        </div>
      </section>
    </main>
  </div>
  <script>
(async () => {
  const ORIGIN = window.location.origin;
  const base = ${scriptJson(ROOM_DEV_ROUTE_BASE)};
  const frames = {};
  let GENERATION = ${scriptJson(generation)};
  let session = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  let controller;
  const labels = ["A", "B"];
  const summary = document.getElementById("room-summary");
  const panes = {
    A: document.getElementById("pane-A"),
    B: document.getElementById("pane-B"),
  };
  const focusBtns = {
    A: document.getElementById("focus-A"),
    B: document.getElementById("focus-B"),
  };
  let focusedPeer = "A";

  const renderStatus = (next, decision) => {
    if (!next || next.generation !== GENERATION) return;
    for (const label of ["A", "B"]) {
      const peer = next.peers?.[label];
      if (!peer) continue;
      const reconnect = document.getElementById("reconnect-" + label);
      reconnect.disabled = !frames[label] || peer.phase === "settled" || peer.phase === "waiting";
      reconnect.onclick = () => submit("/reconnect", { peer: label, round: next.round });
      frames[label]?.contentWindow?.postMessage(
        { type: "takten:room-dev-progress", generation: GENERATION, round: next.round, phase: peer.phase,
          decision: decision && { round: decision.round, result: decision.result, requestId: decision[label] } },
        ORIGIN,
      );
      const pill = document.getElementById("phase-" + label);
      const detail = document.getElementById("detail-" + label);
      if (pill) {
        pill.textContent = peer.phase;
        pill.className = "pill " + peer.phase;
      }
      if (detail) {
        if ("seat" in peer) {
          detail.textContent = "seat " + peer.seat + " · " + peer.roomId + " · " + peer.protocol;
        } else if ("reason" in peer) {
          detail.textContent = peer.reason;
        } else {
          detail.textContent = "";
        }
        detail.title = detail.textContent;
      }
    }
  };

  const setFocus = (target) => {
    if (target !== "A" && target !== "B") return;
    focusedPeer = target;
    for (const label of labels) {
      frames[label]?.contentWindow?.postMessage(
        { type: "takten:room-dev-focus", generation: GENERATION, focused: label === target },
        ORIGIN,
      );
      panes[label]?.classList.toggle("focused", label === target);
      focusBtns[label]?.classList.toggle("active", label === target);
    }
  };

  const detach = () => {
    for (const label of labels) {
      frames[label]?.remove();
      delete frames[label];
      focusBtns[label].disabled = true;
      document.getElementById("reconnect-" + label).disabled = true;
    }
  };
  let pending = Promise.resolve();
  function submit(path, body, reply) {
    const generation = GENERATION;
    pending = pending
      .then(async () => {
        if (generation !== GENERATION || !controller) return;
        const res = await fetch(base + path, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + session,
            ${scriptJson(ROOM_DEV_CONTROLLER_HEADER)}: controller,
          },
          body: JSON.stringify({ ...body, generation }),
        });
        const data = await res.json();
        if (generation !== GENERATION) return;
        // A committed grant wins the race. Deliver its exact decision over the event stream.
        if (body.phase === "withdrawn" && data.status?.round > body.round) return;
        reply?.(res.ok ? undefined : data.reason || "Control request refused");
        if (!res.ok && data.status && data.error !== "invalid_transition")
          renderStatus(data.status);
        if (!res.ok && !data.status) summary.textContent = data.reason || "Control request refused";
      })
      .catch(() => {
        if (generation !== GENERATION) return;
        reply?.("Room control unavailable");
        summary.textContent = "Room control unavailable";
      });
  }
  for (const label of labels) {
    focusBtns[label].onclick = () => setFocus(label);
  }
  addEventListener("message", (event) => {
    const msg = event.data;
    if (
      event.origin !== ORIGIN ||
      msg?.generation !== GENERATION ||
      !labels.includes(msg.peer) ||
      !frames[msg.peer] ||
      event.source !== frames[msg.peer].contentWindow
    )
      return;
    if (msg.type === "takten:room-dev-focus-request") setFocus(msg.peer);
    if (msg.type === "takten:room-dev-peer-status") {
      const { type, ...body } = msg;
      submit("/status", body, (reason) => {
        if (body.requestId && (reason || body.phase !== "waiting"))
          event.source.postMessage({
            type: "takten:room-dev-reply", generation: GENERATION, requestId: body.requestId, reason,
          }, ORIGIN);
      });
    }
  });
  detach();
  if (!session) {
    summary.textContent = "Open the controller launch link to play";
    return;
  }
  const authorize = async () => {
    const response = await fetch(base + "/session", {
      method: "POST",
      headers: { Authorization: "Bearer " + session },
    });
    if (!response.ok) throw new Error("Launch authorization expired");
    const data = await response.json();
    session = data.session;
    return data;
  };
  let initial;
  try {
    initial = await authorize();
  } catch {
    summary.textContent = "Launch authorization expired";
    return;
  }
  const events = new EventSource(${scriptJson(eventsUrl)});
  let disconnectTimer;
  let mounting;
  let lifecycle;
  const stop = () => {
    clearTimeout(disconnectTimer);
    events.close();
    controller = undefined;
    lifecycle = "ended";
    detach();
    summary.textContent = "Run ended";
  };
  events.onerror = () => {
    disconnectTimer ??= setTimeout(stop, 2000);
  };
  events.onopen = () => {
    clearTimeout(disconnectTimer);
    disconnectTimer = undefined;
  };
  async function mount(generation) {
    if (mounting === generation || frames.A) return;
    mounting = generation;
    try {
      const data =
        initial?.status.generation === generation && initial.lifecycle === "ready"
          ? initial
          : await authorize();
      initial = undefined;
      if (
        lifecycle !== "ready" ||
        data.lifecycle !== "ready" ||
        data.status.generation !== GENERATION ||
        generation !== GENERATION
      )
        return;
      controller = data.controller;
      for (const label of labels) {
        const frame = document.createElement("iframe");
        frame.id = "frame-" + label;
        frame.title = "Peer " + label;
        frame.src = base + "/peer/" + label + "?generation=" + encodeURIComponent(generation);
        frames[label] = frame;
        frame.onload = () => {
          if (frames[label] === frame) setFocus(focusedPeer);
        };
        panes[label].append(frame);
        focusBtns[label].disabled = false;
      }
      renderStatus(data.status);
    } catch {
      stop();
    } finally {
      if (mounting === generation) mounting = undefined;
    }
  }
  events.onmessage = ({ data }) => {
    const event = JSON.parse(data);
    if (!event.room) return;
    const { phase, status } = event.room;
    if (phase !== "ready" || GENERATION !== status.generation) {
      controller = undefined;
      detach();
      focusedPeer = "A";
    }
    lifecycle = phase;
    GENERATION = status.generation;
    document.querySelector(".shell").dataset.generation = GENERATION;
    summary.textContent =
      phase +
      " · " +
      GENERATION.slice(0, 8) +
      " · " +
      status.source +
      ":" +
      status.revision.slice(0, 8);
    renderStatus(status, event.room.decision);
    if (phase === "ready") void mount(GENERATION);
    if (phase === "ended") stop();
  };
})();
</script>
</body>
</html>`;
}
