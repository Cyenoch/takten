# Design

## Context

`Follow` already owns camera projection, placement callbacks, inverse parent transforms and concealment in `@takten/ui`. A pointer position and a game-adjusted projection are both already expressed in viewport UI units.

## Goals / Non-Goals

Support screen tracking across Web, native and headless renderers. The game owns the choice of point, including edge constraints and toolbar avoidance.

## Decisions

Add a discriminated `space: "screen"` variant to `FollowProps`. Passing UI units directly avoids projecting or scaling a pointer twice. Keep placement in the retained UI tree so that both renderers, hit testing and focus see the same pose.

Register followers as the tree attaches them, parents first. An unplaced follower starts concealed. Once layout gives it a box, read the source through its original props and keep the sampled coordinates for this update. Motion, scroll, ordinary placement and hover can change those coordinates in parent space. Reuse the sample when the node or an ancestor changes, including for nested followers. A newly attached follower receives its first sample before drawing. Detaching it ends sampling even if an exit is still visible.

Resolve visibility before pending focus, gamepad confirmation and long-press timers. A ref may request focus before its parent or seat exists. Preserve the request and its scroll preference until the mounted path identifies the owner. Check that path through the UI root for both focus and shortcuts, including ancestors outside a popup's scope. Early confirmation leaves the popup's initial selection pending. A restored focus ID takes priority over initial requests from the restored view.

Restore missing snapshot targets after the next frame has placed its followers, with saved scroll offsets applied before focus. An explicit blur or an empty focus snapshot cancels queued requests in the active scope. Pointer dismissal also clears requests in the returning scope. A keyboard return target belongs to one continuous mount. A newly assigned seat can use the scope's initial choice when it has no outstanding request.

Concealing a subtree releases the gestures and focus it owns. Release handlers can replace a shared element or move its destination. Keep the source pose with its displayed holder until the destination's parent coordinates have settled. Immediate disposal retires that pose even when a release handler changes ownership during handoff. Start ancestor flights first, realigning intervening followers from their cached samples before deriving a descendant's flight.

Apply the 2D edge indicator's visibility change before advancing transitions. Position overlays against the settled content, including any content created by hover. An exiting tip still depends on its anchor while it paints. Report a visible 3D marker's direction once after motion, clearance and hover. A transform applied by its callback still participates in placement before drawing.

The callback only reads presentation data. Existing calls default to 2D. Screen callers that project a world point convert the result to UI units once.

## Risks / Trade-offs

A missing pointer or a non-invertible parent can otherwise leave a stale interactive target. Use the normal concealment path and test recovery on the next frame. Check the result under a scaled parent with a non-default anchor.
