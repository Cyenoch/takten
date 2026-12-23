# Authoring with an agent

This is the proposed v1 tool contract. JSON examples use MCP tool names and arguments. Revision and digest strings are illustrative. Numeric expectations for the painted head follow from its dimensions. The corresponding executable examples belong to the implementation tasks.

## Choose a tool

| Need                                                   | Entry point                                                                  | Stop when                                                                                                 |
| ------------------------------------------------------ | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Find available actions                                 | Existing `list` with `includeSources`, command catalog and project reference | The editable file, active source, version, scale, axes, supported actions and limits are known.           |
| Locate a feature or diagnose a shape                   | Proposed `voxel.inspect`                                                     | A stable part or operation ID, a region or a failed relation identifies the edit.                         |
| Try a change, measure an export or compare a reference | Proposed `voxel.preview`                                                     | The proposed source, edit differences, delivery differences and required views all refer to one revision. |
| Make a change                                          | Existing `edit` with the proposed `voxel.edit` command                       | The batch has one receipt with the intended files and new revision.                                       |
| Persist shared work                                    | Existing `list` and `save`                                                   | The reviewed files and contributors were saved together.                                                  |
| Produce a standalone model or picture                  | Proposed `voxel.export`                                                      | The artifact receipt names the accepted input, profile, verified counts, path and digest.                 |
| Check the actual game                                  | Existing `check`, `run_start`, `run_picture`, `audit_render` and `run_close` | The model appears at intended size and pose, and each requested runtime budget has evidence.              |

The proposed CLI commands `takten voxel inspect`, `takten voxel preview` and `takten voxel export` accept the same argument object as a JSON file or `-` for stdin. Support `--json` and the existing project and snapshot selection conventions. Use `takten apply` for edits. Generate help, schemas, example requests and project-specific actions from the same definitions. Keep the operation reference available by topic through `voxel.inspect` with `topic: "schema"` and an optional `action` filter. Surface unsupported registration states before an agent starts generating commands. [Existing CLI contract](../../../../packages/tools/cli/README.md) · [MCP task registration](../../../../packages/tools/cli/src/mcp/tools.ts)

## Start from intent

For a brief such as “a squat signal lantern with a hollow handle, brass rim and warm front panel, readable at 48 pixels, under 800 triangles,” turn subjective intent into a short checklist in the caller. Set scale and ground pivot first. Identify the primary viewing direction, major silhouettes, required openings, color roles, target display size and hard limits. Ambiguous aspects stay explicit assumptions. A palette, bounding boxes and contact pairs are enough to start.

1. Block out body, base, roof and handle as named solids. Snap bounds using anchors. Check the negative space and all load-bearing contacts before adding fine details.
2. Inspect front, side, top and oblique views at one framing. Add a back view for asymmetric models. If the outline is wrong, change the responsible part. If the outline is right and the mark is wrong, edit paint. Evaluate one change at a time or compare independent proposals on the same base.
3. Keep the handle opening as a clearance, protect the focal mark, paint the rim pattern, then compare exact and fitting profiles. Record the signed triangle and texture cost of a raised trim against painted trim. If the budget still fails, preview a fit limited to the base with `fitRegions`. Use the returned bounds and changes to decide whether to accept it.
4. Stop when all hard checks pass, the intended features read at target size and a game capture supports the result. If alternatives fail, preserve the best verified baseline and report which constraint needs a decision. Geometry tests alone cannot judge the style.

Reuse motifs with repeat, mirror and a copied, independently named part. For a family of assets, the existing trusted authoring-script route can generate the same typed batches with different explicit parameters. Ordinary modeling requests are data. They require neither project script execution nor a hosted model.

## Worked correction

### 1. Preview a new asset

Assume discovery returned an open session at `r0`. This request contains the entire model. Preview runs the same command preflight as `edit` and leaves the project at `r0`. The `create` variant requires the file to be absent.

```json
{
  "name": "voxel.preview",
  "arguments": {
    "source": "session",
    "expectedRevision": "r0",
    "command": {
      "name": "voxel.edit",
      "input": {
        "file": "assets/models/head.voxel",
        "create": {
          "version": 1,
          "size": [12, 10, 6],
          "cellSize": 0.05,
          "pivot": [6, 0, 3],
          "palette": { "shell": "#E0AE67", "ink": "#182234" },
          "order": ["head", "eye.left", "eye.right"],
          "parts": {
            "head": {
              "ops": [
                {
                  "id": "solid",
                  "action": "add",
                  "color": "shell",
                  "shape": { "kind": "box", "min": [0, 0, 0], "max": [12, 10, 6] }
                }
              ]
            },
            "eye.left": {
              "parent": "head",
              "offset": [8, 4, 5],
              "ops": [
                {
                  "id": "pupil",
                  "action": "paint",
                  "target": "head",
                  "color": "ink",
                  "shape": { "kind": "box", "min": [0, 0, 0], "max": [2, 2, 1] }
                }
              ]
            },
            "eye.right": {
              "parent": "head",
              "offset": [2, 5, 5],
              "ops": [
                {
                  "id": "pupil",
                  "action": "paint",
                  "target": "head",
                  "color": "ink",
                  "shape": { "kind": "box", "min": [0, 0, 0], "max": [2, 2, 1] }
                }
              ]
            }
          },
          "delivery": { "mode": "exact", "maxTriangles": 800 }
        }
      }
    },
    "views": ["front", "side", "top", "iso"],
    "images": "sheet"
  }
}
```

Expect 720 cells, one connected solid, 504 exposed unit faces and 12 triangles. A 0.6 m wide face has the lower eye on the character's own left, visible on the viewer's right. To keep the blockout, send the unchanged `command` as the sole entry of `edit.commands` at `r0` with a fresh idempotency key. Use the resulting revision, illustrated as `r1`, for the correction. A caller can also revise the prospective creation before the first write.

### 2. Locate the mismatch

```json
{
  "name": "voxel.inspect",
  "arguments": {
    "source": "session",
    "expectedRevision": "r1",
    "file": "assets/models/head.voxel",
    "topic": "parts",
    "ids": ["eye.left", "eye.right"],
    "fields": ["bounds", "paintedCells", "target"]
  }
}
```

Selected response fields follow. Bounds include affected cells for paint-only parts.

```json
{
  "source": "session",
  "revision": "r1",
  "complete": true,
  "items": [
    {
      "id": "eye.left",
      "bounds": { "min": [8, 4, 5], "max": [10, 6, 6] },
      "paintedCells": 4,
      "target": "head"
    },
    {
      "id": "eye.right",
      "bounds": { "min": [2, 5, 5], "max": [4, 7, 6] },
      "paintedCells": 4,
      "target": "head"
    }
  ]
}
```

For a visual selection, request a pick by returning the exact frame descriptor, stage and integer pixel. Pixel origin is top left. A front frame fitting the full 12 × 10 grid at 120 × 100 pixels with zero padding maps pixel `[85,55]` to cell `[8,4,5]`. The outward normal is `[0,0,1]`. The solid comes from `head/solid` and the ink comes from `eye.left/pupil`. Use the color writer to move the detail. At a reconstructed surface report the inferred sample and its source, with an explicit approximation flag.

### 3. Preview a small guarded edit

```json
{
  "name": "voxel.preview",
  "arguments": {
    "source": "session",
    "expectedRevision": "r1",
    "command": {
      "name": "voxel.edit",
      "input": {
        "file": "assets/models/head.voxel",
        "changes": [{ "kind": "move", "part": "eye.left", "by": [0, 1, 0] }],
        "guards": {
          "within": { "min": [8, 4, 5], "max": [10, 7, 6] },
          "protectParts": ["eye.right"],
          "preserveSilhouette": ["front", "side", "top"]
        }
      }
    },
    "views": ["front", "iso"],
    "images": "diff"
  }
}
```

The response should include the following evidence. The edit moves four paint samples. Two cells stay inked, two recover shell and two newly receive ink. This distinction lets the agent detect a duplicated eye.

```json
{
  "source": "session",
  "revision": "r1",
  "status": "ready",
  "editDiff": {
    "parts": ["eye.left"],
    "added": 0,
    "removed": 0,
    "recolored": 4,
    "changedBounds": { "min": [8, 4, 5], "max": [10, 7, 6] },
    "outsideAllowed": 0,
    "protectedChanges": 0,
    "silhouetteChangedPixels": { "front": 0, "side": 0, "top": 0 }
  },
  "deliveryDiff": { "changedOccupancy": 0, "changedSurfaceColors": 0 },
  "cost": { "exactTriangles": 12, "triangles": 12, "maxTriangles": 800, "primitives": 1 },
  "candidateHash": "model-b"
}
```

### 4. Apply, save and export

Send the identical command against the preview's **base** revision. A retry after a lost response reuses the entire request, including its key. Any changed command gets a new key and a fresh preview.

```json
{
  "name": "edit",
  "arguments": {
    "source": "session",
    "expectedRevision": "r1",
    "idempotencyKey": "head-left-eye-r1-up",
    "label": "Align the left eye",
    "commands": [
      {
        "name": "voxel.edit",
        "input": {
          "file": "assets/models/head.voxel",
          "changes": [{ "kind": "move", "part": "eye.left", "by": [0, 1, 0] }],
          "guards": {
            "within": { "min": [8, 4, 5], "max": [10, 7, 6] },
            "protectParts": ["eye.right"],
            "preserveSilhouette": ["front", "side", "top"]
          }
        }
      }
    ]
  }
}
```

Check the existing receipt's `baseRevision`, `revision`, `changed` and `unsaved`. A session edit stays pending. Call `list` and pass the reviewed revision, affected files and complete contributors of shared files to `save`. Offline edits use the disk authority. Read the new disk revision after saving, illustrated as `d2`. Recompute the candidate hash from the canonical document, resolved model dependencies including motion, effective profile and compiler identity, independent of revision and output destination.

```json
{
  "name": "voxel.export",
  "arguments": {
    "file": "assets/models/head.voxel",
    "source": "disk",
    "expectedRevision": "d2",
    "expectedCandidateHash": "model-b",
    "format": "glb",
    "name": "head"
  }
}
```

Verify the output digest, triangle count and resource sizes from the receipt. For direct placement use `models/head.voxel` as `Model3D.source`. A separately exported GLB is a portable derivative. The project can build directly from the source.

## Operation reference

- **Inspect.** Choose `schema`, `summary`, `parts`, `operations`, `palette`, `cell`, `slice`, `contacts`, `components` or `cost`. Filter by IDs, bounds and fields. Include stable identifiers in every row. Report recipe extent, evaluated ownership and visible paint independently. For a slice return axis, coordinate, row basis, legend and sorted runs. Report the first few failed locations and total coverage. List part anchor coordinates, contact counts, nearby gaps, symmetry mismatches, empty masks and paint hidden by later edits.
- **Edit.** Use exactly one of `create` or a nonempty `changes` array. Changes address part IDs or pairs of part and operation IDs. Support insert before an ID, replace, remove, reorder, rename label, reparent, duplicate, detach repeat, move, quarter turn, reflect, align, set lock, change palette, grid, pivot, scale and delivery profile. A command changing grid extent must contain all required repositioning. The catalog supplies payload shapes for individual actions. IDs are stable across label edits. Invalid references return the target and nearby valid choices.
- **Guard.** Evaluate `within` against every changed cell including removals, final color and ownership changes. A spatially restricted command rejects global scale, grid or pivot changes. `protectParts` checks source operations, resolved transforms, final owned or painted cells, their colors and exposed faces. `preserveSilhouette` compares exact orthographic masks at cell resolution. `contacts` requires minimum face counts between given owner pairs. `clearances` names boxes that must remain empty. A guarded commit rechecks the complete result after all changes. Export budgets are checked on the compiled product. An over-budget draft can still be repaired.
- **Preview.** Choose exactly one of `file`, inline `document` or `command`. Project inputs bind to one snapshot. Inline inputs carry a content digest. A proposed command uses the session's dry-run operations applied to a read at the same revision, with no emitted edit. A stale pair fails. A `profile` override is explicitly labeled as a variant. A second preview with the same base and cameras evaluates an alternative. `images` selects `none`, `sheet` or `diff`. Request a single full-size pass for detailed inspection. Replay the same input with a `pick` containing the returned frame descriptor, stage and pixel for stateless pixel lookup. [Dry-run operations](../../../../packages/commands/src/session.ts) · [Apply data operations](../../../../packages/commands/src/data.ts)
- **Export.** Require a project file and expected revision. An optional expected candidate hash binds the exact preview. Allow an explicit profile override for a named derivative. Support GLB, a selected PNG view and the two palette formats. Resolve a safe basename in the [host-owned export directory](design.md#artifact-publication). Use content-addressed filenames, validate before atomic publication and return path, digest, input identity, profile and measurements. Never accept an output path that escapes the directory or follows a symlink into source. An identical retry returns the same artifact.

## Images, reference matching and context limits

Return deterministic, unlit albedo and optionally a neutral shaded inspection view, silhouette, first-hit depth, part ID with legend or signed difference. Use orthographic views from +Z, +X, +Y, −Z, −X, −Y and an oblique view from (1,1,1). `side` means +X. Use +Y as up except top (−Z) and bottom (+Z). Center the declared grid, fit its projected corners with 5% margin and return the complete basis, scale, pixel extent and crop. Hold the same framing for the base, authored candidate and delivered candidate. For grid changes use the union in pivot-relative meters and return the framing for reuse. A depth pass records its units, range and miss value. Return actual scene captures separately.

An optional reference pairs a project-relative PNG mask with a named orthographic camera and an explicit pixel scale and offset. Use alpha at least 128 as foreground. Restrict reads to the selected project, check encoded bytes and decoded bounds before allocating, reject empty masks and report clipped pixels. Resample the mask with nearest filtering into the locked frame. Return per-view IoU, missing and excess pixel counts, their boxes and a difference overlay. Report unobserved directions. A front mask alone leaves the back, thickness and internal cavities undetermined.

Proposed defaults are a text summary of at most 4 KiB and 16 rows, with images on demand. Allow up to 100 rows and 64 KiB of structured results per page. Include `complete`, coverage and `nextCursor` bound to the input, stage, filter and revision. Return an actionable narrower query when a single row exceeds the limit. A sheet defaults to four 192-pixel tiles. Limit output to four views, 1,024 pixels per side per view, 1,048,576 total pixels and 4 MiB of encoded PNG data per request. Reference input accepts up to 4 MiB encoded and 4,194,304 decoded pixels. Place images in MCP image blocks or CLI artifact output requested by the caller. Keep base64 out of summary fields.

## Failures and recovery

Follow the negotiated MCP version and the current transport. Emit concise successful text and structured results, plus requested images. Tool execution failures use `isError` with a parseable diagnostic in text and existing session metadata where applicable. CLI JSON failures carry the same diagnostic and exit unsuccessfully. Keep protocol errors for malformed protocol requests. [Transport](../../../../packages/tools/cli/src/mcp/server.ts) · [Tool specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

| Condition                      | Evidence and recovery                                                                                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unknown ID or illegal extent   | Return the operation, JSON pointer, actual value, valid extent and relevant IDs. Correct the affected operation.                                                             |
| Guard failure                  | Show the first offending cell or contact, expected and observed values and total violations. Narrow the edit or address its cause.                                           |
| Stale revision or cursor       | Return the current revision where available. Read the affected feature again, rebase the intent and preview. Preserve the original key only for an identical retry.          |
| Budget failure                 | Report baseline and evaluated costs, rejected features, quality thresholds and incomplete attempts. Compare a specific alternative on the full model before quoting savings. |
| Cancellation or lost authority | Discard pending work, release the snapshot and return the affected source and stage. Reacquire the requested authority before continuing.                                    |

## Compact requests for routine work

The same `changes` list accepts named artist operations. For example, the following proposed edit leaves one layer on the selected body. The clearance protects the lamp handle. Inspect the proposed cavity count and triangle delta before accepting. Agent-facing selectors use IDs and regions. They resolve without an Editor selection or camera.

```json
{
  "name": "voxel.edit",
  "input": {
    "file": "assets/models/lamp.voxel",
    "changes": [
      { "kind": "shell", "select": { "owners": ["body"] }, "thickness": 1 },
      {
        "kind": "ramp",
        "group": "brass",
        "from": "#56351C",
        "to": "#FFD97D",
        "ids": ["shade", "brassMid", "shine"]
      },
      { "kind": "remap", "select": { "owners": ["rim"] }, "mapping": { "trim": "brassMid" } }
    ],
    "guards": { "clearances": [{ "min": [13, 24, 15], "max": [19, 28, 17] }] }
  }
}
```

The [artist operations](modeling.md) specify the corresponding interactions. Resolve a motif or image to concrete inputs on the host, return its digest, include the reviewed dependency digests in the conditional request and check them at the same authority before applying. Include every selected dependency in preview identity. Never revive a stale selection by proximity. With an associated motion document, include its revision and actual animated cost in model delivery. Use [motion inspection](../2026-12-23-add-model-animation-authoring/verification.md) for joint targets and pose evidence.
