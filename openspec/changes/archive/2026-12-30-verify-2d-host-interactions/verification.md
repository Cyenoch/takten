# Host interaction verification

## Editor and runtime

The [preview guide](../../../../packages/features/ui/README.md) describes the inspector findings. The same mounted TSX control was resized from desktop to portrait, narrow and rotated phone profiles. The tests check 3× display scale, insets, capsule coordinates and 125% UI scale. Font loading invalidates the layout. A missing bitmap character and an unavailable font produce distinct findings. The outline font stack delegates final glyph selection to the host.

The simultaneous-input test holds movement and presses a separate UI action, hides the host, resizes and resumes. Both late releases leave the game idle. The next keyboard activation reaches the focused UI once. The Web Audio test counts resume calls independently. The camera test rounds the displayed marker to a physical pixel, inverts the point through each displayed view and checks a one-pixel error bound. It covers two views at 1×, 3× and 2×, bars, room bounds and 16 stationary frames per size.

The preview test binds the width to half the viewport and verifies the change from 640 to 195 on resize. Moving a button beyond the safe area and back updates subscribed diagnostics after each layout. Pointer-only and press-start controls both report clipping and capsule overlap. With asynchronous audio state updates, showing the page and immediately touching it share one resume request. A new suspension starts a separate recovery.

## Eggsplode

The production HUD test observes a delayed load of the game's number font. The headless host registers the family and uses test metrics. Lilita One lacks the infinity sign. The tide timer uses the default face for that symbol and restores the number face for the countdown. Chinese and English shop tooltips exercise the longest tier labels. The inventory and pause tests cover selection restoration, a suspended touch, rotation and keyboard navigation. At 844×390, 3× density, the settings test walks all ten rows at 100% and 130% zoom and checks the focused row against the safe area.

At 844×390 on Web, seed 7, 60 idle frames followed by touch clicks on `home-settings` and `settings-back` with 40 frames each produced hashes `d6310c96`, `d3476aab` and `de20d6f1`. The last UI tree reported focus on Settings. The WeChat developer simulator at 844×390, DPR 3, exposed a menu at (746, 12) sized 88×32. Tapping the same two actions showed the complete settings panel and restored the selected home action. The simulator uses the mini-game storage adapter. Its initial Web Locks failure was reproduced and fixed. Remote music package loading failed in this local build.

## Remaining host comparison

In separate Web runs at 1280×720 with seed 7, wait 60 frames, hold KeyD for ten frames, release it and press Space for one frame, then release Space for 36 frames. Eggsplode went from `ca2a44a7` to `b2490c8a`. Cloudstep went from `fffaaf1e` to `99c1ace4`. Compare each game only against captures from the same revision and settings.

Physical host comparisons remain unmeasured. The available WeChat authorization covered Eggsplode. Cloudstep lacked an authorized application ID. Douyin developer tools and physical device results were unavailable. Confirmed cross-host hashes, physical touch bounds and display-rate parity are pending. Retire remaining host-specific routes after those checks.
