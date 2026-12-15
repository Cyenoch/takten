## Decisions

- Give files the first half of the bar, completed renderer warmup work the next 45 percentage points, and reserve the last five for the first frame. The bar measures work completed, not elapsed time.
- The Pixi backend reports completed drawables from its existing warmup loop. Startup advances past warmup when `prepare()` returns, including when there is no renderer or no warmup work.
- Emit 100% immediately before dismissing the start screen, after the first-frame draw path returns. Keep the existing frame budget for progressive rendering.
