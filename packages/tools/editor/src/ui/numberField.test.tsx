import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { openWebView } from "@takten/tools-host";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { editorStyles } from "../styles";

setDefaultTimeout(30_000);

let tempDir = "";
let bundleText = "";
let bundleCss = "";
let resetCss = "";

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-numberfield-test-"));
  const uiDir = import.meta.dir;
  const entry = join(tempDir, "entry.tsx");
  await Bun.write(
    entry,
    `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AxisField, DraftRevision, FieldRow, NumberField, Pair } from ${JSON.stringify(join(uiDir, "index.ts"))};

const logs = {
  changes: [],
  drags: [],
  resets: 0,
  lockAttempts: 0,
  lockExits: 0,
};

function makeDrag(label, current, setVal) {
  let latest = current;
  const entry = { label, start: current, updates: [], outcome: null };
  logs.drags.push(entry);
  return {
    update(next) {
      latest = next;
      entry.updates.push(next);
      setVal(next);
    },
    commit() {
      entry.outcome = "commit";
      setVal(latest);
    },
    bail() {
      entry.outcome = "bail";
      setVal(entry.start);
    },
  };
}

function Harness() {
  const [mounted, setMounted] = useState(true);
  const [width, setWidth] = useState(100);
  const [revision, setRevision] = useState(0);
  const [mixed, setMixed] = useState(undefined);
  const [angle, setAngle] = useState(Math.PI / 2);
  const [x, setX] = useState(10);
  const [y, setY] = useState(20);
  const [plain, setPlain] = useState(50);

  window.__nf = {
    logs,
    getValues: () => ({ width, mixed, angle, x, y, plain }),
    receiveWidth: (value) => flushSync(() => {
      setRevision((n) => n + 1);
      setWidth(value);
    }),
    setMounted,
    resetAll: () => {
      logs.changes.length = 0;
      logs.drags.length = 0;
      logs.resets = 0;
      logs.lockAttempts = 0;
      logs.lockExits = 0;
      setMounted(true);
      setWidth(100);
      setMixed(undefined);
      setAngle(Math.PI / 2);
      setX(10);
      setY(20);
      setPlain(50);
    },
    mockPointerLock: (mode) => {
      let lockedEl = null;
      let pendingResolve = null;
      const queuedResolvers = [];
      Object.defineProperty(document, "pointerLockElement", {
        configurable: true,
        get: () => lockedEl,
      });
      document.exitPointerLock = () => {
        logs.lockExits += 1;
        lockedEl = null;
      };
      HTMLElement.prototype.requestPointerLock = function () {
        logs.lockAttempts += 1;
        if (mode === "throw") {
          throw new DOMException("Pointer lock denied", "SecurityError");
        }
        if (mode === "reject") {
          return Promise.reject(new DOMException("Pointer lock denied async", "NotAllowedError"));
        }
        if (mode === "void-async") {
          return undefined;
        }
        if (mode === "queue") {
          return new Promise((resolve) => {
            queuedResolvers.push(() => {
              lockedEl = this;
              resolve();
            });
          });
        }
        if (mode === "delayed") {
          return new Promise((resolve) => {
            pendingResolve = () => {
              lockedEl = this;
              resolve();
            };
          });
        }
        lockedEl = this;
        return Promise.resolve();
      };
      return {
        resolveDelayed: () => {
          pendingResolve?.();
          pendingResolve = null;
        },
        resolveAt: (index) => {
          queuedResolvers[index]?.();
          queuedResolvers[index] = null;
        },
        grantVoid: (el) => {
          lockedEl = el;
          document.dispatchEvent(new Event("pointerlockchange"));
        },
        dropLock: () => {
          lockedEl = null;
          document.dispatchEvent(new Event("pointerlockchange"));
        },
        isLocked: () => lockedEl !== null,
      };
    },
  };

  if (!mounted) return null;

  return (
    <div style={{ width: "320px", padding: "12px" }}>
      <DraftRevision value={revision}>
      <div id="row-width">
        <FieldRow>
          <NumberField
            label="Width"
            unit="px"
            unitPlacement="input"
            value={width}
            defaultValue={64}
            min={-500}
            max={500}
            step={1}
            onChange={(v) => {
              logs.changes.push(["width", v]);
              setWidth(v);
            }}
            onDrag={() => makeDrag("width", width, setWidth)}
          />
        </FieldRow>
      </div>
      </DraftRevision>
      <div id="row-mixed">
        <FieldRow>
          <NumberField
            label="Mixed"
            value={mixed}
            placeholder="-"
            min={-500}
            max={500}
            step={1}
            onChange={(v) => {
              logs.changes.push(["mixed", v]);
              setMixed(v);
            }}
            onDrag={() => makeDrag("mixed", mixed ?? 0, setMixed)}
            onReset={() => {
              logs.resets += 1;
              setMixed(0);
            }}
          />
        </FieldRow>
      </div>
      <div id="row-angle">
        <FieldRow>
          <NumberField
            label="Rotation"
            unit="°"
            scale={180 / Math.PI}
            value={angle}
            min={-Math.PI * 2}
            max={Math.PI * 2}
            step={Math.PI / 180}
            onChange={(v) => {
              logs.changes.push(["angle", v]);
              setAngle(v);
            }}
            onDrag={() => makeDrag("angle", angle, setAngle)}
          />
        </FieldRow>
      </div>
      <div id="row-axes">
        <FieldRow>
          <Pair>
            <AxisField
              axis="X"
              label="Position X"
              value={x}
              defaultValue={0}
              min={-500}
              max={500}
              step={1}
              onChange={(v) => {
                logs.changes.push(["x", v]);
                setX(v);
              }}
              onDrag={() => makeDrag("x", x, setX)}
            />
            <AxisField
              axis="Y"
              label="Position Y"
              value={y}
              min={-500}
              max={500}
              step={1}
              onChange={(v) => {
                logs.changes.push(["y", v]);
                setY(v);
              }}
              onDrag={() => makeDrag("y", y, setY)}
              onReset={() => {
                logs.resets += 1;
                setY(25);
              }}
            />
          </Pair>
        </FieldRow>
      </div>
      <div id="row-plain">
        <FieldRow>
          <NumberField
            label="Plain"
            value={plain}
            min={0}
            max={200}
            step={1}
            onChange={(v) => {
              logs.changes.push(["plain", v]);
              setPlain(v);
            }}
            onDrag={() => makeDrag("plain", plain, setPlain)}
          />
        </FieldRow>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
  );

  const styles = editorStyles();
  const resolveWorkspace: import("bun").BunPlugin = {
    name: "resolve-nf-browser-workspace",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
        try {
          return { path: Bun.resolveSync(args.path, uiDir) };
        } catch {
          return undefined;
        }
      });
    },
  };
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: join(tempDir, "browser"),
    naming: "bundle.js",
    target: "browser",
    plugins: [resolveWorkspace, styles.plugin],
  });
  if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
  bundleText = await Bun.file(join(tempDir, "browser", "bundle.js")).text();
  resetCss = await Bun.file(join(uiDir, "reset.css")).text();
  bundleCss = await styles.css();
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

describe("NumberField & AxisField precision scrubbing, expressions, and label reset", () => {
  test("keeps signed literals absolute, supports explicit relative prefixes, Escape cancel, and invalid revert", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const view = await openWebView({ width: 520, height: 520 });
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => window.__nf ? r() : setTimeout(tick, 20);
        tick();
      })`);

      const typeAndKey = (selector: string, text: string, key: "Enter" | "Escape") =>
        view.evaluate(`(async () => {
          const input = document.querySelector(${JSON.stringify(selector)});
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify(text)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
          await new Promise((r) => setTimeout(r, 20));
          const invalidWhileTyping = input.getAttribute("aria-invalid");
          input.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }));
          await new Promise((r) => setTimeout(r, 20));
          return { invalidWhileTyping, valueAfter: input.value };
        })()`);

      // A new session revision discards an unfinished field, even while it keeps keyboard focus.
      const concurrent = await view.evaluate(`(async () => {
        const input = document.querySelector("#row-width input");
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "42");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise(requestAnimationFrame);
        window.__nf.receiveWidth(75);
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        input.blur();
        await new Promise(requestAnimationFrame);
        return [window.__nf.getValues().width, input.value, window.__nf.logs.changes.length];
      })()`);
      expect(concurrent).toEqual([75, "75", 0]);

      // Signed literals commit absolute values.
      const signedAbs = (await typeAndKey("#row-width input", "-8", "Enter")) as {
        invalidWhileTyping: string;
        valueAfter: string;
      };
      expect(signedAbs.invalidWhileTyping).toBe("false");
      expect(signedAbs.valueAfter).toBe("-8");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(-8);

      // Pasted signed coordinate "+40" commits absolute 40
      await typeAndKey("#row-width input", "+40", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(40);

      // Explicit relative +=16, -=8, *2, *=0.5, /2, /=2
      await typeAndKey("#row-width input", "+=16", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(56);
      await typeAndKey("#row-width input", "-=8", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(48);
      await typeAndKey("#row-width input", "*2", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(96);
      await typeAndKey("#row-width input", "*=0.5", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(48);
      await typeAndKey("#row-width input", "/2", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(24);
      await typeAndKey("#row-width input", "/=2", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(12);

      // Escape reverts draft cleanly without committing
      const escaped = (await typeAndKey("#row-width input", "+=99", "Escape")) as {
        valueAfter: string;
      };
      expect(escaped.valueAfter).toBe("12");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(12);

      // Invalid expressions (div by zero, non-finite divisor) mark aria-invalid="true" and revert
      for (const bad of ["10/0", "1/1e999", "1/(1e308*10)"]) {
        const res = (await typeAndKey("#row-width input", bad, "Enter")) as {
          invalidWhileTyping: string;
          valueAfter: string;
        };
        expect(res.invalidWhileTyping).toBe("true");
        expect(res.valueAfter).toBe("12");
        expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(12);
      }

      // Mixed (undefined) field: signed -16 commits -16; unanchored +=10 or *2 is invalid and reverts
      await typeAndKey("#row-mixed input", "*2", "Enter");
      expect(await view.evaluate(`window.__nf.getValues().mixed`)).toBeUndefined();
      await typeAndKey("#row-mixed input", "+=10", "Enter");
      expect(await view.evaluate(`window.__nf.getValues().mixed`)).toBeUndefined();
      await typeAndKey("#row-mixed input", "-16", "Enter");
      expect((await view.evaluate(`window.__nf.getValues().mixed`)) as number).toBe(-16);

      // Scaled angle field (90 deg) supports relative *=0.5 -> 45 deg
      await typeAndKey("#row-angle input", "*=0.5", "Enter");
      const angleAfter = (await view.evaluate(`window.__nf.getValues().angle`)) as number;
      expect(Math.abs(angleAfter - Math.PI / 4)).toBeLessThan(1e-6);
    } finally {
      view.close();
      server.stop(true);
    }
  });

  test("manages scrub gesture lifecycle across bare click, delayed async lock, Escape, cancel, lost capture, lock drop, blur, and unmount", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const view = await openWebView({ width: 520, height: 520 });
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => window.__nf ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // 1. Bare click (below threshold) NEVER calls requestPointerLock
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        window.__nf.mockPointerLock("grant");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 51, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 51, bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      expect((await view.evaluate(`window.__nf.logs.lockAttempts`)) as number).toBe(0);
      expect((await view.evaluate(`window.__nf.logs.drags.length`)) as number).toBe(0);

      // A remote edit between pointer-down and the first movement invalidates the pressed value.
      expect(
        await view.evaluate(`(async () => {
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 10, button: 0, clientX: 50, bubbles: true }));
        window.__nf.receiveWidth(72);
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 10, clientX: 70, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointerup", { pointerId: 10, clientX: 70, bubbles: true }));
        await new Promise(requestAnimationFrame);
        return [window.__nf.getValues().width, window.__nf.logs.drags.length];
      })()`),
      ).toEqual([72, 0]);

      // 2. Scrubbing requests pointer lock after threshold, accumulates movementX with Shift/Alt, commits once on release
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        window.__nf.mockPointerLock("grant");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, clientX: 55, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, clientX: 55, movementX: 2, shiftKey: true, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, clientX: 55, movementX: 10, altKey: true, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, clientX: 55, bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(126);
      expect((await view.evaluate(`window.__nf.logs.lockAttempts`)) as number).toBe(1);
      expect((await view.evaluate(`window.__nf.logs.lockExits`)) as number).toBe(1);

      // 3. Delayed async lock resolving AFTER release immediately exits pointer lock cleanly
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        const ctrl = window.__nf.mockPointerLock("delayed");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 3, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 3, clientX: 55, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointerup", { pointerId: 3, clientX: 55, bubbles: true }));
        ctrl.resolveDelayed();
        await new Promise((r) => setTimeout(r, 20));
        window.__delayedCheck = { locked: ctrl.isLocked(), exits: window.__nf.logs.lockExits };
      })()`);
      expect(await view.evaluate(`window.__delayedCheck`)).toEqual({ locked: false, exits: 1 });

      // 4. Escape BEFORE threshold aborts cleanly so later pointermove does not start a drag
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        window.__nf.mockPointerLock("grant");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 4, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 4, clientX: 51, bubbles: true }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 4, clientX: 80, bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      expect((await view.evaluate(`window.__nf.logs.drags.length`)) as number).toBe(0);
      expect((await view.evaluate(`window.__nf.logs.lockAttempts`)) as number).toBe(0);

      // 5. Escape DURING active scrub bails drag and exits pointer lock
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        window.__nf.mockPointerLock("grant");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 5, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 5, clientX: 60, bubbles: true }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(100);
      expect(await view.evaluate(`window.__nf.logs.drags[0]?.outcome`)).toBe("bail");
      expect((await view.evaluate(`window.__nf.logs.lockExits`)) as number).toBe(1);

      // 6. pointercancel bails drag; lostpointercapture, external pointerlockchange, and window.blur settle cleanly
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        window.__nf.mockPointerLock("grant");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 6, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 6, clientX: 60, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 6, bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      expect(await view.evaluate(`window.__nf.logs.drags[0]?.outcome`)).toBe("bail");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(100);

      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        window.__nf.mockPointerLock("deny");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 7, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX: 60, bubbles: true }));
        label.dispatchEvent(new Event("lostpointercapture", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      expect(await view.evaluate(`window.__nf.logs.drags[0]?.outcome`)).toBe("commit");
      expect((await view.evaluate(`window.__nf.getValues().width`)) as number).toBe(110);

      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        const ctrl = window.__nf.mockPointerLock("grant");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 8, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 8, clientX: 60, bubbles: true }));
        ctrl.dropLock();
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      expect(await view.evaluate(`window.__nf.logs.drags[0]?.outcome`)).toBe("commit");

      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        const ctrl = window.__nf.mockPointerLock("grant");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 9, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 9, clientX: 60, bubbles: true }));
        window.dispatchEvent(new Event("blur"));
        await new Promise((r) => setTimeout(r, 20));
        window.__blurLocked = ctrl.isLocked();
      })()`);
      expect(await view.evaluate(`window.__blurLocked`)).toBe(false);
      expect(await view.evaluate(`window.__nf.logs.drags[0]?.outcome`)).toBe("commit");

      // 7. Unmount during active scrub settles drag and exits delayed lock on arrival
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        const ctrl = window.__nf.mockPointerLock("delayed");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 10, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 10, clientX: 60, bubbles: true }));
        window.__nf.setMounted(false);
        await new Promise((r) => setTimeout(r, 20));
        ctrl.resolveDelayed();
        await new Promise((r) => setTimeout(r, 20));
        window.__unmountCheck = {
          outcome: window.__nf.logs.drags[0]?.outcome,
          locked: ctrl.isLocked(),
          exits: window.__nf.logs.lockExits,
        };
      })()`);
      expect(await view.evaluate(`window.__unmountCheck`)).toEqual({
        outcome: "bail",
        locked: false,
        exits: 1,
      });

      // 7b. Event-based void requestPointerLock(): releasing before pointerlockchange exits late grant cleanly
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        const ctrl = window.__nf.mockPointerLock("void-async");
        const label = document.querySelector("#row-width span");
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 11, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 11, clientX: 60, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointerup", { pointerId: 11, clientX: 60, bubbles: true }));
        const exitsBeforeLateGrant = window.__nf.logs.lockExits;
        ctrl.grantVoid(label);
        await new Promise((r) => setTimeout(r, 20));
        window.__voidLateCheck = {
          exitsBeforeLateGrant,
          exitsAfterLateGrant: window.__nf.logs.lockExits,
          locked: ctrl.isLocked(),
          outcome: window.__nf.logs.drags[0]?.outcome,
        };
      })()`);
      expect(await view.evaluate(`window.__voidLateCheck`)).toEqual({
        exitsBeforeLateGrant: 0,
        exitsAfterLateGrant: 1,
        locked: false,
        outcome: "commit",
      });

      // 7c. Overlapping Promise requestPointerLock() calls on the same label: stale #1 never exits active #2 lock
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        const ctrl = window.__nf.mockPointerLock("queue");
        const label = document.querySelector("#row-width span");
        // Gesture 1 starts scrub and releases while Promise #0 is still pending
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 12, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 12, clientX: 58, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointerup", { pointerId: 12, clientX: 58, bubbles: true }));
        // Gesture 2 starts scrub on same label and Promise #1 resolves first
        label.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 13, button: 0, clientX: 50, bubbles: true }));
        label.dispatchEvent(new PointerEvent("pointermove", { pointerId: 13, clientX: 58, bubbles: true }));
        ctrl.resolveAt(1);
        await new Promise((r) => setTimeout(r, 20));
        const lockedAfterSecond = ctrl.isLocked();
        // Now stale Promise #0 resolves: MUST NOT disturb Gesture 2's live lock
        ctrl.resolveAt(0);
        await new Promise((r) => setTimeout(r, 20));
        const lockedAfterStaleFirst = ctrl.isLocked();
        const exitsDuringSecond = window.__nf.logs.lockExits;
        label.dispatchEvent(new PointerEvent("pointerup", { pointerId: 13, clientX: 58, bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
        window.__overlapCheck = {
          lockedAfterSecond,
          lockedAfterStaleFirst,
          exitsDuringSecond,
          lockedAfterRelease: ctrl.isLocked(),
          exitsAfterRelease: window.__nf.logs.lockExits,
        };
      })()`);
      expect(await view.evaluate(`window.__overlapCheck`)).toEqual({
        lockedAfterSecond: true,
        lockedAfterStaleFirst: true,
        exitsDuringSecond: 0,
        lockedAfterRelease: false,
        exitsAfterRelease: 1,
      });

      // 7d. Two-label event-based void requestPointerLock(): serialized per Document, late grant exits cleanly,
      //     and coordinator listeners detach once settled
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        const ctrl = window.__nf.mockPointerLock("void-async");
        let activeLockListeners = 0;
        const origAdd = document.addEventListener.bind(document);
        document.addEventListener = function (type, listener, opts) {
          if (type === "pointerlockchange" && opts && typeof opts === "object" && opts.signal) {
            activeLockListeners += 1;
            opts.signal.addEventListener("abort", () => {
              activeLockListeners -= 1;
            }, { once: true });
          }
          return origAdd(type, listener, opts);
        };
        try {
          const labelA = document.querySelector("#row-width span");
          const labelB = document.querySelector("#row-plain span");

          // Case 1: Start & release A while A's void lock is pending -> start & release B while A is still pending
          labelA.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 14, button: 0, clientX: 50, bubbles: true }));
          labelA.dispatchEvent(new PointerEvent("pointermove", { pointerId: 14, clientX: 58, bubbles: true }));
          labelA.dispatchEvent(new PointerEvent("pointerup", { pointerId: 14, clientX: 58, bubbles: true }));

          labelB.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 15, button: 0, clientX: 50, bubbles: true }));
          labelB.dispatchEvent(new PointerEvent("pointermove", { pointerId: 15, clientX: 62, bubbles: true }));
          labelB.dispatchEvent(new PointerEvent("pointerup", { pointerId: 15, clientX: 62, bubbles: true }));
          await new Promise((r) => setTimeout(r, 20));

          const attemptsAfterBoth = window.__nf.logs.lockAttempts;
          const plainAfterPointerCaptureScrub = window.__nf.getValues().plain;
          const listenersBeforeGrant = activeLockListeners;

          // Late pointerlockchange grant for A arrives -> exits once and detaches listeners
          ctrl.grantVoid(labelA);
          await new Promise((r) => setTimeout(r, 20));
          const case1 = {
            attemptsAfterBoth,
            plainAfterPointerCaptureScrub,
            listenersBeforeGrant,
            listenersAfterGrant: activeLockListeners,
            exitsAfterGrant: window.__nf.logs.lockExits,
            lockedAfterGrant: ctrl.isLocked(),
          };

          // Case 2: Start & release A -> start active scrub on B -> A's late grant arrives mid-B-scrub ->
          //         A is immediately exited without disturbing B's ongoing pointer-capture scrub
          window.__nf.resetAll();
          await new Promise((r) => setTimeout(r, 20));
          labelA.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 16, button: 0, clientX: 50, bubbles: true }));
          labelA.dispatchEvent(new PointerEvent("pointermove", { pointerId: 16, clientX: 56, bubbles: true }));
          labelA.dispatchEvent(new PointerEvent("pointerup", { pointerId: 16, clientX: 56, bubbles: true }));

          labelB.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 17, button: 0, clientX: 50, bubbles: true }));
          labelB.dispatchEvent(new PointerEvent("pointermove", { pointerId: 17, clientX: 55, bubbles: true }));
          // Late grant for A arrives while B is still actively scrubbing
          ctrl.grantVoid(labelA);
          // B continues scrubbing via pointer capture and releases cleanly
          labelB.dispatchEvent(new PointerEvent("pointermove", { pointerId: 17, clientX: 65, bubbles: true }));
          labelB.dispatchEvent(new PointerEvent("pointerup", { pointerId: 17, clientX: 65, bubbles: true }));
          await new Promise((r) => setTimeout(r, 20));

          window.__twoLabelVoidCheck = {
            case1,
            case2: {
              attempts: window.__nf.logs.lockAttempts,
              exits: window.__nf.logs.lockExits,
              locked: ctrl.isLocked(),
              plain: window.__nf.getValues().plain,
              listeners: activeLockListeners,
            },
          };
        } finally {
          document.addEventListener = origAdd;
        }
      })()`);
      expect(await view.evaluate(`window.__twoLabelVoidCheck`)).toEqual({
        case1: {
          attemptsAfterBoth: 1,
          plainAfterPointerCaptureScrub: 62,
          listenersBeforeGrant: 1,
          listenersAfterGrant: 0,
          exitsAfterGrant: 1,
          lockedAfterGrant: false,
        },
        case2: {
          attempts: 1,
          exits: 1,
          locked: false,
          plain: 65,
          listeners: 0,
        },
      });

      // 8. Double-click label reset: NumberField defaultValue, AxisField defaultValue, AxisField onReset, and no-op when neither is set
      await view.evaluate(`(async () => {
        window.__nf.resetAll();
        await new Promise((r) => setTimeout(r, 20));
        document.querySelector("#row-width span").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        const axes = [...document.querySelectorAll("#row-axes span[aria-hidden='true']")];
        axes[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        axes[1].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        document.querySelector("#row-plain span").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      })()`);
      const afterReset = (await view.evaluate(`({
        values: window.__nf.getValues(),
        resets: window.__nf.logs.resets,
      })`)) as { values: { width: number; x: number; y: number; plain: number }; resets: number };
      expect(afterReset.values.width).toBe(64);
      expect(afterReset.values.x).toBe(0);
      expect(afterReset.values.y).toBe(25);
      expect(afterReset.values.plain).toBe(50);
      expect(afterReset.resets).toBe(1);
    } finally {
      view.close();
      server.stop(true);
    }
  });
});
