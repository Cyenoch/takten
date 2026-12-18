# takten

Command-line entrypoint for the [Takten](https://github.com/Cyenoch/takten) 2D-first deterministic TypeScript game engine.

Delegates directly to `@takten/cli`.

## Usage

Requires [Bun](https://bun.sh) (`>=1.4.5`):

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
