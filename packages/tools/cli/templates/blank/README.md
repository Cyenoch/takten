# Blank 2D

Run `takten dev` and move with WASD or the arrow keys. The `main` scene in
`src/main.ts` advances the round once on entry. The `player.move` system
moves every player from its authored position at `SPEED` pixels per second.
Run `bun test` to check the original one-player setup.

For a HUD, menu or touch control, follow the [game UI guide](AGENTS.md) to mount
a Takten TSX view beside `src/main.ts`.

## Edit a placement

The `Player` tag lives in `src/components.ts`. The tools register components in
`src/authoring.ts`. Edit `prefabs/player.prefab` for shared sprite and transform
defaults. Use `takten editor` to select the player in `scenes/main.scene`,
change Position X in the Inspector and save the local override.

To add a second player and move just that instance, save this as `edit.json`:

```json
{
  "commands": [
    {
      "name": "prefab.instantiate",
      "input": { "file": "scenes/main.scene", "entity": "partner", "prefab": "prefabs/player" }
    },
    {
      "name": "component.set",
      "input": {
        "file": "scenes/main.scene",
        "entity": "partner",
        "component": "Transform2D",
        "fields": { "x": 80 }
      }
    }
  ]
}
```

```sh
takten apply edit.json --dry-run
takten apply edit.json
takten check
takten run --steps 60 --seed 7
```

Both players respond to the same input. Update the original test in
`src/main.test.ts` to reflect your new player count and starting positions.
Edit `SPEED` in `src/main.ts` to change the rule for both players.
Live positions and the round counter belong to the running World.
Run `takten types` to refresh generated files and `takten docs` for the current
command and component reference in `.takten/docs/llms.txt`.
