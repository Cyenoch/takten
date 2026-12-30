# Playable 2D projects

Run `bun install` in the Takten checkout. Open any project with `bun run takten editor examples/reefguard` or run its `dev` command below. The default entry is `src/main.ts`, with the editable layout in `scenes/main.scene`. Each game owns its scene, art, input definitions and systems. The examples share only engine packages.

| Project                          | Run from the repository root            | Change to try                                               |
| -------------------------------- | --------------------------------------- | ----------------------------------------------------------- |
| [Reefguard](reefguard/README.md) | `bun run takten dev examples/reefguard` | Change how fast a diver fires.                              |
| [Cloudstep](cloudstep/README.md) | `bun run takten dev examples/cloudstep` | Move the lift and retime the last jump.                     |
| [Reedport](reedport/README.md)   | `bun run takten dev examples/reedport`  | Increase bridge cost and fund the difference through trade. |

For a smaller project, start with `bun run takten new .scratch/my-arena --template action-2d`, then `bun run takten dev .scratch/my-arena`. See the [starter guide](../packages/tools/cli/templates/action-2d/README.md) for the seeded sync test.

## Replay a tutorial

Each guide names an edit and a visible result. First play the original. Change the named constant, restart, then repeat the same actions. Restore the value before running the original tests. The [integration job](verify-2d.ts) makes each edit in a disposable copy, checks both projects, runs the original inputs against both and verifies the first mismatch.

```sh
bun examples/verify-2d.ts
bun examples/verify-2d.ts reefguard
bun run test examples/reefguard examples/cloudstep examples/reedport
```

The first command prints its output folder under `.scratch`. It verifies the actual win and failure conditions, checks the final hash of each CLI replay and writes two recordings and a JSON report per project. The report includes both outcomes. To inspect a recording use `bun run takten replay <output-folder>/reefguard.replay examples/reefguard --json`. Input indices in replay diagnostics start at zero. Screenshots use completed step counts.

| Seed 42   | Success route           | Failure route                               | First differing input after edit |
| --------- | ----------------------- | ------------------------------------------- | -------------------------------- |
| Reefguard | 720 steps, 34 pearls    | Swap and stand still for 1,100 steps        | 1                                |
| Cloudstep | 342 steps, gate open    | Walk right without jumping for 160 steps    | 0                                |
| Reedport  | 1,250 steps, 240 crates | Build the south bridge and wait 1,800 steps | 20                               |

## Workload v1

Each `tests/route.ts` lists the number of steps, changes to held controls and an optional image name. The headless job uses normal key bindings and replays those sampled bytes at rollback depth four. Its 60 Hz budget is a 95th percentile under 16.67 ms per recorded step after 20 startup steps. This includes history and hashing. Each visual script runs in the Web renderer at 960 × 540 and 390 × 844 and checks 1–32 draws and at most 4 MiB of estimated render targets at each named frame. A missing GPU time is reported as `null`. Record the engine revision, host and viewport alongside the output when comparing runs.

Run these commands from the repository root, substituting any of the three project names.

```sh
bun run takten check examples/reefguard --target web,wechat,douyin
bun run takten build examples/reefguard --target web
bun run takten build examples/reefguard --target wechat
bun run takten build examples/reefguard --target douyin
```

Use a target's own app ID for deployment. Package size checks and headless runs cover different costs from actual device frames. The [device project](device-check/README.md) covers host measurements.

## Redistribution

The three directories contain original game-specific pixel art, levels and code distributed under the repository's [Apache 2.0 license](../LICENSE). All in-game images are local PNGs. Text uses the host's fonts. Builds generate notices for bundled dependencies. No other game or external content service is required.
