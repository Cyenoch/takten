# Game UI on the canvas

Use Takten TSX for HUDs, menus, dialogs and touch controls on Web, WeChat and Douyin.
The project already resolves JSX to `@takten/ui`. Use `Box`, `Row`, `Column` and `Text` for layout
and `@takten/ui-kit` for controls such as `Button`, `Modal`, `Slider` and `ProgressBar`.
HTML overlays belong to the browser host or admin site. They disappear in mini games
and sit outside the game's input routing and captures.

## Add a controls dialog

In the action starter, edit the mounted view in `src/hud.tsx`.
For a blank or full-stack game, save this as `hud.tsx` beside the client entry
(`src/main.ts` or `src/client/main.ts`).

```tsx
import { Box, signal, Text } from "@takten/ui";
import { Button, Modal } from "@takten/ui-kit";

export function Hud() {
  const open = signal(false);
  const close = () => open.set(false);
  return (
    <Box position="absolute" right={16} top={16}>
      <Button focusId="controls" onPress={() => open.set(true)}>
        Controls
      </Button>
      <Modal open={open} onClose={close} maxWidth="100%" padding="md">
        <Text textWrap="word">Use WASD or arrow keys.</Text>
        <Text textWrap="word">Drag to move on mobile.</Text>
        <Button focusId="back" variant="primary" autoFocus onPress={close}>
          Back
        </Button>
      </Modal>
    </Box>
  );
}
```

If the game already uses `uiPlugin`, add the view to its existing UI tree.
Otherwise, merge these imports into the client entry.

```ts
import { pixiText, pixiUi } from "@takten/render-pixi";
import { textPlugin } from "@takten/text";
import { UiApi, uiPlugin } from "@takten/ui";
import { Hud } from "./hud";
```

In the blank and full-stack starters, replace the `return createApp(...)` chain in
`configure` after `const platform = yield* Platform`. Preserve any game-specific plugins
and options. The UI gets first access to input so a press on a menu stays in the menu.

```ts
const headless = platform.name === "headless";
const ui = uiPlugin({ platform });
const builder = createApp({ maxEntities: 1024, ...options })
  .use(transformPlugin)
  .use(assetsPlugin)
  .use(spritePlugin)
  .use(headless ? headlessRender({ platform }) : pixiRender())
  .use(textPlugin(headless ? {} : { platform }))
  .use(ui)
  .use(inputPlugin(actions, ui.input))
  .use(playerPlugin)
  .startup((app) => {
    app.get(UiApi).mount(Hud);
  });
if (!headless) builder.use(pixiText()).use(pixiUi());
return builder;
```

## Connect the game

- Keep interface state in `signal`. Use `onPress` to open or dismiss panels.
- For a live counter, read a resource inside `poll` from `@takten/ui` at mount time.
  For example, in a view with `app` and a registered `Score`, use
  `const points = poll(() => app.world.resource(Score).points)` and `<Text>{points}</Text>`.
- To change gameplay, use `<Button action="jump">Jump</Button>` and include
  `uiKey("jump")` from `@takten/ui` in the action's `keys` alongside `"Space"`.
  Let a fixed-step system handle the action so replays include it.

## Verify

Run `takten check` and `takten dev`. Open **Controls**, close it with **Back**, then try movement.
With MCP, use `run_start`, pass its `run` to `ui.layout_tree`, and use `run_frames` with
`tap` at the center of the button's rectangle. Inspect the new tree, then call `run_close`.
