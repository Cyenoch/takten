# Bind a 2D arm and rehearse an action

## Prepare the project

Register the animation authoring components and `animationKinds({ registry })`. Enable `animationPlugin()` with the project's animation files in both graphical and headless configurations. Export `const resolveAsset = (app: App) => app.get(Animations).resolveAsset` from the game entry so scene loading resolves `AnimationPart.id` as a part name. In a Pixi game, register `pixiSkinnedMeshes()` from `@takten/render-pixi` after installing the renderer and animation plugins. The editor displays the mesh on its own canvas. Play uses the game's renderer.

## Fit the mesh

1. Add a 240 × 96 arm image to the project's assets. Create **Arm skin**, open the `.skin.json`, choose the image under **Layer** and select **Bind**. Check the proposed mesh and **Apply**. **Show source** puts the original art behind the mesh.
2. In **Rest pose**, choose **Outline**. Click the corners in the order shown below, including the two vertices above and below the elbow. Choose **Hole** and click the four corners of a cutout inside the sleeve. Each ring closes automatically when you bind. Use **Bind** and review the triangular mesh. The hole should show the background with **Show source** off.

```text
  (0,0)         (120,0)          (240,0)
    ①──────────────②────────────────③
    │    ┌───┐     │                │
    │    │   │     │                │
    │    └───┘     │                │
    │  ●───────────●─────────────●  │  y = 48
    │  shoulder    elbow         tip│
    ⑥──────────────⑤────────────────④
  (0,96)        (120,96)         (240,96)

    Shoulder (20,48) → elbow (120,48) → tip (220,48)
    Cutout   (40,8) → (60,8) → (60,28) → (40,28)
```

3. Select a bone and drag from its joint to its tip with **Bone**. To add a child, select the parent first, enter a new **Part name** and draw the segment. Bind again to seed weights from the new segments. **Bind** resets painted weights. **Remap** keeps matching weights and proposes replacements for other vertices.
4. To compare another layer, choose its image, give it a unique part name and select **Add art layer**. Set its pixel offsets and draw order. Negative orders sit behind the mesh. The prefab exports these layers as rigid sprites. Use a separate skin for another deforming layer.

## Paint and verify

Select **elbow** and bend it about 60°. Choose **Paint**, set **Weight** to 0.65 and brush over the upper elbow vertex. Hover the vertex to read both influences. Release once, undo once and redo. Press Escape during a stroke to discard it.

```text
                    after painting       after locking shoulder
 shoulder           ███████       35%    ███████       35%
 elbow              █████████████ 65%    █████████████ 65%
```

Select **shoulder**, enable **Lock weight**, then smooth the elbow. **Smooth** averages the original neighboring weights and preserves locked contributions. A two-bone elbow with one locked value has only one possible remainder. Try painting the elbow to 1 with shoulder still locked at 0.35. The error identifies the vertex and the previous weights stay intact. Unlock the shoulder to redistribute both influences. Each vertex keeps at most four positive weights totaling one.

Save, close and reopen the skin. Check the cutout and the elbow weights again. Select **elbow**, choose **IK** and click a reachable target such as (160, 120). Toggle **Spring** and move **Step** to inspect the response. **Preview clip** reads local rotation tracks such as `elbow:Transform2D.rotation` at the project's fixed step rate. **Rest pose** clears these preview controls.

Choose the replacement under **Layer**. The canvas shows the new image at its original dimensions. Click around its silhouette to draw a new outline or leave it empty to scale the existing mesh. Select **Remap**. Inspect the affected vertices, missing parts and layers, and the bent preview before accepting. The review has its own pose controls. **Cancel** returns to the previous mesh and pose. **Apply** takes the edited mesh back to the working pose. **Undo** reverses an applied change. Restore a missing image or remove its layer before creating a prefab.

**Create rig prefab** writes a new `prefabs/<skin name>.prefab` with the displayed angles and separate rest transforms. The command is available when the destination is free. Later changes to the image, joints or layers update that prefab in the same undo step. Review the proposed rig before applying. Joint rotations retain their offsets from rest. If the destination belongs to another skin or its structure was edited by hand, the editor stops the write. Check the named prefab before continuing.

Place the prefab in a scene, choose a visible layer on its `SkinnedMesh2D`, save and check the elbow in Play. See [attachment frames](../../features/animation/README.md#attachment-frames) to put a held item on a sprite or bone.

## Rehearse a game action

Export `loadActionTrials` from the game entry module. The editor calls it once when opening the project. Keep fixture code out of the release bundle with a dynamic import inside the development branch.

```ts
import type { ActionTrial2D } from "@takten/animation";

export const loadActionTrials =
  process.env.NODE_ENV === "production"
    ? undefined
    : async (): Promise<readonly ActionTrial2D[]> => [
        (await import("./game/actionTrial")).bossTrial,
      ];
```

The Animation panel offers each fixture by title. Select the actor, target, scene and seed. Enter at most one named action per step, starting at 1. Ordinary pose scrubbing stays silent. Trials use isolated services. Compare and restore recordings inside the trial. A standalone `.takten-repro` has no fixture definition, so export is disabled during a trial.

| Phase          | Fixture responsibility                                                                                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch         | Return extra asset paths from `assets(subject)` so Play can load their subpackages. In `open(app, subject)`, create the encounter before the initial recording snapshot. Register releases with `app.onDispose`.      |
| Input          | Play records the action code. In `prepare(step, action)` during pre-update, apply the input and report collider circles, damage volumes and cancel eligibility before resolution.                                     |
| Committed step | Copy transient events through `app.onStepEvent`. In `observe(step, previous)`, report outcomes, contacts, motion, knockback, animation step, remaining hit stop and cue lists. Keep authoritative state in the World. |
| Display        | In `present(sample)`, draw the current pose, including a paused or sought sample. Deliver one-shot feedback through `app.onceEvent` during playback. Release voices on phase changes and disposal.                    |

Omit a track to mark it unavailable. Return an empty array for an observed interval with no occurrences. Give repeated contacts distinct occurrence IDs. The animation clock can hold across several simulation steps.

In Eggsplode, choose **Boss interrupt**, classic and mudskip with seed 1. Run through step 8 and pause. Inspect the hits at steps 3 and 5 on the Play ruler. The moving boss crosses its phase threshold on the interrupt at step 8. Hit stop holds the displayed animation step for three samples. Change only the interrupt to step 7 and branch. At the first difference the boss's damage cap prevents the phase change. Return to the original recording, seek across the sequence twice and resume. The original accepted interrupt and the three contact identities should remain available. Exit the trial to continue editing the pose.
