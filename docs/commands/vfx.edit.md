# vfx.edit

Edits one composition or library atomically. Use stable IDs. Libraries own shared definitions and overrides belong to each use. Motion runs in update, material graphs in render. Velocity is m/s, position m, times s and angles rad. CPU passes cost iterations × cells or particle capacity, up to 4194304 visits per tick. Program output draws a planar quad (game units) or spatial billboard (m) with size, RGB (0–16777215) and opacity. A CPU layer material multiplies opacity by its scalar result clamped to [0, 1]. Omit output and material to simulate only. Compute requires spatial WebGPU with particleCompute. Supply a fallback program for other targets.

## Input

- `file`: string.
- `create` (optional): one of `"planar"`, `"spatial"`, `"library"`.
- `changes`: list of operations, at least 1, at most 512. Apply in order. A stack replaces one stage. Omit the input ID to expose a composition parameter. Set shader on a material graph to export its vec4 output under the definition ID. Use connect to replace a named input with a node's value port. Set a graph node to null to remove it. Profiles scale birth rate by quality.
  - { kind: `"emitter"`, id: string, settings: { capacity?: integer from 1 to 65536, lifetime?: number, space?: one of `"local"`, `"world"`, priority?: one of `"impact"`, `"ambient"`, `"secondary"`, bursts?: list of { at: number of at least 0, count: integer from 1 to 65536 }, rate?: number of at least 0, speed?: number of at least 0, distance?: number of at least 0, shape?: { kind: `"point"` } or { kind: `"sphere"`, radius: number of at least 0 } or { kind: `"box"`, halfSize: { x: number, y: number, z: number } } or { kind: `"cone"`, halfAngle: number from 0 to 3.141592653589793 } or { kind: one of `"spline"`, `"model"`, source: string }, transform?: string or null, mask?: string, inheritVelocity?: number, collision?: { source: string, bounce: number from 0 to 1 } } }
  - { kind: `"profile"`, id: string, quality: one of `"low"`, `"medium"`, `"high"`, rateScale: number from 0 to 1 }
  - { kind: `"graph"`, id: string, graph: one of `"behavior"`, `"material"`, shader?: one of `"planar"`, `"spatial"`, `"shared"`, space?: one of `"local"`, `"world"`, nodes: object of { op: `"constant"`, value: number or list of number, layout?: { x: number, y: number } } or { op: `"input"`, input: string, layout?: { x: number, y: number } } or { op: `"attribute"`, attribute: string, layout?: { x: number, y: number } } or { op: `"curve"`, curve: string, at: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"call"`, graph: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } }, layout?: { x: number, y: number } } or { op: `"normalize"`, vector: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"parameter"`, name: string, layout?: { x: number, y: number } } or { op: `"event"`, event: string, slot: integer, field: string, layout?: { x: number, y: number } } or { op: `"swizzle"`, vector: { node: string, port: `"value"` }, channels: string, layout?: { x: number, y: number } } or { op: `"wave"`, direction: { node: string, port: `"value"` }, contact: { node: string, port: `"value"` }, age: { node: string, port: `"value"` }, strength: { node: string, port: `"value"` }, speed: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"noise"`, position: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"viewAngle"`, normal: { node: string, port: `"value"` }, direction: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"texture"`, uv: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"source"`, uv: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"outline"`, uv: { node: string, port: `"value"` }, color: { node: string, port: `"value"` }, pixels: { node: string, port: `"value"` }, ink: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"refraction"`, uv: { node: string, port: `"value"` }, offset: { node: string, port: `"value"` }, mask: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"depthFade"`, distance: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"uvFlow"`, uv: { node: string, port: `"value"` }, velocity: { node: string, port: `"value"` }, time: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"polar"`, uv: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"mask"`, value: { node: string, port: `"value"` }, low: { node: string, port: `"value"` }, high: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"dissolve"`, value: { node: string, port: `"value"` }, threshold: { node: string, port: `"value"` }, width: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"gradient"`, start: { node: string, port: `"value"` }, end: { node: string, port: `"value"` }, factor: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"emissive"`, color: { node: string, port: `"value"` }, alpha: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"alpha"`, color: { node: string, port: `"value"` }, alpha: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"sin"`, value: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"abs"`, value: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"saturate"`, value: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: one of `"add"`, `"subtract"`, `"multiply"`, `"cross"`, `"dot"`, left: { node: string, port: `"value"` }, right: { node: string, port: `"value"` }, layout?: { x: number, y: number } }, output: { node: string, port: `"value"` }, inputs?: object of { type: one of `"number"`, `"boolean"`, `"color"`, `"vec2"`, `"vec3"`, `"vec4"`, default: number or boolean or string or list of number, min?: number, max?: number } }
  - { kind: `"node"`, id: string, node: string, value: { op: `"constant"`, value: number or list of number, layout?: { x: number, y: number } } or { op: `"input"`, input: string, layout?: { x: number, y: number } } or { op: `"attribute"`, attribute: string, layout?: { x: number, y: number } } or { op: `"curve"`, curve: string, at: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"call"`, graph: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } }, layout?: { x: number, y: number } } or { op: `"normalize"`, vector: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"parameter"`, name: string, layout?: { x: number, y: number } } or { op: `"event"`, event: string, slot: integer, field: string, layout?: { x: number, y: number } } or { op: `"swizzle"`, vector: { node: string, port: `"value"` }, channels: string, layout?: { x: number, y: number } } or { op: `"wave"`, direction: { node: string, port: `"value"` }, contact: { node: string, port: `"value"` }, age: { node: string, port: `"value"` }, strength: { node: string, port: `"value"` }, speed: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"noise"`, position: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"viewAngle"`, normal: { node: string, port: `"value"` }, direction: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"texture"`, uv: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"source"`, uv: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"outline"`, uv: { node: string, port: `"value"` }, color: { node: string, port: `"value"` }, pixels: { node: string, port: `"value"` }, ink: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"refraction"`, uv: { node: string, port: `"value"` }, offset: { node: string, port: `"value"` }, mask: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"depthFade"`, distance: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"uvFlow"`, uv: { node: string, port: `"value"` }, velocity: { node: string, port: `"value"` }, time: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"polar"`, uv: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"mask"`, value: { node: string, port: `"value"` }, low: { node: string, port: `"value"` }, high: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"dissolve"`, value: { node: string, port: `"value"` }, threshold: { node: string, port: `"value"` }, width: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"gradient"`, start: { node: string, port: `"value"` }, end: { node: string, port: `"value"` }, factor: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"emissive"`, color: { node: string, port: `"value"` }, alpha: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"alpha"`, color: { node: string, port: `"value"` }, alpha: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"sin"`, value: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"abs"`, value: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: `"saturate"`, value: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or { op: one of `"add"`, `"subtract"`, `"multiply"`, `"cross"`, `"dot"`, left: { node: string, port: `"value"` }, right: { node: string, port: `"value"` }, layout?: { x: number, y: number } } or null }
  - { kind: `"connect"`, id: string, node: string, input: string, source: { node: string, port: `"value"` } }
  - { kind: `"output"`, id: string, output: { node: string, port: `"value"` } }
  - { kind: `"input"`, id?: string, name: string, field: { type: one of `"number"`, `"boolean"`, `"color"`, `"vec2"`, `"vec3"`, `"vec4"`, default: number or boolean or string or list of number, min?: number, max?: number } or null }
  - { kind: `"stack"`, id: string, stage: one of `"emitterInit"`, `"emitterUpdate"`, `"spawn"`, `"update"`, `"event"`, `"render"`, modules: list of { id: string, enabled?: boolean, write: string, unit?: string, graph: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } } } or { id: string, enabled?: boolean, include: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } } } or { id: string, enabled?: boolean, op: one of `"drag"`, `"orbit"`, rate: number } or { id: string, enabled?: boolean, op: one of `"curl"`, `"attract"`, strength: number } or { id: string, enabled?: boolean, op: `"gravity"`, acceleration: { x: number, y: number, z: number } } or { id: string, enabled?: boolean, op: `"integrate"` } or { id: string, enabled?: boolean, op: `"radius"`, radius: number of at least 0 } or { id: string, enabled?: boolean, op: `"field"`, source: string }, at most 128 }
  - { kind: `"extract"`, id: string, stage: one of `"emitterInit"`, `"emitterUpdate"`, `"spawn"`, `"update"`, `"event"`, `"render"`, from: string, through: string, as: string }
  - { kind: `"simulation"`, id: string, grids: list of { id: string, width: integer from 1 to 1024, height: integer from 1 to 1024 }, passes: list of { id: string, input: string, iterations?: integer from 1 to 128, op: `"inject"`, output: string, x: integer, y: integer, value: number } or { id: string, input: string, iterations?: integer from 1 to 128, op: `"blur"`, output: string } or { id: string, input: string, iterations?: integer from 1 to 128, op: `"sample"`, emitter: string, write: string } or { id: string, input: string, iterations?: integer from 1 to 128, op: `"particles"`, output: string, modules: list of { id: string, enabled?: boolean, write: string, unit?: string, graph: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } } } } }
  - { kind: `"route"`, id: string, channels: object of integer from 1 to 65536, listen: list of string, publish: { birth?: string, death?: string, contact?: string, external?: string } }
  - { kind: `"uniform"`, name: string, graph: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } } or null }
  - { kind: `"renderer"`, id: string, output: { size: number, color: integer from 0 to 16777215, opacity?: number from 0 to 1 } or null }
  - { kind: `"execution"`, id: string, execution: one of `"cpu"`, `"compute"`, fallback?: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } }, computeTiers?: list of one of `"low"`, `"medium"`, `"high"` }
  - { kind: `"layer"`, id: string, program?: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } }, material?: { id: string, library?: string, overrides?: object of number or boolean or string or list of number or { input: string } } or null, start?: number of at least 0, duration?: number }

## Example

```json
{
  "name": "vfx.edit",
  "input": {
    "file": "assets/glass.vfx.json",
    "create": "spatial",
    "changes": [
      {
        "kind": "graph",
        "id": "glass",
        "graph": "material",
        "shader": "spatial",
        "nodes": {
          "uv": {
            "op": "attribute",
            "attribute": "screenUv"
          },
          "offset": {
            "op": "constant",
            "value": [0.02, 0]
          },
          "mask": {
            "op": "constant",
            "value": 1
          },
          "fade": {
            "op": "depthFade",
            "distance": {
              "node": "mask",
              "port": "value"
            }
          },
          "lens": {
            "op": "refraction",
            "uv": {
              "node": "uv",
              "port": "value"
            },
            "offset": {
              "node": "offset",
              "port": "value"
            },
            "mask": {
              "node": "mask",
              "port": "value"
            }
          }
        },
        "output": {
          "node": "lens",
          "port": "value"
        }
      },
      {
        "kind": "connect",
        "id": "glass",
        "node": "lens",
        "input": "mask",
        "source": {
          "node": "fade",
          "port": "value"
        }
      }
    ]
  }
}
```
