# Planar platform verification

The [Shuttle example](../../../../examples/shuttle/README.md) runs two decks along the same trajectory. One follows a path and one extracts clip root motion. The simulation comparison covered reversal, jumping, a marker wait and a discontinuous wrap. The 500-step synchronization run passed with seed 42.

## Physics and rollback

- On Box2D and Rapier, the driven platform carried the character 60 units and the high-friction crate more than 58 units. The control that wrote position directly left the crate near its starting X. Each backend matched its velocity-driven reference.
- The support tests covered a child collider, a conveyor and a moving deck. Removing the collider, changing its mask or making it a sensor cancelled support, carry and inherited jump velocity. Reusing a driver slot left the deck at rest.
- Restoring during a wait or across a wrap reproduced subsequent contact and state traces on each qualified backend. The regression run included the existing low-level character controls and Lampwright.

A platform travelling at 60 units per second imparted 60 after zero, three or six frozen steps. Stopping or reversing before takeoff imparted zero or −60. Shortening a moving open loop from 60 to 30 units repositioned the platform from 50 to 21 with zero transfer velocity. The next step resumed at 60. Shortening during a stop or at zero speed also produced zero transfer velocity. Removing and reattaching the controller in one step preserved the single-move limit across rollback and allowed a new entity to reuse the slot.

## Hosts

Shuttle built for Web, macOS, WeChat and Douyin. Web play exercised jumping and rewind. The desktop run drew 90 frames. The two simulated mini-game hosts each drew 33 frames. Physical mini-game clients were outside this run.
