# GPU: GpuWindow, WGPUView, `<electrobun-wgpu>`, Dawn

Paths are relative to the Electrobun repo at tag `v2.0.8`. In a project, the same files are in the devkit (see SKILL.md, "Which source wins").

## Enable Dawn

Set `bundleWGPU: true` on each of `build.mac`, `build.win` and `build.linux` that needs GPU (`docs/.../apis/webgpu.mdx`). Without it, `WGPU.native.available` is `false`. The loader checks `ELECTROBUN_WGPU_PATH` first, then looks next to the executable.

Dawn comes from `electrobun-dawn` 0.2.7 (`package/src/shared/build-dependencies.ts`). That tag pins the `google/dawn` submodule to `75beadd` (2026-02-26). Its macOS build targets macOS 14. The prebuilt `package/bin/libwebgpu_dawn.dylib` is about 9 MB (arm64). On Windows, `d3dcompiler_47.dll` ships next to it (`package/build.ts`).

**Linux needs a Vulkan driver, and its absence is silent (measured).** Without one (`mesa-vulkan-drivers` on Ubuntu, a `vulkan-*` driver package on Arch) `WGPU.native.available` is `true`, `requestAdapter` returns an adapter, frames "run" at hundreds per second, and the window is black. Only stderr says `Found no drivers!` or `Failed to detect any valid GPUs`. `adapter.info` is empty in the working case too. Draw a frame and read it back before you trust the GPU. With Mesa's software driver (`vulkan-swrast`, lavapipe) `GpuWindow` draws correctly in both VMs; a real Linux GPU was never run.

## Objects

| Object | Source | What it is |
| --- | --- | --- |
| `GpuWindow` | `package/src/sdks/main/core/GpuWindow.ts` | A native top-level window with no webview. It creates one full-window `WGPUView` with `autoResize: true` (`gpuWindow.wgpuViewId`, `gpuWindow.wgpuView`). Window controls are the same as `BrowserWindow`'s where they apply: `setFullScreen`, `setFrame`, `getSize`, `minimize`, `setAlwaysOnTop`, `on(name, fn)`. |
| `WGPUView` | `core/WGPUView.ts` | A native GPU surface inside a window. Methods: `setFrame`, `setTransparent` (hides the layer), `setAlphaBlending` (alpha-composites the layer), `setPassthrough`, `setHidden`, `on("frame-updated")`, `onBeforeRemove`, `remove()`. Static: `getById`, `adoptExisting`, `getAll`. |
| `<electrobun-wgpu>` | `package/src/browser/wgputag.ts`, `docs/.../apis/browser/electrobun-wgpu-tag.mdx` | A `WGPUView` that follows an element's bounds in a webview page. Electrobun's full preload registers it (`package/src/preload/index.ts`, `initWgpuTag()`). `electrobun/view` gives only its types, and a **sandboxed view does not have the tag** (`preload/index-sandboxed.ts`). |
| `webgpu` | `sdks/main/webgpuAdapter.ts` (about 3.6k lines) | A WebGPU-shaped JS API over Dawn through `bun:ffi`: `webgpu.createContext(view)`, `webgpu.navigator.requestAdapter`, `webgpu.install()` (sets `navigator.gpu` and the enum globals), `webgpu.utils.createCanvasShim(view)`, `decodePngRGBA`. |
| `WGPU` | `sdks/main/webGPU.ts` | Raw Dawn C symbols (`WGPU.native.symbols`, `WGPU.native.available`). Struct-by-value calls need a C shim, because Bun FFI cannot pass structs by value. |
| `WGPUBridge` | `sdks/main/proc/native.ts` (around line 2550) | Surface calls run on the native main thread: `createSurfaceForView(instance, viewPtr)`, `surfaceConfigure`, `surfaceGetCurrentTexture`, `surfacePresent`, `releaseSurfaceForView`. |

Imports: everything above comes from `electrobun/main`. Also from the subpaths `electrobun/main/gpu-window`, `electrobun/main/wgpu-view` and `electrobun/main/webgpu`.

## Minimal render setup

```ts
import { GpuWindow, webgpu } from "electrobun/main";

const win = new GpuWindow({ title: "GPU", frame: { width: 960, height: 540 } });
const { context } = webgpu.createContext(win); // also accepts a WGPUView
const adapter = await webgpu.navigator.requestAdapter({ compatibleSurface: context });
const device = await adapter.requestDevice();
context.configure({ device, format: webgpu.navigator.getPreferredCanvasFormat(), alphaMode: "premultiplied" });
// On scaled displays pass pixels yourself: configure({ …, size: { width: w * scaleFactor, height: h * scaleFactor } })
// Per frame: context.getCurrentTexture().createView() → render pass → device.queue.submit([...])
// submit() presents the surfaces its passes drew into; context.present() also exists.
```

Bun has no `requestAnimationFrame`. The templates drive frames with `setInterval(renderFrame, 16)` (`templates/wgpu/src/bun/index.ts:531`).

## Threading and frame pacing (read before writing a render loop)

- Bun runs app JS on a worker. The native event loop owns the process main thread (`docs/.../guides/architecture/overview.mdx`, "Main-thread model").
- `surfaceConfigure`, `surfaceGetCurrentTexture` and `surfacePresent` block until they have run on the main thread. On macOS that is `runOnMainThreadSync` (`package/src/native/macos/nativeWrapper.mm:4413-4437`). A slow acquire or present therefore also stalls menus, webview input and every window.
- The present mode is hard-coded to `Fifo` (`webgpuAdapter.ts:284`). No vsync or display-link callback is exposed, and `Display` has no refresh rate (`proc/native.ts:3171`). Pace frames yourself and measure; do not assume FIFO gives an even cadence. macOS layers also set `presentsWithTransaction = YES` (`nativeWrapper.mm:4041`).
- **Measured** (5000 instanced textured quads, 120 Hz display): `setInterval(16)` gave 17.0 ms frames (p99 17.3). A loop that renders again at once and lets FIFO block gave 8.3 ms frames (p95 9.0, p99 12.2, one at 78 ms), with acquire blocking 5.5 ms and submit + present 2.4 ms. `requestAnimationFrame` in a WKWebView on the same display ran at about 60 Hz, and Electrobun 2.0.8 has no option or code that raises it (source). We need the display's rate, so this is an open gap: plan check S6 compares a patched WKWebView with CEF.
- That blocking starves everything else in the worker. **Measured** while a 120 fps loop ran: a WebSocket server in the same worker answered in 5.2 ms on average (max 18), and one in a child process in 0.3 ms. Run servers, file work and builds in a child process: `Bun.spawn([process.execPath, script])` ran on the bundled Bun in our hand-assembled app; a Hutch build must keep the script as a plain file, which is not tested. Give it `stdin: "pipe"` and exit when that closes: the child was gone after the app was killed with SIGKILL.
- `onSubmittedWorkDone` and `mapAsync` are polled with `setTimeout(…, 5)` (`webgpuAdapter.ts`: `onSubmittedWorkDone` at 1184, its poll at 1232 with a 5 s limit; `mapAsync` at 1809, its poll at 1903 with a 2 s limit), so a readback costs at least about 5 ms.

## Adapter gaps in 2.0.8 (check the installed source before relying on any of these)

- `pushErrorScope` does nothing, and `popErrorScope` always resolves `null` (`webgpuAdapter.ts:1759-1764`). `addEventListener("uncapturederror", …)` stores the listener and never calls it. Invalid shaders and buffers do not throw. **Measured:** the only trace is native stderr, `WGPU uncaptured error type=2: …`, so tests must capture stderr and fail on that text.
- `requestDevice()` takes no descriptor (`:2496`), so no features or limits can be requested. There is no `device.lost`.
- Missing: `createRenderBundleEncoder`, `createQuerySet` (no timestamp queries), `createRenderPipelineAsync`, `copyExternalImageToTexture`, `importExternalTexture`, `GPUCommandEncoder.copyTextureToBuffer`, `copyTextureToTexture` and `clearBuffer`, and on render passes `drawIndirect`, `setBlendConstant`, `setStencilReference` and `executeBundles`. Grep the class bodies (`class GPUDevice`, `class GPUCommandEncoder`, `class GPURenderPassEncoder`) to confirm.
- `queue.writeTexture` guesses bytes per pixel and row width from the data length and repacks rows to 256 bytes (`webgpuAdapter.ts:1078-1180`). Pass exact `bytesPerRow`/`rowsPerImage` and data of exactly the right size.
- `getPreferredCanvasFormat()` returns `"bgra8unorm"`, but `createContext` picks the surface's sRGB format when it can (`webgpuAdapter.ts:2805`). Read `context.format` after `createContext` instead of assuming.
- `createContext` makes a new `WGPUInstance` for each view (`webgpuAdapter.ts:2770-2830`), and an adapter is tied to the surface it was requested for. A device from one view cannot draw into another view's surface, so GPU resources are not shared across views. To share one device, create one instance yourself and call `WGPUBridge.createSurfaceForView(instance, view.ptr)` for each view (raw path; verify with a spike).
- `createContext` sizes the surface in **points**, and for a `GpuWindow` from the outer window frame. **Measured:** a 960×540 content area reported 960×572, title bar included. Pass `size` in pixels to `context.configure` (`:2566-2611`), and again on every resize and display change.

The Three.js and Babylon templates (`templates/wgpu-threejs`, `templates/wgpu-babylon`) are pinned to their library versions, and Three.js uses raw-WGPU drawing code. Do not assume a browser WebGPU library runs unmodified on the adapter.

## The `<electrobun-wgpu>` tag

```html
<electrobun-wgpu id="viewport" passthrough masks=".popover, .menu" style="display:block;width:100%;height:100%"></electrobun-wgpu>
```

```ts
// The preload already registered the tag; this page must not be sandboxed.
const el = document.querySelector("electrobun-wgpu")!;
el.on("ready", (e) => rpc.request.viewportReady({ id: (e as CustomEvent<{ id: number }>).detail.id }));
```

Bun side: `WGPUView.getById(id) ?? WGPUView.adoptExisting(id, { windowId, autoResize: false, frame })`, then `webgpu.createContext(view)`.

- The surface is a native layer **above** the page. HTML cannot cover it with `z-index`. `masks` (or `addMaskSelector`) cuts rectangular holes so matching elements show and receive input. Rounded or rotated clips are not reproduced.
- `passthrough` sends pointer input to the page underneath, so DOM handlers see clicks over the surface. Toggle at runtime with `togglePassthrough`, `toggleTransparent`, `toggleHidden` and `syncDimensions(true)`.
- Removing the element destroys the native view. Re-inserting it gives a **new id**: tear down GPU resources in `onBeforeRemove` and initialise again on the next `ready`.
- Linux: no passthrough or masks inside a transparent `BrowserWindow` (upstream docs; this is about the GPU tag, WebKitGTK webviews have no masks anywhere). Linux GPU surfaces are X11 (XWayland under Wayland, **measured**).
- `runTest()` is a native diagnostic, not a render loop.
- **Measured** on macOS: the tag draws at full pixel resolution, a masked HTML popover shows above it, `onBeforeRemove` fires, and the view is gone after removal.

## Input on GPU surfaces

What 2.0.8 source shows (verify on each OS with a spike; this is not a runtime result):

- **Keys:** window events `keyDown`/`keyUp` with `{ id, keyCode, modifiers, isRepeat }` on all three OSes (`proc/native.ts:3008-3030`; Linux uses the X11/GTK hardware keycode). Key codes are platform codes, not DOM `code`.
- **Text:** `wgpu-key-<viewId>` with layout-produced `chars` (macOS, `enableWGPUKeyEvents`); `window-text-<windowId>` from `WM_CHAR` (Windows, `enableWindowTextEvents`). No text event on Linux.
- **Pointer:** `wgpu-pointer-<viewId>` (move, down, up, wheel, enter, exit) through `enableWGPUPointerEvents`, which looks up a Darwin native-wrapper symbol (`proc/native.ts:2987-3005`). These `enable*` functions live in `proc/native.ts` and are not exported from `electrobun/main`. Public and cross-platform: `Screen.getCursorScreenPoint()` and `Screen.getMouseButtons()` (bitmask) polling, which the `wgpu` template uses. Polling misses clicks shorter than a frame and has no wheel.
- **Gamepad, audio:** nothing in the SDK.
- Inside a webview page, a `passthrough` tag leaves pointer, wheel, keyboard, IME and the DOM Gamepad API to the page, which forwards them over RPC.

## Native UI engine (separate thing)

`electrobun/main/ui` is an experimental retained HTML/CSS engine that draws with Dawn into a `GpuWindow`, with its own native input and IME on all three OSes (`docs/.../apis/ui/overview.mdx`). It is unrelated to `webgpu` rendering and is marked experimental.
