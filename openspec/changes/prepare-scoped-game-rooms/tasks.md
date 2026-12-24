# Tasks

## 1. Prepare a managed App

- [ ] 1.1 Add the mutually exclusive creation options, overloads, tagged failures and exports. Type-check a prepared replication manager, builder-only replication and rollback callers. Reject missing, mixed and unsupported combinations before allocation.
- [ ] 1.2 Use the reservation's Scope and one configured headless Layer for both preparation and host binding. Block the final binding in a test and verify one App, zero steps, reserved capacity and no active listing, ticket or upgrade.
- [ ] 1.3 Activate the private handle only after successful binding. Start it through the public manager and verify one host, one loop and a first step in the prepared layout. Document the callback order and ownership in the server guide.

## 2. Resolve frozen simulation assets

- [ ] 2.1 Wire the Frostline simulation entry through `createGameApp` with the selected documents, launch, navigation and names. Compare spawn, navigation and collision probes with the matching headless trace and record the gameplay projection hash.
- [ ] 2.2 Resolve the declared file and WASM inputs from the server output and warm only immutable dependencies. Run clean-directory JavaScript and AOT launches with a client-subpackaged scene, a missing file and a replaced module at the same path. Check reported stage, revision and asset identity.
- [ ] 2.3 Remove duplicate App creation, scene loading and display resource requests. Inspect the server artifacts for required simulation dependencies and verify an unrelated API build succeeds with an invalid unused scene.

## 3. Prove lifetime and target isolation

- [ ] 3.1 Attach finalizers at acquisition and interrupt in-flight setup on cancellation and drain. Force failure at each stage and race late completion with room recreation. Verify one cleanup per owner, released capacity, a fresh incarnation and no leaked binding.
- [ ] 3.2 Interleave two real rooms using one configuration, close one and replay the survivor against its isolated reference. Check live App, clock, socket, native resource and room counts after shutdown.
- [ ] 3.3 Run the bundled and Worker boot tests, build Web, WeChat and Douyin clients and inspect their dependency graphs. Exercise the previous matched entry after drain and run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.
