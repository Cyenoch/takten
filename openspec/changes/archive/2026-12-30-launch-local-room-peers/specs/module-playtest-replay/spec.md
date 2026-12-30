# Spec Delta

## ADDED Requirements

### Requirement: Independent local players in one authoritative room

A paired playtest SHALL use two real game instances with distinct authenticated sessions, input streams and committed seats on one room incarnation. The developer SHALL see each label, seat, protocol and readiness outside the game. An assignment or protocol mismatch SHALL fail the pair explicitly.

#### Scenario: Control A and B in turn

- **WHEN** a developer starts the pair in one browser profile, moves A, transfers focus while holding a trigger and moves B
- **THEN** the two views have different authenticated subjects and seats, only the focused actor receives its new input and A releases held actions
- **AND** both views show the same room and selected protocol and report playing only after their respective baselines and start mappings

#### Scenario: Fail to acquire the second identity

- **WHEN** the second login fails, reuses the first subject or lands in another room
- **THEN** the pair reports the affected peer and stage, cannot claim two ready players and releases partial resources

### Requirement: Local peer recovery and observation rights

One local participant SHALL be able to disconnect and resume under its original identity while the other continues. Recovery SHALL use ordinary ticket and baseline processing. Remote and synchronized inspection SHALL enforce existing read-only authority on every control path.

#### Scenario: Recover B during a live duel

- **WHEN** B's real connection closes during play and B resumes within grace while A continues moving
- **THEN** A's seat and progress persist, B sees reconnecting and returns to the original actor and current state through a new connection
- **AND** B's previous held actions and delayed close callback have no effect on the resumed seat

#### Scenario: Observe a live or historical room

- **WHEN** an observer requests takeover, changes a live input, disconnects a participant or tries to write a historical result
- **THEN** each action is refused with a reason, read-only observation remains available and the recorded and live room authority is preserved

### Requirement: Development identity isolation from delivered games

The paired launch SHALL keep signing keys in server processes and isolate peer credentials from other views, diagnostics and stored evidence. Only local development SHALL expose the paired page and its controls.

#### Scenario: Inspect output and packaged clients

- **WHEN** the developer captures launch output, a failed admission, a report and release bundles for Web, WeChat and Douyin
- **THEN** URLs, status, logs and reports disclose no signing keys, tokens or ticket headers and all releases exclude paired controls and loopback routing
