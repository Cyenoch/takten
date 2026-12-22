# takten

Command-line entrypoint for the [Takten](https://github.com/Cyenoch/takten) 2D-first deterministic TypeScript game engine.

Delegates directly to `@takten/cli`.

## Usage

Requires [Bun](https://bun.sh) (`>=1.5.0`):

```bash
bunx takten@alpha new my-game
cd my-game
takten dev
takten check
takten build --target web
```

Or install in a workspace/project:

```bash
bun add -d takten@alpha
bunx takten --help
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
