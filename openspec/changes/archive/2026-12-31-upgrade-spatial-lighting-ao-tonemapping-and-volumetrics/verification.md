# Spatial lighting verification

The measurements below used macOS on an Apple M5 Pro, Bun 1.5.0, Three 0.188.0 and PixiJS 8.23.0. The spatial fixture runner builds a minified production bundle. Both comparison fixtures check the requested backend. Browser RGB triplets are 8-bit display values averaged over 3 × 3 pixels. Native RGB triplets sample the centre pixel.

## Reproduction

Run from the repository root. Append `--out <directory>` to retain the fixture images.

```sh
bun packages/backends/render-pixi/pixels/run.ts spatial-radiance --compare
bun packages/backends/render-pixi/pixels/run.ts spatial-volume-texture --compare
bun packages/backends/render-pixi/pixels/run.ts spatial-radiance --chrome
bun packages/backends/render-pixi/pixels/run.ts spatial-volume-texture --chrome
bun packages/backends/render-pixi/pixels/run.ts volumes
bun packages/backends/render-pixi/pixels/run.ts volumes --webgpu
```

WebKit passed 48 radiance checks and 64 supplied-volume checks. Across 20 radiance frames and 24 volume frames, the largest absolute WebGL2/WebGPU difference in any RGBA channel was 0, with a limit of 2/255. The headless Chrome WebGL2 profile passed 14 and 20 checks respectively. The comparison covers the full buffers, including all nine positions of the moving reflector.

## Transfer and highlights

- At −1 EV the sRGB ramp `[0, 5, 10, 11, 32, 64, 128, 255]` produced `[0, 2, 5, 6, 20, 44, 92, 188]` in WebKit. The piecewise IEC reference gives 3 for the second sample. The maximum error was one code value, the fixture limit.
- The sunlit 12× emissive sphere read (254, 209, 206) with Neutral, (255, 218, 196) with AgX, (255, 233, 182) with ACES and (255, 185, 27) with linear output. Neutral preserved the primary swatches at 176 with 3 in the other channels. At 32×, Neutral and AgX read (255, 235, 234) and (255, 240, 228). Both retained the warm channel order.
- A white metal reflector at roughness 0.5 moved in half-pixel increments under 4× MSAA. Three's r188 DFG table gives single-scatter energy 0.91169977 at normal incidence. With sun intensity `40 × 4π × 0.5⁴ × 0.91169977`, linear readback was 40 at full coverage and 20 at half coverage. Maximum error was 0 against a limit of 0.1.
- The halo measurement excludes the reflector's entire row and sums decoded linear light. Peak values spanned 88–92, within the four-code limit. Energy variation `max / min − 1` was 5.96% on both WebKit backends and 6.09% on Chrome WebGL2 against an 8% limit.

## Volume transport and lifetime

- A two-metre slab at unit extinction gives transmission `T = exp(−2)`. The linear channels isolate emission `0.2 × (1 − T)`, scattering `(1 − T) / (4π)` and transmission `T`. One, 16 and 128 steps all produced (115, 74, 103). At negligible or zero extinction the heated grid produced (170, 0, 255).
- With `g = 0.6`, backlighting and front lighting gave green values 216 and 27. Swapping the primary light with ambient and directional fill changed green from 187 to 102. Both clamped phase peaks at `|g| = 0.95` gave 194 at light intensity 0.01. Low-tier RGBA8 backlighting read (115, 216, 104).
- A halfway wall produced (100, 188, 163), full occlusion (0, 0, 255), and an oblique perspective ray from inside the slab (102, 109, 157). A 48³ plume and a 12× emitter shared the same frame. The blue haze read (65, 118, 167) and the hot base (252, 160, 158). Bloom changed the adjacent halo from (0, 13, 35) to (172, 125, 67).
- For the 16-step wedge, average 64 rows in linear light per column, then take the mean absolute transmission error over 128 columns. WebKit measured 0.001012 and Chrome 0.001010. The analytical trilinear midpoint estimate was 0.010137. The limit is 20% of that calculated estimate. Repeated stationary frames matched byte for byte.
- Translating the camera, wedge and wall by 524,288 metres exposed a maximum 14-code error when accumulating world-space samples. Composing the local transform before upload reduced the maximum to 0 on both WebKit backends and Chrome WebGL2 against a one-code limit.
- An offscreen grid allocated zero resident texture bytes before first draw. The 2³ grid used 32 device bytes and retained its allocation ID through light changes and voxel edits. A rejected edit preserved the committed grid. WebGL context loss and WebGPU device replacement each restored the frame and simulation hash. Release returned texture and target counts to baseline.
- The `volumes` fixture passed 24 WebGPU checks and one WebGL2 capability check. It exercises two cameras, solver replay, mixed budgets, retirement of computed grids on a WebGPU-to-WebGL2 switch and release of supplied voxels through the original handle.

## Ambient visibility and adjacent paths

Run the same pixel runner with `spatial-shading`, `spatial-contact`, `spatial-pbr`, `spatial-optics`, `spatial-device`, `spatial-scene-hdr`, `spatial-scene-materials`, `tonemap` and `post`, once with the default WebGL2 backend and once with `--webgpu`.

- Built-in and managed PBR metals combine material visibility with medium and high GTAO. For roughness 0.08 and 0.5 at view cosines 1 and 0.25, the r188 specular occlusion and multi-bounce reference ratios are `[0.6814, 0.6048, 0.5503, 0.6035]`. Maximum linear ratio error was 0.0067 against a limit of 0.02.
- At 257 × 193 the metallic crease dropped from 190 to 177 while the open plane stayed at 190. Direct samples held at 122 and 121. With bent normals, the two 129 × 97 RGBA8 targets store eight-bit visibility in alpha. Including the two added bytes per full-resolution mask pixel, the increase over contact shadows was `2 × 129 × 97 × 4 + 257 × 193 × 2 = 199306` bytes. Low quality disabled GTAO. The contact suite passed 21 WebGL2 and 23 WebGPU checks.
- The optics fixture passed 45 checks per backend and the device fixture passed 119 WebGL2 and 118 WebGPU checks. Coverage includes manual and metered exposure, 16³ and 32³ LUTs, display effects, HDR and LDR, MSAA, 600 warm frames and 50 resize and recovery cycles.
- Four Afterglow flight and replay tests, four package-selection tests and two simulated mini-game startup tests passed. The CLI lighting overlay subprocess exited with code 1 once. An isolated run and the full three-test `rendered lighting` group passed after adding failure output to the assertion. The first exit's cause is unconfirmed.

## Native camera

```sh
cargo test --locked --manifest-path packages/native-host/Cargo.toml --target-dir .scratch/lighting-ao-tone/native -j 3 --test spatial_shaders
env TAKTEN_NATIVE_LIB="$PWD/.scratch/lighting-ao-tone/native/debug/deps/libtakten_native.dylib" bun packages/backends/render-native/src/testing/spatialCamera.bench.ts .scratch/lighting-ao-tone/native-camera
```

Naga validated the spatial and camera shaders. The macOS camera benchmark (debug wgpu ABI 9, 800 × 480) used a pure 12× emissive panel. Its Neutral, AgX, ACES and linear results matched the panel references (254, 209, 206), (255, 218, 196), (255, 233, 180) and (255, 183, 0). The browser sphere also receives direct specular light.

Native coverage here is limited to the camera and post chain. Chrome WebGPU, physical mobile devices and live mini-game hosts remain unmeasured. Repository-wide qualification belongs to task 4.1.

## Reference contracts

Three r188 supplies the tone operators, DFG data, specular visibility and upload notifications. The checks use the installed sources under `three/src`, including `renderers/shaders/DFGLUTData.js`, `renderers/shaders/ShaderChunk/tonemapping_pars_fragment.glsl.js`, `nodes/display/ToneMappingFunctions.js`, `renderers/webgl/WebGLTextures.js` and `renderers/common/Textures.js`. The portable dimension bound follows the OpenGL ES 3.0 minimum. The colour ramp uses the piecewise sRGB conversion functions. [WebGL 2.0](https://registry.khronos.org/webgl/specs/latest/2.0/) · [OpenGL ES 3.0.6](https://registry.khronos.org/OpenGL/specs/es/3.0/es_spec_3.0.pdf) · [WebGPU limits](https://www.w3.org/TR/webgpu/#limits) · [W3C colour conversions](https://www.w3.org/TR/css-color-4/conversions.js)
