---
name: rate-limit-window
description: "Check the per-client sliding request limit when changing RateLimiter.isAllowed, its clock source, timestamp compaction, or stale-entry cleanup."
---

# Verify the per-client sliding request limit

Use this skill when changing `RateLimiter.isAllowed()` in `src/rate_limiter.ts`, especially its clock source, freshness cutoff, binary search, timestamp compaction, or cleanup path.

## Property and harm

A client may make at most `RATE_LIMIT_REQUESTS` successful requests per sliding minute. A wall clock correction used to let a client bypass this limit. The limiter now uses `performance.now()` to measure elapsed time.

## Verification

In the [development container](../../../DEVELOPMENT.md), run TLC and the handler check from the repository root.

```sh
java -cp /opt/tla2tools.jar tlc2.TLC .agents/skills/rate-limit-window/RateLimitWindow.tla
deno run --frozen --allow-write .agents/skills/rate-limit-window/reproduce-clock-rollback.ts
```

Expect no invariant violations. The handler check replays the clock changes from [issue #201](https://github.com/jonbaldie/queue/issues/201). With a limit of three, the first three requests should return 200 and the fourth should return 429. If TLC reports a violation, compare its sequence of requests with the real handler before changing the model.

## Model boundary

The model checks up to six requests for one client. Each request advances elapsed time by ten seconds. The wall clock can take any of four readings at each request. The limiter stores elapsed timestamps and counts entries newer than the cutoff. The model records wall times to replay a trace.

The handler check changes `Date.now()` while the real monotonic clock runs. The model does not cover concurrent clients, periodic cleanup, key eviction, or requests beyond the first minute.

**Coverage record:** `src/rate_limiter.ts` and `createHandler()` in `src/handler.ts`.

**Sync commit:** `e4ff958be5aae4b24ab615800a6cb00ae30b6522`.

Before advancing the sync commit, compare the model with the limiter and rerun both checks.
