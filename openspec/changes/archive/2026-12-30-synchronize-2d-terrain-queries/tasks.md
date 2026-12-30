# Tasks

## 1. Commit the right extent

- [x] 1.1 Reproduce a 16-unit floor growing from two cells to three. Assert area 1, cost 32 and parity with initial construction.
- [x] 1.2 Derive the finite footprint including negative origins, multiple layers, explicit reservations and empty grids. Document finite and endless behavior and test a chunk crossing.

## 2. Invalidate only affected state

- [x] 2.1 Republish clearance, costs and queued paths at commit. Compare closed doors, removed destinations and regrowth with clean routes and record dirty-region counts.
- [x] 2.2 Restore checkpoints before growth and after shrink. Compare fresh and replayed hashes, collision, shadow and rendering probes across creation orders.

## 3. Exercise the gameplay routes

- [x] 3.1 Run a building loop through construction, demolition and reload. Compare Box2D and supported Rapier surface observations separately, and check endless and polygon navigation controls.

## 4. Verify source changes at commit

- [x] 4.1 Destroy a wall or remove its navigation component in update. Check the physical wall, the route and both snapshots.
- [x] 4.2 Replace a tile set with the same map handle, including right after loading a new world. Verify path cost, cached flow distance, pending searches, configured defaults and game edits across removal and rollback.
- [x] 4.3 Switch finite ground to an unfocused endless map, add and remove a focus, and replay the removal from a checkpoint.
