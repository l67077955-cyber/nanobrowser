# Two TLA+ models of the parts of nanobrowser that run concurrently

`StorageLock.tla` models the shared key/value store every extension context writes through
(`packages/storage/lib/base/base.ts`). `InstanceLifecycle.tla` models what happens when a panel asks
for a task to start (`chrome-extension/src/background/index.ts`, `services/instances.ts`,
`agent/executor.ts`). Each states the invariants the code relies on but never writes down, and
`verify.sh` model-checks them with TLC.

The result worth knowing: of the nine invariants stated here, **six are false**, each with a short
counterexample; a seventh, `NoLostUpdate`, holds with Web Locks and is false on the fallback path;
and the other two hold for every bound that was checked.

## Run it

```sh
curl -L -o tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
./verify.sh          # the runs that finish in seconds
./verify.sh full     # adds the two two-chat runs (50 s and about 8 min)
./verify.sh bounds   # the two slowest runs; the second does not finish inside its cap
```

Needs a JDK 17 or newer. `TLA_JAR=/path/to/jar` and `TLC_WORKERS=n` override the defaults. Logs,
configs and counterexample traces land in `out/`, which is not tracked.

Every run passes `-deadlock`. Both models come to rest, and TLC's deadlock check would otherwise stop
the search there and print a depth and a state count for a graph it never finished exploring.

## What came out

`./verify.sh full` and `./verify.sh bounds` on 2026-12-06, `TLC2 Version 2026.12.06.053005 (rev: ee917f6)`,
2 workers. `HOLDS` is exhaustive for the bounds in that row and nothing more.

| run | invariant | verdict | generated / distinct | depth |
|---|---|---|---|---|
| s2-lost | `NoLostUpdate` | **HOLDS** | 113,977 / 31,846 | 19 |
| s2-critical | `CriticalSectionLocked` | **HOLDS** | 113,977 / 31,846 | 19 |
| s2-resurrect | `NoResurrection` | **VIOLATED** | 14,512 / 5,095 | 11 |
| s2-coherent | `CacheCoherent` | **VIOLATED** | 4,454 / 1,794 | 9 |
| s2-nolocks | `NoLostUpdate` | **VIOLATED** | 2,603 / 1,248 | 7 |
| s3-lost | `NoLostUpdate` | **HOLDS** | 58,102 / 13,682 | 16 |
| s3-critical | `CriticalSectionLocked` | **HOLDS** | 58,102 / 13,682 | 16 |
| l1-running | `MaxRunningHeld` | **HOLDS** | 83,037 / 18,728 | 19 |
| l1-loop | `OneLoopPerExecutor` | **VIOLATED** | 36 / 25 | 5 |
| l1-agent | `OneAgentPerChat` | **VIOLATED** | 27 / 22 | 5 |
| l1-pages | `NoLeakedPages` | **VIOLATED** | 466 / 250 | 7 |
| l1-steps | `StepsBounded` | **VIOLATED** | 781 / 406 | 8 |
| l2-agent | `OneAgentPerChat` | **VIOLATED** | 54 / 40 | 5 |
| l2-pages | `NoLeakedPages` | **VIOLATED** | 808 / 445 | 7 |

The two `full` rows took 50 s and 7 min 50 s. They were first produced with another build of the same
tools (`rev: 66b3f62`) and came out identical with this one.

| run | invariant | verdict | generated / distinct | depth |
|---|---|---|---|---|
| l2-running-e1s1 | `MaxRunningHeld` | **HOLDS** | 6,342,453 / 921,244 | 25 |
| l2-running-e1s2 | `MaxRunningHeld` | **HOLDS** | 56,030,725 / 7,751,400 | 29 |

The two `bounds` runs are the slow ones. `s3-lost-2tok` finishes, in 57 s here; earlier the same day,
with other work loading the machine, it stopped at 623k distinct states and depth 16 when its 900 s
cap hit, and one attempt was killed by the OS first. `l2-running-e2s1` does not finish inside its cap,
so nothing is known about it either way.

| run | invariant | verdict | generated / distinct | depth |
|---|---|---|---|---|
| s3-lost-2tok | `NoLostUpdate` | **HOLDS** | 4,683,340 / 959,045 | 23 |
| l2-running-e2s1 | `MaxRunningHeld` | **UNVERIFIED** (900 s cap) | 75,085,211 / 11,691,267 (incomplete) | 24 (incomplete) |

A violation's depth and state count move between runs with `-workers 2`, because the search stops at the
first counterexample it finds: an earlier run the same day gave `l1-pages` 373 / 207 at depth 8 and
`s2-resurrect` 17,486 / 6,078, where this one gives 466 / 250 at depth 7 and 14,512 / 5,095. The
verdicts and state counts of the runs that complete do not move.

## The storage lock

Model of `createStorage()`. A function update takes a Web Lock and re-reads the value inside it; a
plain value does not take the lock at all (`base.ts:118-121`); the initial `get()` resolves whenever
it resolves and overwrites the cache with no version check (`base.ts:136-140`); `liveUpdate` contexts
take `chrome.storage.onChanged` values as they arrive.

**Holds.** `NoLostUpdate` — a completed update is still in the store unless a whole-value overwrite
was asked for after it, or was already in flight when it was invoked. `CriticalSectionLocked` — a
context inside the critical section holds the lock. Both hold for two contexts and two tokens and for
three contexts with one token; `NoLostUpdate` also holds for three contexts with two tokens.

**`NoResurrection` is false.** A whole-value overwrite does not take the lock, so an update that is
inside the critical section when the overwrite lands writes back the value it read *before* it. The
shortest counterexample: `c1` adds `t1`; `c1` starts a clear; `c2` takes the lock and reads `{t1}`;
`c1`'s clear lands and wipes `t1`; `c2` writes `{t1, t2}` — `t1` is back. `clearAllSessions`
(`chat/history.ts:85-92`) writes plain values, so this is the path it takes.

**`CacheCoherent` is false.** When nothing is in flight and every change has been delivered, a live
context's cache need not equal what is stored. The counterexample is the initial read: `c1` writes
`t1`, both contexts get the `onChanged` event, and then `c2`'s initial `get()` — issued before the
write — resolves with the older value and puts it in the cache.

**`NoLostUpdate` is false on the fallback path.** With one context lacking Web Locks, its second
update is applied to a cache that the late initial read has just reset, and the first update is gone
from the store.

## The agent lifecycle

Model of `startForPanel` and the `new_task` / `follow_up_task` handlers. Two starts may be in flight
for one chat; a start may reuse the executor it finds or build a new one; a `prepare` may fail; an
executor that was replaced keeps running until it ends, and its terminal event is dropped.

**Holds.** `MaxRunningHeld` — never more chats running than `MAX_RUNNING` — for one chat, and for
two chats with one executor version (both `full` rows). Note what it does *not* say: with two chats
and two executor versions the search does not finish, so nothing is proved there.

**`OneLoopPerExecutor` and `OneAgentPerChat` are false.** `follow_up_task` refuses only when the chat
is not already active (`index.ts:308`) and `execute()` sets `this.running` without ever checking it
(`executor.ts:440-450`), so a second start for an active chat runs a second loop on the same
executor. Two loops then drive one `BrowserContext` and one step counter.

**`NoLeakedPages` is false.** When an executor that was replaced ends, its terminal event finds it is
no longer the instance's executor and returns without `cleanup()`, so the pages it attached stay
attached.

**`StepsBounded` is false.** `execute()` resets `context.nSteps` (`executor.ts:444`), but two loops
on one chat increment that one counter, so it passes `maxSteps` while both are running — the number
the panel and the prompt show the user.

## The bounds, and what is not covered

- **Storage:** `Contexts` 2-3, `Tokens` 1-2, `MaxClears` 1 (whole-value overwrites), `Loops` of the
  lock queue unbounded but finite. Searched to the end: two contexts with two tokens (all four
  invariants), three contexts with one token (`NoLostUpdate`, `CriticalSectionLocked`) and three
  contexts with two tokens (`NoLostUpdate`). Not tried: two contexts with one token,
  `CriticalSectionLocked` with three contexts and two tokens, more contexts or tokens, and more than
  one whole-value overwrite.
- **Lifecycle:** `Tasks` 1-2, `MaxExec` 1-2 executor versions per chat, `MaxSettings` 1, `MaxSteps` 2,
  two loops per chat. Two chats with two executor versions does not finish inside a 900 s cap: it was
  at 11.7 M distinct states and depth 24 with 1.8 M states still queued.
- **Not modelled at all:** the in-page `buildDomTree` walk, IndexedDB and `chrome.storage` failure and
  quota behaviour, the abort timer in `cancel()`, and anything about the *content* of a step.

## How far to trust this

A model is an abstraction, and each module header lists the decisions that keep it from producing
false positives — for example that `update(fn, value)` and the `chrome.storage.set` that follows it
cannot be split by another task. A counterexample is a real interleaving of the model; whether the
code can produce it depends on those decisions, which is why they are written down next to the
transitions.

The line numbers in the module headers were taken from the working tree on 2026-12-06, which carried
uncommitted changes, so they can be a few lines off in the committed tree.
