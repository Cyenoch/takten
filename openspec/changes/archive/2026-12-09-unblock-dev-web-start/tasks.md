## 1. Shared renderer warmup

- [x] 1.1 Measure startup warmup on the game in visible and hidden tabs.
- [x] 1.2 Replace per-poll and between-drawable timer yields on hosts with `MessageChannel`.
- [x] 1.3 Keep eager warmup in the development entry.
- [x] 1.4 Verify a web release reaches its first draw while zero-delay timers are throttled during warmup.
