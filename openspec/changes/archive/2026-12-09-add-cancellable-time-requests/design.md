## Decisions

`@takten/core` owns the request lifecycle. A timed request returns the same idempotent `TimeHold.release()` interface as an indefinite hold. Retain overlapping freezes separately to support individual release and continue charging elapsed freeze time against the shared budget.

`SlowMotion.ease` maps normalized recovery progress to normalized recovery progress. The callback is pure and only sampled during recovery. Use the existing real-time integration and linear default on every runtime target. This stays outside rollback state.
