# Spatial audio verification

## Listener selection and voice lifetime

- The [spatial audio suite](../../../../packages/features/audio/src/spatial.test.ts) exercised two and four seats, actor poses, a held camera texture, listener loss, conflicting world IDs, and voice admission across dimensions. An audible event created a single voice at the winning viewport.
- One obstruction ray per frame serviced three continuous sources over three frames under burst traffic. Switching identity or rewinding discarded the old wall sample. In Sunshift the closed gate reduced the lift's distance gain to one quarter. Opening it restored the direct path.
- A rollback across two distinct source activations produced two starts, with loop playback at 0.5 seconds. A same-step remount and a later activation both played. An editor audition could be cancelled during asynchronous device recovery.
- Eggsplode submitted current actor poses in shared and split views. After removing the temporary listener entities, the nine Eggsplode suites covering audio, music, SFX budgets, camera, co-op UI, direction, scenes and the run loop passed all 125 tests. A 2D build without the optional spatial and physics integrations excluded those implementations.

## Output evidence

| Path                       | Local evidence                                                                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome Web Audio           | Rendered buffers verified channel energy, trim and offset after device replacement.                                                                                                                                 |
| Chrome and WebKit          | After one cancelled audition, two successive plays of `beacon.wav` started two sources and returned the context to suspended.                                                                                       |
| Native                     | Ten Rust mixer tests passed, including first-block stereo at a nonzero offset. ABI v3 starts each voice at its requested position with its loop bounds under one lock. The packaged dylib passed the Bun FFI check. |
| WeChat and Douyin adapters | 111 simulated tests passed across the host adapters. The device suite exposes pan method, rate, output path and recovery alongside the listening prompts.                                                           |

A one-ray budget served all three sources while the nearest listener alternated every frame. The third source received four queries in fourteen frames. A muted bus released its following sources after its fade. The adapter tests also covered pausing during a fade, a foreground interruption and replacing an audio context with one that lacks filter nodes.

The headless device-check run exercised the same background question with the manual platform clock. Skipping returned `SKIP`. A normal hide and show produced zero interruption callbacks. A begin and end during hide, and a separate end after show, each produced one pair and an inactive final state. Three additional cases omitted the beat, hum or tap in the simulated listening answers. Each failed just that sound and preserved the failure after a successful touch recovery. These checks exercised the report through the silent backend. The displayed output path comes from the mixer.

An 80 ms frame started a 60 ms fade in a one-shot event handler and, separately, before view updates. Both runs retained the voice at full gain, measured half gain 30 ms later and released it once after 60 ms. Mini-game audition tests delayed context recovery and exercised rejection, cancellation, interruption and device replacement.

An isolated WebKit run opened the listening questions directly at 320 × 568, 375 × 812 and 812 × 375. The four prompts at each size had 12 answer buttons in total. UI tree bounds, simulated taps and a full-resolution review of all 12 screenshots confirmed readable questions and distinct targets.

## Device verification and acceptance

The simulation and Box2D hash checks passed before the builds. WeChat produced 3,263,728 bytes and Douyin 3,029,266 bytes. Both builds warned about missing app IDs and ES2018 support for BigInt literals.

On 2026-12-23 the WeChat preview tool rejected the default guest ID with `APPID_ERROR`. A project member must select an authorized Mini Game AppID. For Douyin, the CLI rejected the generic `testappid` alias as the wrong app type. Using its built-in Mini Game test ID in a temporary copy produced a QR code that decoded locally. Phone launch and playback remain unverified.

On 2026-12-23 the project owner accepted task 4.2 on the adapter and preview evidence above and waived the two phone reports. Actual audio output on both hosts remains unverified. The [phone checks](../../../../examples/device-check/README.md#steps-on-the-phone) cover stereo placement, pitch, background recovery and interruption callbacks for a future device run.
