# Architecture

## Runtime components

| Component     | Entry point                                   | Responsibility                                                         |
| ------------- | --------------------------------------------- | ---------------------------------------------------------------------- |
| Overlay       | `ui/main.cjs`                                 | Transparent companion, hit testing, tray, validated local commands     |
| Capture       | `ui/capture.cjs` and `ui/capture-renderer.js` | User-approved display stream, frame scaling, authenticated HTTP bridge |
| Worker        | `src/worker.ts`                               | Registers activities and polls the Temporal task queue                 |
| Workflow      | `src/workflows.ts`                            | Cadence, retries, asks, state, cooldowns, continue-as-new              |
| Activities    | `src/activities.ts`                           | Local vision inference, advice, OS adapters, overlay delivery          |
| Linux adapter | `src/linux.ts`                                | X11 metadata and capture bridge client                                 |
| Telemetry     | `src/telemetry.ts`                            | Reconstructed metric-only telemetry events                             |

## Observation lifecycle

1. Read window metadata. Wayland uses a generic label because native application titles are unavailable through a universal interface.
2. Sample vision when the window key changes, 45 seconds elapse, or an ask is pending.
3. Fetch a JPEG from the active sharing session, at most 1280 pixels on its longest edge. Capture and inference stay in one activity so bytes do not enter workflow history.
4. Validate the local model's structured response before adding an observation.
5. Prune current observations to 30 minutes. Evaluate a repeated error, the local hour, or an explicit user question.
6. Deliver a message if allowed by the workflow cooldown; the UI applies its own cooldown.
7. Continue-as-new after an hour or when Temporal recommends it, carrying pending asks and current state.

Activity work adds to the nominal five-second tick interval. Retries are bounded within each activity, while the surrounding workflow continues after failures. Forced messages can repeat after a retry because delivery is at least once.

## Why Temporal?

Temporal backs `glanceLoop` (`src/workflows.ts`) so a long-running desktop companion can survive crashes, handle interactive questions, and retry flaky local model calls without building custom state persistence or job queues.

### `continueAsNew` vs. an infinite loop

Temporal persists an append-only event history for every workflow execution (timers, signal deliveries, and activity schedules/results) so it can deterministically replay state after a worker restart. An unbounded `for (;;)` loop would grow that history forever until it hits Temporal's event history size limits and slows replay.

Instead, `glanceLoop` prunes `state.observations` to the 30-minute sliding window (`memoryMs`) on every tick and calls `continueAsNew<typeof glanceLoop>` once `continueAfterMs` (default 60 minutes via `CONTINUE_AFTER_MINUTES`) elapses or `workflowInfo().continueAsNewSuggested` is set. This rolls execution into a fresh workflow run with a clean history while carrying over `settings`, pruned observations, pending asks, cooldown timestamps, and an incremented `generation`.

### Signal handlers for `askGhost`

`glanceLoop` registers `setHandler(askSignal, ...)` for `askGhost` (alongside `statusQuery` for `status`) and sleeps between five-second ticks using:

```ts
await condition(() => state.lastError === null && state.pending.length > 0, settings.tickMs);
```

Running `npm run ask -- "..."` (`src/start.ts`) sends an `askGhost` signal directly into the running workflow, queuing the prompt in `state.pending` (capped at 20 items and 2,000 characters each) and waking `condition(...)` immediately when healthy—no polling endpoint or external message broker required. When `state.lastError` is non-null, `condition` waits the full `tickMs` backoff before retrying even if a question is queued.

### Activity retries with exponential backoff

Local capture and Ollama calls (`observe`, `decide`, and `showInterruption` in `src/activities.ts`) can fail transiently while Ollama loads a model, hits its 30-second request timeout, returns malformed JSON (`validateVision`), or waits on the capture bridge or overlay. `proxyActivities` in `src/workflows.ts` wraps activities with `startToCloseTimeout: '90 seconds'` and exponential backoff:

- `initialInterval`: `'1 second'`
- `backoffCoefficient`: `2`
- `maximumInterval`: `'15 seconds'`
- `maximumAttempts`: `4`

Transient errors retry automatically (`1s → 2s → 4s`) without losing workflow state. If all four attempts fail, `glanceLoop` catches the error, records `lastError`, backs off for `tickMs`, and keeps running instead of terminating the loop.

### Why not `setInterval`, `cron`, or `APScheduler`?

| Concern                        | `setInterval`                                       | `cron`                                       | `APScheduler`                                                      | Temporal (`glanceLoop`)                                                        |
| ------------------------------ | --------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| **Crash recovery & state**     | Lost on process exit unless serialized manually     | Stateless between runs; needs external DB    | Persists schedules, not multi-step execution state                 | Durable workflow state (`observations`, cooldowns, `pending`) across restarts  |
| **Real-time `askGhost` input** | Needs custom HTTP/IPC server + wake logic           | Fixed schedule only; cannot wake immediately | Interval/cron triggers; requires separate queue for ad-hoc prompts | Built-in `askGhost` signal handler wakes `condition()` immediately             |
| **Ollama retry & backoff**     | Must hand-roll backoff, timeouts, and overlap locks | No native per-step retry policy              | Job-level listener/reschedule only; Python-centric                 | Declarative `proxyActivities` exponential backoff (`1s`, `2x`, max 4 attempts) |
| **Unbounded run safety**       | Risk of overlapping ticks and memory growth         | Spawns overlapping jobs if inference stalls  | Needs misfire/coalesce tuning per job                              | Serialized single-workflow loop + `continueAsNew` hourly rollover              |

## Security and retention

The loopback capture bridge and overlay command bridge are separate. The former requires a local token; the latter accepts local message/effect commands without authentication. Neither is a same-user sandbox. See [SECURITY.md](../SECURITY.md).

Current-state pruning is not deletion of historical Temporal events. Operators control database retention and removal. Screenshots are ephemeral on Linux, while the retained macOS adapter uses temporary files with best-effort cleanup.

## Compatibility identifiers

The app is branded Wisp, but `paperclip-glance`, the `PAPERCLIP_*` environment variables, legacy service names, and preference keys remain stable. This avoids disconnecting existing installations. Changing them requires an explicit migration.
