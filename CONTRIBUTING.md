# Contributing to Takten

## Local setup

Install Bun 1.5.0, the version pinned in `package.json`, then run `bun install` from the repository root.

## OpenSpec workflow

Start with the [Takten specification catalog](docs/specs/README.md). For engine feature or architecture changes, propose under [`openspec/changes/`](openspec/changes/), write the spec deltas, design and tasks, and apply the change. Run `openspec validate --all --strict --no-interactive` before archiving the reviewed change.

## Verification

```sh
bun run check
bun run typecheck
bun run test
```

`bun run check` runs lint, formatting, generated documentation, and type checks. Use `bun run typecheck` to rerun the type checks on their own.

## Pull requests

- Keep each pull request focused. Describe the change and how you verified it.
- Add or update tests for behavioral changes.
- Use clear English in code, comments, and documentation.

## Licensing and attribution

Takten is licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).

Preserve existing third-party notices and record any new required attributions in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
