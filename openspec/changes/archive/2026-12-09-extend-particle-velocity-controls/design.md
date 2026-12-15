# Design

The shared movement kernel integrates exponential damping and the sampled acceleration together. The incoming velocity is multiplied by `keep = exp(-damping * dt)` for the new velocity and by `travel = (1 - keep) / damping` for displacement. Acceleration contributes `acceleration * travel` to the new velocity and `acceleration * (dt - travel) / damping` to displacement. The zero-damping limits are `dt` and `dt² / 2` for the acceleration terms. Forces and damping use their sampled values for each step. The damping parameter uses the existing seed-derived sample and lifetime curve, with nonpositive values having no effect in exponential mode. The default linear path uses the existing constant deceleration calculation.

The editor clears the coefficient when switching modes because the modes use different units. Both changes form one undo step. Coefficient edits retain their damping units in history.

A burst passes the axis factors as scalars to its kernel. A local effect scales the emitter-local launch vector. A world effect scales the launch vector after applying the placement transform and before adding any inherited velocity. The axis factors affect launch only. Both options reuse the kernel's existing random samples, with no new per-particle or per-tick allocations.
