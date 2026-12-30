# 2D gameplay evidence, 2026-12-30

The physical qualification remains open on all three targets. This run used an Apple M5 Pro on macOS 27.2.1, Bun 1.5.0 and WebKit 605.1.15. The desktop measurements use a stepped development WebView and millisecond clock resolution. They include command and scheduling effects. The device-check room and Eggsplode are separate workloads.

The [reproduction commands](../../../../examples/device-check/README.md#recorded-2d-workloads) generate the complete traces, step recordings, per-run summaries and two-runtime correction files. The [public capture excerpt](../../../../examples/device-check/bench/room-sample.takten-frames) keeps raw frames 94, 409 and 693 and the original 688-step replay. Production game files stay local.

## Web

Device-check source revision `bf93cb7bea6b033a8a07d28ca701f4804154623e3045755a5db6c183dcc6dc07`, code `538c8c797da4d915`, content `21987f8b57d6d718`, layout `8c5f1481`. WebGL2 high, 960 × 540, DPR 2, seed 7. The first development navigation reached the input probe at 2,825.92 ms and completed the click at 2,891.14 ms. This includes building the dev page. Five warmed runs had equal inputs and per-step hashes. The control and warmed runs ended at step 688 with hash `fdecea1a`. A separate browser replay checked 0–688 and returned verified.

Each cell shows the median of five nearest-rank P50 / P95 / P99 values. The interval column also gives the full range of run P99s. Each phase includes its first submission.

| Phase      | Frames per run | Interval ms | P99 range | CPU ms    | Simulation ms | Submission ms | Upload bytes             | Draws        |
| ---------- | -------------: | ----------- | --------- | --------- | ------------- | ------------- | ------------------------ | ------------ |
| Battle     |            300 | 1 / 2 / 2   | 2–5       | 1 / 2 / 2 | 0 / 1 / 1     | 1 / 1 / 2     | 174392 / 174392 / 174392 | 17 / 17 / 17 |
| Transition |             54 | 0 / 3 / 40  | 4–79      | 0 / 1 / 3 | 0 / 1 / 1     | 0 / 1 / 2     | 63928 / 157808 / 174392  | 3 / 17 / 17  |
| Restart    |            246 | 1 / 2 / 4   | 2–6       | 1 / 2 / 3 | 0 / 1 / 1     | 1 / 1 / 3     | 174392 / 174392 / 175648 | 17 / 17 / 21 |

The median visible count fell from 648 to 8 and returned to 648. The whole-run interval P95/P99 were 2/4 ms against the 60 Hz limits of 16.7/33.4 ms. The 54-frame transition P99 alone reached 40 ms. The report returned `passed: false` with physical device, matching package audit, soak and offline recovery missing. The relative gates for startup, first response, peak JS heap and correction P95 require a matched baseline and complete measurements. GPU timing was unsupported. A 0 ms reading is below the resolution of this clock.

### Eggsplode

The paired build comparison used the original render code `2f2476e353fc486a` and candidate `344b3b61ebf4147a`, content `bdfe969fc656fcf8` plus the project lobby launch, layout `cdac71a5`, 1280 × 720 at DPR 2, WebGL2 high, seed 1. A first navigation and warm control preceded five alternating 600-frame runs per build. Each used the real solo, weapons, expedition and start buttons. Steps 331–930 used ten 60-frame direction blocks. The player carried one iron greatsword. Kills / hits taken at steps 390, 450, 510, 570, 630, 690, 750, 810, 870 and 930 were 0/0, 0/0, 0/1, 0/1, 0/1, 2/1, 4/1, 5/2, 6/3 and 6/5.

The input digest was `c4bc4a22514e6a2ba1541fd9799da49989c216fd8400f5dd2b4ce37ceb7aef68` and the state digest was `54bdf10db8c113322a23a74ba0677b3747d5038c8fc36849c2d0647c820705e8` for all ten recordings. Both Chrome replays verified steps 0–930, hash `fb80523a`. The two initial cold runs ended at `3ab823be` and were excluded from paired warm statistics.

| Measure                 | Original P50 / P95 / P99 | Candidate P50 / P95 / P99 | P95 ranges                    |
| ----------------------- | ------------------------ | ------------------------- | ----------------------------- |
| Interval ms             | 2 / 4 / 7                | 2 / 3 / 7                 | 3–5 / 3–4                     |
| CPU ms                  | 2 / 3 / 6                | 1 / 3 / 6                 | 3–4 / 3–3                     |
| Simulation ms           | 0 / 1 / 1                | 0 / 1 / 1                 | 1 / 1                         |
| Submission ms           | 1 / 2 / 4                | 1 / 2 / 4                 | 2–3 / 2–2                     |
| Upload bytes            | 104446 / 151850 / 195982 | 104000 / 150454 / 191022  | 150634–153804 / 148954–153596 |
| Draws and split records | 30 / 34 / 35             | 30 / 34 / 35              | 34 / 34                       |
| Visible                 | 23 / 32 / 35             | 23 / 32 / 35              | 32 / 32                       |

CPU P95 by run was 4, 3, 3, 3, 3 versus 3, 3, 3, 3, 3 ms. The median changed by 0% within clock resolution. GPU timing was unsupported in every frame. Visible counts peaked at 37, with totals from 13,524 to 13,530 across runs. This precludes a strict per-frame visible-count parity claim. Ordinary battle coverage of PointLight2D, SpriteNormal and occlusion-object shading was zero. The room exercises lighting separately. Retained game assets measured 86,076,804 bytes, texture P95 31,017,408 bytes, target P95 42,205,184 bytes on both versions. JS heap and physical GPU memory were unavailable.

### Ten-minute desktop exercise

An earlier Web build `1c436256797e442e` ran 600,788 ms in real time across 20 rooms. Each received one WebView click and reported a playing voice followed by a released voice. All 20 teardowns returned to one entity, 4,096 retained asset bytes, 1,314,820 texture bytes and 22,117,680 target bytes. First entry took 357 ms. Later entries ranged from 20 to 47 ms, median 23 ms. One synthetic offline/online event pair registered one recovery. There were zero hide/show cycles. The host returned SKIP. A physical network outage, suspend/resume, audible output, heap trend, per-cycle UI inspection and a matching long replay remain open. The recorded room-command implementation postdates this exercise.

## WeChat

The regular build `463f1bd0a0196a37` contained 3,537,706 bytes. The developer package `38a646e7ba27f213` contained 3,605,660 bytes. A simulated wx host and WebGL harness ran the capture test. A physical device, real host clocks, GPU readings, startup, input, recovery, five warm runs and soak remain unmeasured. Physical verdict open.

## Douyin

The regular build `8469ba2826303b0e` contained 3,303,217 bytes. The developer package `b6cbf6e011b8dd58` contained 3,371,171 bytes. A simulated tt host and WebGL harness ran the capture test. A physical device, real host clocks, GPU readings, startup, input, recovery, five warm runs and soak remain unmeasured. Physical verdict open.

The Web build `5b976baee11e12bb` contained 3,557,248 bytes. All package sizes sum files on disk. Each target warned about four uncompressed audio files. Mini-game packages also reported BigInt compatibility warnings and missing AppIDs. All five builds used the public sample revision above. These measurements precede the workspace-only testing entry changes.

## Box2D recovery

Bun 1.5.0 JavaScriptCore and Node v26.15.1 V8 ran the same bundle and Box2D binary, SHA-256 `ba1af62ae137040915078036eeeea19ed7259135c1d517fb5eb5dc23c4b8e659`. Seed 7 controls 100 dynamic bodies and a moving platform (entity 65641). Two seats supplied identical inputs with three delivery schedules. Every one of 600 confirmed steps in each schedule matched across runtimes, including 3,347 ordered contact events per run, final hash 2529122063.

| Corrected steps | Samples per runtime | Bun P50 / P95 / P99 ms      | Node P50 / P95 / P99 ms     |
| --------------- | ------------------: | --------------------------- | --------------------------- |
| 0               |                  60 | 0.00121 / 0.00929 / 0.04800 | 0.00238 / 0.01000 / 0.10942 |
| 1               |                  60 | 0.25238 / 0.32004 / 0.76483 | 0.41542 / 0.57292 / 2.32029 |
| 10              |                  60 | 1.75942 / 2.12046 / 2.75671 | 3.12554 / 3.99671 / 6.53329 |

## Gate controls

The synthetic threshold test uses a 50 ms P95 on a 60 Hz fixture, returning fail against 16.7 ms. A Douyin build-only fixture reports a missing phone. Changing the input digest, device class, target or physics identity rejects comparison. Missing diagnostics and an unrelated soak recording also block qualification. These controls exercise reporting logic only.
