import { expect, test } from "bun:test";
import { join } from "node:path";

test("electrobun.ts enforces createWindow security flags, button-label comma guards, drag validation, and dock progress clamping", async () => {
  const electrobunPath = join(import.meta.dir, "electrobun.ts");
  const harness = `
    import { Effect, Exit } from "effect";

    Bun.plugin({
      name: "electrobun-contract-stub",
      setup(build) {
        build.onResolve({ filter: /^electrobun\\// }, (args) => ({
          path: args.path,
          namespace: "eb-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "eb-stub" }, () => ({
          loader: "js",
          contents: \`
            export default { on() {}, once() {}, off() {} };
            export const setApplicationMenu = () => {};
            export class BrowserWindow {}
            export const isSupported = () => false;
            export const on = () => {};
            export const setMenu = () => {};
            export const setProgress = () => {};
            export const Screen = { getAllDisplays: () => [], getPrimaryDisplay: () => null };
            export const openFileDialog = async () => [];
            export const paths = { config: "/tmp/takten-cfg" };
            export const quit = () => {};
            export const showItemInFolder = () => {};
            export const showMessageBox = async () => ({ response: 0 });
          \`,
        }));
      },
    });

    const { createElectrobunNative, assertValidButtonLabels } = await import(${JSON.stringify(electrobunPath)});

    const createdWindows = [];
    const messageBoxCalls = [];
    const dockProgressCalls = [];
    const dragMoveCalls = [];
    const dragMoveWithEventCalls = [];
    let dragStopCalls = 0;
    let animationsDisabledCount = 0;

    class StubBrowserWindow {
      constructor(opts) {
        this.opts = opts;
        this.ptr = 0x1234;
        this.id = createdWindows.length + 1;
        this.buttonPositions = [];
        this.webview = {
          id: this.id,
          on: () => {},
          off: () => {},
          loadURL: () => {},
          setNavigationRules: () => {},
          executeJavascript: () => {},
          setPageZoom: () => {},
          getPageZoom: () => 1,
        };
        createdWindows.push(this);
      }
      on() {}
      off() {}
      setTitle() {}
      focus() {}
      close() { this.ptr = null; }
      minimize() {}
      maximize() {}
      unmaximize() {}
      isMaximized() { return false; }
      isFullScreen() { return false; }
      getFrame() { return this.opts.frame; }
      setWindowButtonPosition(x, y) { this.buttonPositions.push({ x, y }); }
    }

    const stubEvents = { on() {}, once() {}, off() {} };
    const native = createElectrobunNative({
      platform: "darwin",
      BrowserWindow: StubBrowserWindow,
      events: stubEvents,
      isDockSupported: () => true,
      setDockProgress: (value) => dockProgressCalls.push(value),
      showMessageBox: async (opts) => {
        messageBoxCalls.push(opts);
        return { response: 0 };
      },
      disableMacWindowAnimations: () => {
        animationsDisabledCount += 1;
      },
      loadMacWindowDragBridge: () => ({
        startWindowMove: (ptr) => dragMoveCalls.push(ptr),
        startWindowMoveWithEvent: (ptr, ts, count) =>
          dragMoveWithEventCalls.push({ ptr, ts, count }),
        stopWindowMove: () => { dragStopCalls += 1; },
      }),
    });

    const frame = { x: 10, y: 20, width: 800, height: 600 };

    // 1. Locked window security flags: url=null, sandbox=true, allowedProtocols={views:false,appData:false}.
    const lockedWin = native.createWindow({
      title: "Locked",
      frame,
      locked: true,
      rules: ["^*", "http://localhost:4310", "http://localhost:4310/*"],
      titleBarStyle: "hiddenInset",
      trafficLightOffset: { x: 14, y: 12 },
    });
    const lockedRaw = createdWindows[0];

    // 2. Unlocked packaged game window: url=null, sandbox=false, allowedProtocols={views:true,appData:false}.
    native.createWindow({
      title: "Game",
      frame,
      locked: false,
      rules: ["^*", "views://game/*"],
    });
    const unlockedRaw = createdWindows[1];

    // 3. startWindowDrag argument validation & closed-ptr guard.
    lockedWin.startWindowDrag({ mouseDownTimestamp: 1234.5, clickCount: 1 });
    lockedWin.startWindowDrag({ mouseDownTimestamp: -5, clickCount: 1 });
    lockedWin.startWindowDrag({ mouseDownTimestamp: Number.NaN, clickCount: 1 });
    lockedWin.startWindowDrag({ mouseDownTimestamp: 10, clickCount: 0 });
    lockedWin.startWindowDrag({ mouseDownTimestamp: 10, clickCount: 1.5 });
    lockedWin.startWindowDrag({ mouseDownTimestamp: 10, clickCount: 0x100000000 });
    lockedWin.stopWindowDrag();
    lockedWin.close();
    lockedWin.startWindowDrag({ mouseDownTimestamp: 99, clickCount: 1 });

    // 4. assertValidButtonLabels direct + via ask/choose rejects commas before showMessageBox.
    let directCommaThrew = false;
    try {
      assertValidButtonLabels(["OK", "Wait, cancel"]);
    } catch {
      directCommaThrew = true;
    }
    const askBadExit = await Effect.runPromiseExit(
      native.ask({ message: "Save?", confirm: "Yes, save", cancel: "No" }),
    );
    const chooseBadExit = await Effect.runPromiseExit(
      native.choose({ message: "Pick", buttons: ["Save", "Don't, Save"] }),
    );
    const askGood = await Effect.runPromise(
      native.ask({ message: "Save?", confirm: "Save", cancel: "Cancel" }),
    );

    // 5. setDockProgress clamps to [0, 1], forwards null, ignores NaN/Infinity.
    native.setDockProgress(-0.5);
    native.setDockProgress(0.42);
    native.setDockProgress(2.5);
    native.setDockProgress(Number.NaN);
    native.setDockProgress(Number.POSITIVE_INFINITY);
    native.setDockProgress(null);

    console.log(JSON.stringify({
      animationsDisabledCount,
      lockedOpts: lockedRaw.opts,
      lockedButtonPositions: lockedRaw.buttonPositions,
      unlockedOpts: unlockedRaw.opts,
      dragMoveWithEventCalls,
      dragMoveCalls,
      dragStopCalls,
      directCommaThrew,
      askBadFailed: Exit.isFailure(askBadExit),
      chooseBadFailed: Exit.isFailure(chooseBadExit),
      askGood,
      messageBoxCallCount: messageBoxCalls.length,
      dockProgressCalls,
    }));
  `;

  const proc = Bun.spawn([process.execPath, "-e", harness], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);

  const result = JSON.parse(stdout.trim()) as {
    readonly animationsDisabledCount: number;
    readonly lockedOpts: {
      readonly url: unknown;
      readonly sandbox: boolean;
      readonly allowedProtocols: { readonly views: boolean; readonly appData: boolean };
      readonly navigationRules: string;
      readonly titleBarStyle: string;
    };
    readonly lockedButtonPositions: readonly { readonly x: number; readonly y: number }[];
    readonly unlockedOpts: {
      readonly url: unknown;
      readonly sandbox: boolean;
      readonly allowedProtocols: { readonly views: boolean; readonly appData: boolean };
      readonly navigationRules: string;
    };
    readonly dragMoveWithEventCalls: readonly {
      readonly ptr: number;
      readonly ts: number;
      readonly count: number;
    }[];
    readonly dragMoveCalls: readonly number[];
    readonly dragStopCalls: number;
    readonly directCommaThrew: boolean;
    readonly askBadFailed: boolean;
    readonly chooseBadFailed: boolean;
    readonly askGood: boolean;
    readonly messageBoxCallCount: number;
    readonly dockProgressCalls: readonly (number | null)[];
  };

  expect(result.animationsDisabledCount).toBe(2);
  expect(result.lockedOpts.url).toBeNull();
  expect(result.lockedOpts.sandbox).toBe(true);
  expect(result.lockedOpts.allowedProtocols).toEqual({ views: false, appData: false });
  expect(result.lockedOpts.navigationRules).toBe(
    JSON.stringify(["^*", "http://localhost:4310", "http://localhost:4310/*"]),
  );
  expect(result.lockedOpts.titleBarStyle).toBe("hiddenInset");
  expect(result.lockedButtonPositions).toEqual([{ x: 14, y: 12 }]);

  expect(result.unlockedOpts.url).toBeNull();
  expect(result.unlockedOpts.sandbox).toBe(false);
  expect(result.unlockedOpts.allowedProtocols).toEqual({ views: true, appData: false });
  expect(result.unlockedOpts.navigationRules).toBe(JSON.stringify(["^*", "views://game/*"]));

  expect(result.dragMoveWithEventCalls).toEqual([{ ptr: 0x1234, ts: 1234.5, count: 1 }]);
  expect(result.dragMoveCalls).toEqual([0x1234, 0x1234, 0x1234, 0x1234, 0x1234]);
  expect(result.dragStopCalls).toBe(1);

  expect(result.directCommaThrew).toBe(true);
  expect(result.askBadFailed).toBe(true);
  expect(result.chooseBadFailed).toBe(true);
  expect(result.askGood).toBe(true);
  expect(result.messageBoxCallCount).toBe(1);
  expect(result.dockProgressCalls).toEqual([0, 0.42, 1, null]);
});
