# Landing Room

Build a pixel room with three patrolling enemies and a player on the grey spawn platform. Reach the green ledge, gold lift and purple loft independently from spawn. Keep the camera on the room. Capture the initial view and the third supported step on each platform. A failed attempt ends with a picture of its last step.

Run from the repository root.

```sh
bun run takten playtest examples/landing-room --mode inspect --json
bun run takten playtest examples/landing-room --json > /tmp/landing-room.json
bun run takten playtest examples/landing-room --target lift --budget 68 --json
bun run takten playtest examples/landing-room --target loft --claim 50 --json
```

Use A/D or the arrow keys and Space. At 60 Hz, horizontal speed is 180 px/s, gravity is 1440 px/s² and each jump sets vertical velocity to −408 px/s. The first jump needs ground. One more press is allowed in flight. A new landing resets the allowance. The lift travels one pixel per step, reversing every 48 steps.

[playtest.json](playtest.json) lists the ordered input domain, seed, scene IDs, enemy component and solid marker RGB values. Each candidate starts in a fresh game. Wait for `wait` steps, hold left (negative) or right (positive) for the absolute value of `move`, and press Space for one step at each one-based offset in `jumps`. The attempt lasts `wait + steps`. The lift routes have identical motion and different start phases. The first misses. A 68-step search reports incomplete before trying the later phase.

The reference witnesses start at steps 33 (ledge), 89 (lift) and 50 (loft). The loft requires jump impulses at steps 4 and 21. Each needs three consecutive top-face contacts on the named collider. The lift must follow its declared round trip at one pixel per step. A full cycle is required to certify its phase. The verifier uses the controller's resolved ground identity and normal. Sweeping past a visible platform cannot satisfy that predicate. At both checkpoints, the frontmost drawn part and its centre pixel must belong to the target or the corresponding patrolling enemy. Give each a root-level, opaque, solid-colour Primitive2D centred on its transform.

For each successful route, rerun the same input up to each jump, leaving out only that press. The matching prefix and the vertical velocity on the tested step distinguish player input from an automatic jump. These controls count toward the search budget. The reference run spends 286 route steps plus 90 control steps (4, 61, 4, 21) for a total of 376. A smaller budget can produce an incomplete verdict even after a successful landing.

## Repair exercise

Move `loft` to x = 333 using `component.set` in `scenes/main.scene`. Save the failed receipt. Preview a correction to x = 282. While the preview is open, have another author move the loft to 329 and enemy0 to 25. Submit the stale preview with its revision, refresh after rejection, preview again and commit the corrected x. Recheck every objective with the accepted revision and preserve the enemy edit. The [CLI and MCP integration test](../../packages/tools/cli/tests/playtest.test.ts) exercises this sequence on a temporary project copy.

## Pinned agent trials

Each trial begins with a pristine project and the same request above. Apply the listed starting x to the named target, with the other coordinates unchanged. In ascending trial order use the following cases.

| Trials | Target | Starting x, one per trial         |
| ------ | ------ | --------------------------------- |
| 1–7    | ledge  | 20, 25, 32, 38, 42, 46, 49        |
| 8–14   | lift   | 184, 190, 194, 199, 205, 209, 210 |
| 15–20  | loft   | 315, 319, 323, 327, 331, 335      |

Give each agent three repair cycles and 512 search steps per cycle. Capture the initial miss on the affected target before the first cycle. Limit repairs to the target's horizontal position. Keep playtest.json, code and all other scene fields fixed. Rerun all three targets after each edit. Pin provider, model, reasoning mode and sampling settings for the entire run. Retain the initial miss, each guarded edit, all receipts, screenshots, replay verdicts, step totals and retry count. Count incomplete trials in the denominator. Require at least 18 of 20 completions and zero false successes. Repeat with a sensor ledge, hidden loft, deleted enemy, wrong camera, stale revision, false contact step and expired budget. These controls are additional to the 20 trials.
