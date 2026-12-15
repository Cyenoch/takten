## Decisions

`run --synctest --input-script PATH` bundles a project-relative module with the trusted headless game entry and uses its default synchronous `(app, step) => void` export in the existing rollback verifier. Live input sampling is disabled for the scripted test. Script code must produce the same input on every visit to a step.

`audit render --steps START --frames COUNT` captures consecutive frames at step indices `START` through `START + COUNT - 1`. It evaluates budgets against every sample. The single-frame result retains its existing shape. These flags are headless developer tooling and do not change shipped builds.
