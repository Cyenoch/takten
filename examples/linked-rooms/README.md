# Linked rooms

Hold **D** or **Right** to walk from the west spawn to the plate. It opens the gate in the east room. Keep walking to collect the gold chest. Touch uses a floating joystick.

Run these commands from the repository root.

```sh
bun packages/tools/cli/src/main.ts types examples/linked-rooms
bun packages/tools/cli/src/main.ts apply examples/linked-rooms/place.json examples/linked-rooms --dry-run
bun packages/tools/cli/src/main.ts apply examples/linked-rooms/place.json examples/linked-rooms
bun packages/tools/cli/src/main.ts dev examples/linked-rooms
```

[rooms.ldtk](maps/rooms.ldtk) contains the LDtk export fields used by this fixture. Its two object layers share a scene. [place.json](place.json) maps the level IIDs to the generated object files, picks a chest variant, and binds the switch target to the gate in the other region. Coordinates are pixels. Entity IDs combine the level and object IIDs. Reapplying updates untouched fields and keeps manual placements. The Map Objects panel uses the same placement file and previews the links affected by a selection. Change a prefab in the mapping and list the affected instance IDs in `replace` to switch compatible variants.

The [test](tests/rooms.test.ts) opens the saved scene twice, walks the route and checks identity, links and the final simulation hash. Capture the three checkpoints in the Web player with the following command.

```sh
bun packages/tools/cli/src/main.ts screenshot examples/linked-rooms --script examples/linked-rooms/tests/visual.ts --size 960x540 --out-dir /tmp/linked-rooms
```
