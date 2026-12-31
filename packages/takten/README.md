# takten

Create, edit, test and build 2D and 3D TypeScript games with [Takten](https://github.com/Cyenoch/takten). This package runs `@takten/cli`.

## Usage

Requires [Bun](https://bun.sh) (`>=1.5.0`):

```bash
bunx takten@alpha new my-game
cd my-game
bunx takten@alpha dev
bunx takten@alpha check
bunx takten@alpha build --target web
```

From any directory, run `bunx takten@alpha editor` to browse, import or create projects. Pass a project path to open it directly. On macOS and Linux (arm64 and x64), the CLI downloads the matching desktop shell on first launch and verifies it before each use. For the browser editor, run `bunx takten@alpha editor --web ./my-game` from the parent directory.

Or install in a workspace/project:

```bash
bun add -d takten@alpha
bunx takten --help
```

## Game UI

Build HUDs, menus and touch controls on the game canvas with Takten TSX.
Use `@takten/ui` for layout and signals and `@takten/ui-kit` for buttons, dialogs and lists.
New projects include a working example in `.takten/docs/game-ui.md`.
In an existing game, run `bunx takten@alpha docs` or ask your MCP client for `ui.guide`.
For a playable touch control, try `bunx takten@alpha new arena --template action-2d` and open `arena/src/hud.tsx`.

## 3D games

The starter project uses 2D. To add 3D views, register `cameraPlugin` from `@takten/camera`, then [`graphics3D()`](https://github.com/Cyenoch/takten/tree/main/packages/features/graphics3d) before the renderer. Use `bunx takten@alpha editor .` to place models and preview animations. The [Afterglow example](https://github.com/Cyenoch/takten/tree/main/examples/afterglow) shows two 3D views with shared effects.

To see which lights and shadows contribute to each camera view, run a rendered audit from the game directory.

```sh
bunx takten@alpha audit render --project . --steps 30 --rendered --lighting --json
```

To record a [spatial sequence](https://github.com/Cyenoch/takten/tree/main/packages/features/animation#spatial-sequences) with its game audio, bind the timeline to the scene and use `webAudio()`. Install FFmpeg with libx264 and AAC, plus `ffprobe`. Choose a new output path.

```sh
bunx takten@alpha movie . --sequence assets/sequences/intro.timeline.json --out intro.mp4
```

For a native desktop game, configure the native renderer and audio provider in the client entry. This release requires native host ABI 9. Follow the [native host and SDL3 setup](https://github.com/Cyenoch/takten/tree/main/packages/tools/build#spatial-builds-and-model-files) for the matching CLI version. From the game directory, check both client targets and build the executable on the target platform.

```sh
bunx takten@alpha check --target web,native
bunx takten@alpha build --target native
```

## Game administration

From a game project, scaffold the editable React console and run its local SQLite demo.

```bash
bunx takten@alpha admin init
cd admin
bun install
bun run dev
```

Open the printed operator URL. The generated `admin/README.md` covers mounting the API on your server, managing roles and building the static site. To build a custom console, run `bunx takten@alpha admin export` from the game root and install the browser client archive from `dist/admin-api/`.
