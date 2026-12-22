# Shared Pixi and Three device checks

Run the device group from the repository root. The pixel runner builds a minified browser bundle with production mode, the static Pixi plugin and split WebGPU imports when the group selector starts with `spatial`.

```fish
bun packages/backends/render-pixi/pixels/run.ts spatial-device
bun packages/backends/render-pixi/pixels/run.ts spatial-device --webgpu
bun packages/backends/render-pixi/pixels/run.ts spatial-device --chrome
```

## Host and results

On December 22, 2026, the host was an Apple M5 Pro (arm64) running macOS 27.2.1 (26B131), Bun 1.5.0 (9749a871a), Pixi 8.23.0 and Three r188 (0.188.0 with matching types). Bun WebView used system WebKit build 22625.2.8.11.9 or HeadlessChrome 159.0.0.0.

| Host and selected renderer | Isolated device checks |         Application recovery checks |
| -------------------------- | ---------------------: | ----------------------------------: |
| WebKit WebGL2              |              25 passed |                            5 passed |
| WebKit WebGPU              |              26 passed |                            5 passed |
| Chrome WebGL2              |              25 passed | Skipped, no hardware WebGPU adapter |

The recovery group requests WebGPU independently of the device selector. The two WebKit runs exercised the same five recovery cases. The runner counts the Chrome skip as one additional report entry.

The existing 2D `webgpu-refused` and `webgpu-lost` groups passed all eight and three checks respectively in WebKit. `work-steady --webgpu` passed three checks, including one queue submission and one buffer write for a frame with bloom, lights and shaders.

## What the groups exercise

[Device checks](pixels/spatialDeviceChecks.ts) open the backend directly and read back a 64 × 64 Pixi render texture at pixel ratio 1. The reference tolerance is two byte values per channel. The checks cover these cases.

- A nearer green plane occludes a later blue plane. A half-transparent red plane over blue gives RGB (188, 0, 188) after linear blending. A yellow Pixi overlay stays on top. Ten updates preserve the other view's picture.
- Two 128 × 64 environment inputs share one 4,194,288-byte filter source. Each retains a 65,536-byte conversion and a 4,193,280-byte filtered cube. Refreshing either input reuses its allocation. Destroying both returns the target budget to its initial value.
- With 2× exposure, sRGB gray 128 gives 176 with neutral output and 188 with ACES. A four-sample edge with half coverage gives 64 and 70 over black, respectively, and 191 and 197 over white. Low and high quality exercise clipping and retained highlights.
- Four different corner colors at 25%, 50%, 75% and 100% opacity survive a Pixi → Three → Pixi round trip over black and white. The same input updates in place until a resize. A gray atlas frame sampled as color and as numeric data gives 128 and 188 respectively. A straight-alpha image exercises numeric input separately.
- WebGL2 reuses the platform context after cancellation. Context loss during a texture upload invalidates both transfer directions. The test redraws with the same mesh after restoration and checks for GL errors through teardown.
- WebGPU cancels a late device and a pending Three initialization. Startup uses a detached canvas and checks the sampled mesh pixel and validation scope before acquiring the presentation context. Multiple views and an idle refresh advance Three once per engine frame. Pixi can still draw after awaiting Three disposal.

[Application checks](pixels/deviceChecks.ts) run through `makeApp` with a 400 × 300 scene and a green unlit plane. Refusing the offscreen canvas fails strict startup and preserves the reason and presentation canvas for explicit WebGL2 fallback. Restoring that context redraws the plane. Destroying a live WebGPU device once replaces both renderers on the original canvas. A second loss either draws through WebGL2 on a fresh canvas or reports the strict failure.
