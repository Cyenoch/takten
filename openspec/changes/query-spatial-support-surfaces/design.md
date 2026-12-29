# Design

## Context

The terrain authoring change supplies immutable named heightfields, an exact 01–10 triangle traversal, committed simulation inputs and borrowed world translations in the editor. A terrain may share an affine ancestor with its attached props. An actor can occupy a different floor at the same X and Z after a step or a restore.

## Goals / Non-Goals

The API serves fixed steps, presentation, the merged editor preview and headless tools. It consumes ordinary numeric data and authored membership tests on every runtime target. Building topology, access, camera visibility, weather, construction rules, locomotion state and choice of authored contact points stay with their owners. Visible pixel selection and physics collision queries retain their own contracts.

## Decisions

- Use the scalar heightfield traversal in `@takten/math` for bounded vertical and oblique queries. Obtain the geometric normal from the actual incident triangle and transform it with the inverse transpose. Derive the rectangular maximum by clipping triangle edges and checking base corners. A render mesh can be absent or simplified. A collider index would also require committing editor drafts to a physics world.
- Put ordered plane and terrain queries in `@takten/graphics3d`. Finite planes carry a world-to-local basis, local height and a world-XZ membership test that can exclude openings. An exact tie belongs to the first eligible input. Games declare masking, level membership and barrier policy. Reuse building data as structural plane inputs to avoid a second floor map. Keep point and ray queries independent of camera output and renderer details.
- Compile the attachment dependencies once for each document or scene. Resolve the support point, common carrier and live world matrix separately from the static ancestry. Sampling a shared reference plane keeps authored lift and shear in the transform while the vertical displacement follows the contact. Track changes for the exact pair of immutable terrain revisions, including undo. Use the changed sample neighbourhood for local refresh. Unknown geometry or a changed placement requires a fresh answer.
- Adapt the viewport's existing synchronous offset registration to the shared attachment calculation. Project code declares feet and support policy. The viewport remains responsible for capture, preview transforms, cancellation and disposal. Authoring a new simulation field for a derived display displacement would invalidate saves and duplicate the displayed pose.
- Share the existing simulation placement projection between saved runs and editor captures. Each placement must specify an asset source or explicitly supply null for geometry derived directly from scene data. This keeps an absent file distinct from a deliberately fileless contact. Even a capture with zero files must include a nonempty projection in its identity.

## Risks / Trade-offs

- Shared edges and grazing rays can select the wrong adjacent triangle. Exercise seams, finite clip endpoints, transformed faces and upper limits against independently projected geometry.
- A moving ancestor can shift a local edit across a different patch of world space. Invalidate dependencies on basis, document and occurrence changes, then compare the incremental result with a fresh reconstruction.
- Restores can reuse numeric revisions and entity IDs. Keep derived data scoped to the occurrence and use the restore generation when game support sets change.
- Tread geometry and the player's continuous stair progress serve different consumers. Expose each actual support independently and keep stair traversal state with the game.

## Migration Plan

Introduce the pure queries, then attachment planning and viewport integration. Migrate consumers together, retiring duplicate ray traversal, footprint sampling and separate editor ancestry logic. Keep the published heightfield, scene and save formats. Exercise actual brush history, Play, fixed-step replay, restoration and project switching. Roll back the queries and their consumers together if an integration fails.
