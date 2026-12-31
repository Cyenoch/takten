# Top-Down Action 2D

Deterministic top-down 2D starter with tilemap walls, Box2D character collision, collectibles, and an in-game HUD.

Create it with `takten new my-arena --template action-2d` and run `takten dev my-arena`.
Move right to collect both gems. Use WASD, the arrow keys, the left stick, or drag on the left half of the screen.
Dash with Space, left Shift, gamepad button 0 or 1, or the **Dash** button in the lower right.
The two update systems bind query cursors once and call `seek` after `count` each step.

## Capabilities

- `ecs`, `sprite`, `input`, `camera`, `ui`
- `tilemap` with collision layer compilation (`@takten/tilemap`)
- `physics2d-box2d` using `CharacterController2D` and `moveAndSlide`

## Project Layout

- `src/main.ts` — game entry (`configure`, `inputs`, `gameplayPlugin` with `hero.move` and `gems.collect`).
- `src/components.ts` — `Hero`, `Gem`, and `ArenaState` definitions.
- `src/setup.ts` — render `layers`, layer/physics `names`, and input `actions` (`move`, `dash`).
- `src/hud.tsx` — the gem counter and the **Dash** button on the game canvas.
- `src/authoring.ts` — editor and CLI `registry`, tilemap `dataKinds` (`tilesetKind`, `tilemapKind`), and `tilemapCommands`.
- `scenes/main.scene` — editable layout with `camera`, `floor`, `walls`, `hero`, `gem-1`, and `gem-2`.
- `assets/arena.tileset.json` & `assets/arena.tilemap.json` — tile definitions, wall collision flags, and map chunks.
- `src/main.test.ts` — headless gameplay, HUD input and replay tests using `createTestGame`.

## Edit the HUD

Open `src/hud.tsx` and edit `Hud`. Change the `Row` padding to resize the counter or adjust
the `Button`'s `right` and `bottom` offsets to move it within the safe area. The `poll` bindings
read the gem count and cooldown each frame. Tap **Dash** and watch **Ready** change to
**Recharging** for 30 simulation steps.

The `@takten/ui-kit` button uses `action="dash"`. In `src/setup.ts`, `uiKey("dash")` binds it
to the same action as the keyboard and gamepad. Keep movement and cooldown changes in
the `hero.move` system in `src/main.ts` so recorded inputs replay the same dash.

## Source Ownership

- Edit movement speeds and dash timing in `src/main.ts`, component defaults in `src/components.ts` and input bindings in `src/setup.ts`.
- Edit entity placement and initial values in `scenes/main.scene` through the Editor or validated CLI/MCP commands.
- Edit tile layout and wall collision in `assets/arena.tilemap.json` and `assets/arena.tileset.json` using the registered tilemap commands.
- Treat `Gem.collected` (marked `state: true` in `src/authoring.ts`) and `ArenaState` as live simulation state; stopping a run does not write them back to authored files.
- Files under `.takten/` are derived outputs. Regenerate them with `takten types` instead of editing them by hand.

## Commands

```bash
takten dev                 # run locally with hot reload and Editor support
takten check               # validate scenes, authoring registry, types, and assets
bun test                   # run src/main.test.ts in headless mode
takten build --target web  # build the web bundle
takten build --target wechat
takten build --target douyin
takten run --steps 600 --seed 42 --synctest 8
takten types               # regenerate derived files under .takten/
```
