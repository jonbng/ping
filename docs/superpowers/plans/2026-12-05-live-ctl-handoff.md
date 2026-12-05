# Live audio over /ctl — handoff notes for the Workers/DO port

2026-12-05 · from the call-latency work · for the DO migration agent.
The [workers design](../specs/2026-12-05-workers-relay-design.md) and [implementation plan](2026-12-05-workers-relay.md) already describe the broad shape (`hello` caps, `txRoll`, `PairDO.append → UserDO(to).ctlBytes`, `streamEnd`); this note covers what they don't say, plus the invariants the port must not lose.

## What shipped where (hashes as of 2026-12-05; find by message if rebased)

- `05cc4bc` presence `sendBytes`/`canStream`, protocol `incoming.stream` + `streamEnd`
- `616b44b` the relay routing (stream numbers, frame forwarding, cold fallback, rolled /tx starts, `steadyFrameAt`)
- `0c32868` `hello {caps:{txRoll}}` on /ctl open
- `45e1544` the Android side — read for protocol empathy only; **no app change is needed for cutover**, that invariant is already preserved in both directions (below)

## Invariants the DO port must keep

1. **Ordering:** `incoming` → frames → `streamEnd` all traverse the receiver's UserDO on its one ctl socket, in order. `streamEnd` must not take a different RPC path than the frames it closes.
2. **Stream numbers are assigned inside `UserDO(to)`** — a monotonic per-device counter, no relay-global state (that scoping was deliberate: the pair path needs zero cross-object coordination). **Persist the counter across DO eviction/restart** (storage, or serialized with the socket attachment): a fresh DO resetting to 1 could reuse a number the phone still has registered as a live stream.
3. **Rolled /tx sockets:** the socket's idle timer arms only while a message is in flight, never between utterances (endTx clears it). A dead rolled socket is the client's problem — it detects it via its own pings and connects fresh for the next utterance. §6.1 of the design ("one socket per press") predates this: it is now one socket per call, state reset on each `start`.
4. **hello on every (re)connect,** not just the first ctl open — the phone keeps `RelayCaps.txRoll` process-wide and treats absence as "old relay".

## Compat matrix (the anti-goal: a cutover that requires an app update)

| | old relay (frozen VPS) | new relay (Workers) |
|---|---|---|
| old app | status quo | `here` without `streams` → `/rx` replay, untouched |
| new app | no `hello` → no rolling; `incoming` without `stream` → `/rx` | `here {streams:true}` → frames over /ctl |

`here {streams:true}` is safe against any relay (unknown fields are ignored), so the phone always sends it.

## The steady mid-sentence measurement — port it, don't drop it

It is how the §10 latency bars get judged, and the direct "no buildup over a 20-minute call" check:

- PairDO timestamps the **100th appended frame's arrival** of a live stream (`steadyFrameAt`, counts from 1 = seq 99); TelemetryDO's `ServerMarks` carries it.
- The phone reports when that frame hit the speaker (`steadyOut`, `steadySeq`) — no relay change needed for that half.
- `MetricsBook` flushes a live entry on the **receiver's report alone** (`pushVia === "live"`), because latched utterances post no per-utterance sender report of their own; the sender half comes from the phone's per-utterance marks (press/mic carried over).
- `benchStats` summarizes `steadyTotal/steadyNet/steadyPlay`; judge the bars on `steadyTotal`, not `total` alone. Without sender marks only `steadyPlay` is honest (the line says so).

## Test port checklist (build-order step 5 gate)

`server/test/live.server.test.ts`, the `describe("live audio over /ctl (streams)")` block — six tests:

1. frames + `streamEnd` on the receiver's ctl, no /rx opened; `hello` caps on open
2. one send socket rolled through a call's utterances, each its own stream number; both utterances kept
3. a receiver that never said `streams` → `incoming` without one → `/rx` replay as before
4. the receiver's ctl dying mid-stream → cold fallback, replay from frame 0 (what was heard live repeats — by design)
5. stream numbers are per receiver (a third friend starts again at 1)
6. the steady sample frame is timestamped end-to-end (`/metrics/recent` shows `steadyPlay`)

## Verification still owed (nothing here was tested on a live phone, by instruction)

The 100–200 ms first-word / 150–250 ms steady expectation is code-level. The first real calls settle it from logs: `steady Nms (net a · play b)` in `[latency]` lines, `liveTargetMs`/`underruns`/`droppedSilent` in receiver marks, `steadyTotal` medians in bench output. If steady runs high on real Wi-Fi, tune `CallRx.PREROLL_MS` (60) and `TARGET_MS` (160) — the JitterBuffer target already adapts within 100–320 ms.

Also: the async-stores refactor in flight touches `server/src/server.ts`, which carries the /ctl routing — **re-run `bun test` when it lands** (the suite covers everything above).
