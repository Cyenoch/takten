## 1. Implementation

- [x] 1.1 Add `delay` and `wait` fields to `TweenGroup` and consume `wait` in `TweenPlayer.advanceGroup`; refill it in `reset`
- [x] 1.2 Add `stagger` and `elapsed` fields; start member k in `playRound` once the round's elapsed group time reaches k * stagger
- [x] 1.2a Store each member's place (`slot` on `Tween` and `TweenGroup`) when the group is created, and stagger by it
- [x] 1.3 Add `TweenGroupOptions.delay` and `ParallelOptions.stagger`, both validated as seconds >= 0
- [x] 1.4 Document stagger and group delay in the tween README

## 2. Verification

- [x] 2.1 Test: staggered parallel group starts member k after k * stagger and finishes with the last member
- [x] 2.2 Test: group delay waits once before the first round, also for a staggered group member
- [x] 2.3 Test: stagger spacing is in group time for members of unequal speed and repeats every round
- [x] 2.3a Test: a member destroyed during the stagger leaves the later members' finish steps unchanged
- [x] 2.4 Test: restoring mid-stagger replays identical state hashes
- [x] 2.5 Test: negative stagger is rejected with its name
