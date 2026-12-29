# Tasks

## 1. Host capabilities

- [x] 1.1 Expose optional key snapshots and known value ceilings on platform storage. Check the adapters against their host contracts, including enumeration failures.

## 2. Profile transactions

- [x] 2.1 Prepare encoded batches, recover unused reservations and scope profile deletion to owned chunks. Verify rejected batches, tight quotas, old directories and interrupted cleanup through store and service tests.
- [x] 2.2 Protect publication and cleanup from competing writers. Verify cancellation and resumption with independent storage handles and check both mirror outcomes.
- [x] 2.3 Preserve contiguous payloads through interrupted deletion. Verify shorter replacements through export, import and rebuild, a competing commit during key listing and zero writes for an oversized payload.

## 3. Integration

- [x] 3.1 Run the affected save and platform suites, type checks, formatting, lint and strict OpenSpec validation.
