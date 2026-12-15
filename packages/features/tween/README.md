# `@takten/tween`

Deterministic tweens on component fields, and the engine's easing functions.

```ts
const Explode = defineTweenAction("explode", (world, target) => spawnBlast(world, target));

const app =
  yield *
  buildApp(
    createApp()
      .use(transformPlugin)
      .use(tweenPlugin({ targets: [Transform2D, Sprite], actions: [Explode] })),
  );

tween(app, door, Transform2D, "y", { to: 80, duration: 0.5, ease: "backOut" });
tween(app, saw, Transform2D, "x", {
  by: 200,
  duration: 2,
  ease: "sineInOut",
  repeat: -1,
  yoyo: true,
});
tween(app, egg, Sprite, "tint", { to: 0xff4040, duration: 0.2, color: true });
tween(app, door, Transform2D, "rotation", { to: -3, duration: 0.3, angle: true }); // the shorter way
tweenFields(app, boss, Transform2D, { to: { scaleX: 1.2, scaleY: 0.8 }, duration: 0.2 });

const patrol = sequence(
  app,
  [
    tween(app, boss, Transform2D, "x", { by: 100, duration: 1 }),
    tweenWait(app, 0.5),
    tweenCall(app, boss, Explode),
  ],
  { repeat: -1, owner: boss }, // ends with the boss
);

// Each enemy pops in 0.1 s after the one before; the whole wave waits 0.5 s first.
const wave = parallel(
  app,
  enemies.map((e) => tween(app, e, Sprite, "alpha", { from: 0, to: 1, duration: 0.3 })),
  { stagger: 0.1, delay: 0.5 },
);

setTweenSpeed(app.world, patrol, 2);
pauseTween(app.world, patrol);
resumeTween(app.world, patrol);
restartTween(app, patrol);
app.world.commands.destroy(patrol); // cancels it and everything in it
```

- `targets` are the components that may be tweened, and `actions` the functions: a snapshot stores their number, so the lists are fixed when the app is built.
- `parallel(..., { stagger })` starts member `k` at `k * stagger` seconds of the group's time into every round, then its own delay runs. A group's `delay` waits once before its first round, and again whenever a group around it starts a new round.
- Durations become whole steps when the tween is created: one second at 60 steps per second is exactly 60 steps.
- A new tween replaces the older ones on the same field as soon as it starts moving, also those of sequences and loops. They are cancelled without `TweenFinished`. `overwrite: "keep"` leaves them running, and the newest one that moves writes. Members of one timeline never cancel each other: of two that move at once, the later member writes last. In a step, the newest timeline plays first.
- A tween is cancelled with its target and a group with its `owner`, also while it is paused or not reached yet. A sequence skips a member that is gone and does not wait for its time. A group without members is cancelled. None of this sends `TweenFinished`.
- Actions run inside the step and are simulation code: change the World and nothing else. One may cancel, pause or restart the sequence that runs it: then nothing else of that sequence plays in this step.
- `TweenFinished` and `TweenLooped` are sent in `update`. Systems `peek` them later in the same step; presentation uses `app.onceEvent`.
- Presentation code can call `easings.backOut(t)` directly.
- Curves (`[{ t, v, ease }]`) and gradients (`[{ t, color }]`) can be files that several packages share: particle effects and `Line2D` name them by path. `@takten/tween/authoring` exports `curveKind` (`.curve.json`) and `gradientKind` (`.gradient.json`) for the project's `dataKinds`.
- `springStep(state, goal, { frequency, damping }, dt)` moves a `{ value, velocity }` on a spring: for values whose goal changes on the way. It is exact at any step length and deterministic.
- `tweenPlugin({ capacity: { tweens, groups } })` sets how many there can be at once. Default: 2048 tweens of 73 bytes (150 KB) and 512 groups of 29 bytes (15 KB). On top come 8 bytes for every entity of `maxEntities`, for each of the two relations. The Arena and every snapshot hold all of it, used or not.
