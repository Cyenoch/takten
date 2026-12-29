# Tasks

## 1. Immediate scene allocation

- [x] 1.1 Add the ECS blueprint capacity check and call it before scene allocation. Reproduce a two-part spawn with one slot left and verify snapshot bytes, restore count, existing IDs and the next allocation. Cover retired slots and pending commands.
- [x] 1.2 Check sparse row demand against the registered stores. Verify exact fits, an overridden limit, listener silence on failure and a successful retry after freeing rows. Document the scope of both checks.

## 2. Integration

- [x] 2.1 Run ECS and scene regressions, exercise scene switching at capacity, and validate the change with strict OpenSpec checks, formatting, lint and targeted type checks.
