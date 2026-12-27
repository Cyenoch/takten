# Design

## Context

The published deterministic Rapier 0.21.0 binding serializes the entire world and returns an owned byte array. In the 32-player trace, the collider set contributed about 7.7 MB of 8.3 MB. Its isolated serialization changed between every pair of sampled walking frames. The broad phase changed even during the flight. Reusing a collider set or deciding to omit a capture from the count of awake bodies would lose state.

## Goals / Non-Goals

Reduce work per commit on Web, mini games, headless and native hosts. Keep the current native serializer, exact capacity accounting, full checksum, synchronous snapshot entry points and profiler boundaries. The change is local to `@takten/physics3d-rapier`.

## Decisions

Use the Arena's existing 32-bit word alignment. Right-align the opaque payload in its reserved words and clear up to three leading padding bytes. Reverse the word order in place. Each complete word counted from the end lands at the same offset relative to the solver section, even if a contact changes the length by one byte. Byte order inside a word is preserved. A single bulk write and the built-in typed-array reversal need no auxiliary payload.

Verify the full image and lengths before reversing the same word range in the isolated restore candidate. Pass its trailing payload bytes to Rapier. This uses the existing capture, restore and profiler boundaries.

A straight copy shifted over 1,800 pages on a typical walking step. A two-copy rotation of whole 256 KiB blocks was faster in isolation but lost most sharing when a sensor toggled the native payload between 524,287 and 524,349 bytes. Reversing the aligned words also covers this case without a size threshold or a native layout assumption.

## Risks / Trade-offs

Changing the length of the handle tables or the distance of data from the end can still shift pages. Check both history modes with variable sizes and measure peak storage on a real trace. The v6 resource identity and binary marker intentionally change layout and state hashes. Regenerate recordings and saves with the matching build. Roll back binaries and their matching checkpoints together.
