## Context

The canvas, viewport, safe area and pointer transforms already follow one container in the Web adapter. The Web and development builds share a page and lifecycle loop. Camera fitting inside a full window only changes the world layers.

## Decisions

Use CSS to contain the existing game element using the ratio of `viewSize`. Native CSS sizing plus the existing ResizeObserver and canvas coordinate mapping handle window changes. A second renderer, layout dependency, resampling pass or per-game pointer conversion would introduce a separate source of dimensions.

Use one media query for the rotation prompt and a scoped Web platform suspension. Combine it with document visibility before publishing lifecycle transitions. Stop input, cancel any held controls and restart the clock through the existing loop. Touch-primary devices get the prompt. A desktop can keep a wide canvas in a tall window. The loading screen must keep displaying actionable failures.

The generated interactive pages own this behavior. Headless tests and scripted browser replay retain their requested pixel dimensions. Host orientation remains the native mini-game setting.

## Risks and verification

Check pointer origin in black bars, high-density screens, touch cancellation, repeated rotation during play, simultaneous tab hiding and rotation, and reload of a project without the setting. Reverting the project option restores the default surface.
