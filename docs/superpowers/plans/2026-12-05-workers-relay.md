# Workers Relay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the relay from the Oracle VPS to Cloudflare Workers — WebSockets terminate at the nearest PoP, state lives in Durable Objects, data in D1/R2 — without changing the wire protocol, keeping the VPS relay runnable (and its `bun test` suite green) the whole way, and passing the §7/§9 trial bars side-by-side against the VPS before DNS cutover.

**Architecture:** One codebase, two shells. The portable modules keep their unit tests under `bun test`; the four D1-backed stores get async interfaces with a synchronous Bun implementation, so the VPS relay runs the refactored code unchanged until it retires. The Workers shell adds a stateless edge router plus three Durable Object families (`UserDO`, `PairDO`, `TelemetryDO`) with hibernating sockets and alarm-backed timers; the Bun shell (`server.ts`) stays as the reference implementation whose semantics the DOs must reproduce.

**Tech Stack:** Bun + TypeScript (relay core, `bun test`), Wrangler + `@cloudflare/vitest-pool-workers` (Workers shell, real workerd + miniflare bindings), D1 (SQLite), R2 (WAV/JPEG/telemetry), Durable Objects with the hibernation + alarm APIs.

**Spec:** [docs/superpowers/specs/2026-12-05-workers-relay-design.md](../specs/2026-12-05-workers-relay-design.md) (builds on the [v0 design](../specs/2026-11-30-talkie-v0-design.md) and [live talk](../specs/2026-12-01-live-talk-design.md))

## Global Constraints

- Work on the branch `workers-relay`, never `main`: pushing `main` with `server/` changes auto-deploys the VPS relay. Deploys happen only at checkpoints, with the user's OK.
- The wire protocol does not change (spec §2). The only additive exception, and only when the Android module is updated anyway: `?from=` on `/rx`.
- Every commit on this branch leaves `bun test` green and the VPS relay deployable.
- `bun test` after every task; `bunx tsc --noEmit` when types changed; the vitest-pool-workers suite once it exists (Task 8 onward).
- Fresh start (decided 2026-12-05): no VPS data migration. The VPS relay stays frozen as the rollback target for two weeks after cutover.
- The acceptance gate for cutover is the §7 trial protocol (20 trials per receiver state, ≥19/20, "one" always heard) and the live-talk §9 bars, run side-by-side against the VPS relay the same day, with a results table appended to the spec.
- New dev dependencies only where the Workers shell needs them: `wrangler`, `@cloudflare/vitest-pool-workers` (dev only, in `server/package.json`). No new runtime dependencies; `jose` stays.

## Review Focus

1. **Frames that arrive while a `start` is still awaiting D1** (friendship check, speech context) must never be dropped: the tx socket stashes raw frames from the moment `start` parses until the stream is open, then replays them in seq order through the same ingest path. Covers both a fresh socket and a rolled one (`txRoll`). Task 3.
2. **`maybeFinish` double-summarize:** with `readyToFinish` async, two callers (the last utterance's save and the stretch close) can interleave. Per-stretch serialized promise chain, and the finish claim stays. Task 3.
3. **Timers must survive eviction** once they live in DOs: every in-memory timer mirrored by a DO alarm (tx idle, connect 30 s, end-ack 5 s, missed grace 30 s, presence 10 s, live grace 5 s, sweeps). The vitest suite kills DOs mid-flight and asserts the queue still fires. Tasks 5–8.
4. **Old-build `/rx` resolution needs the D1 row before the wake goes out:** PairDO awaits the `messages` insert before it enqueues (spec §8). Tested with a no-`?from=` `/rx` in the integration suite. Task 7.
5. **The press→ear path stays D1/R2/OpenAI-free:** if those bindings fail, live delivery still works. Integration test: drop the D1 binding's answers and send a message anyway. Task 8.

---

### Task 1: Portable primitives (sync shims)

**Files:**
- Create: `server/src/base64.ts`, `server/src/hash.ts`
- Test: `server/test/base64.test.ts`, `server/test/hash.test.ts`
- Modify: `server/src/realtime.ts` (Buffer → helper), `server/src/history.ts` (levels), `server/src/users.ts` (token), `server/src/server.ts` (`timingSafeEqual` → `constantTimeEqual`)

**Interfaces:**
- Produces: `bytesToBase64(b: Uint8Array): string` and `bytesToBase64Url(b: Uint8Array): string` (chunked, safe for KB-size inputs); `sha256Hex(text: string): Promise<string>` (WebCrypto, works in Bun and workerd); `constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean` (length check first, then XOR over the max length).

- [x] **Step 1: Write the failing tests** — base64 round-trips vs `Buffer.from(x, "base64")` for a 4 KB input, base64url alphabet (`-`/`_`, no `=`); `sha256Hex("abc")` equals the known digest; `constantTimeEqual` true for equal, false for length or byte mismatch.
- [x] **Step 2: Run** `cd server && bun test` → the two new files FAIL (modules missing), everything else PASSES.
- [x] **Step 3: Implement** the helpers and swap the four call sites. `sha256Hex` is not wired anywhere yet (it lands in Task 3 with the async stores).
- [x] **Step 4: Run** `cd server && bun test` → all PASS. `bunx tsc --noEmit` clean.
- [x] **Step 5: Commit** `refactor(server): portable base64 + constant-time compare, no Buffer/node:crypto` — done as `c9ebf19`.

### Task 2: Async store interfaces + the Bun implementations (one atomic change)

This cannot land in pieces: the moment the stores return Promises, every call site (`server.ts`, `api.ts`, `index.ts`) and the unit tests that call stores directly move in the same commit.

**Files:**
- Modify: `server/src/users.ts` (interface `UserStore` + class `BunUserStore`; `hashToken` → `sha256Hex`), `server/src/history.ts` (interface `MessageLog` + `BunMessageLog`), `server/src/live.ts` (interface `LiveLog` + `BunLiveLog`; `LiveState` untouched), `server/src/registry.ts` (interface `Registry` + `BunRegistry`), `server/src/transcribe.ts` (`context` may return a Promise; `save` may return one and is awaited, with the no-transcriber path fire-and-forget + logged), `server/src/server.ts` (awaits, the tx frame stash, serialized `maybeFinish`, async `presence.onChange` fan-out), `server/src/api.ts` (awaits), `server/src/index.ts` (constructs the `Bun*` classes)
- Test: `users.test.ts`, `history.test.ts`, `live.test.ts`, `push.test.ts`, `photos.test.ts` (class renames + awaits), `server.test.ts`, `live.server.test.ts` (`boot` becomes async; awaits on direct store calls)

**Interfaces (the shape both shells share):**
- `UserStore`: `create/byToken/byId/byCode/update/addFriendship/areFriends/friendsOf` → all `Promise`, `toPublic` stays sync.
- `MessageLog`: `started/get/ended/audioPath/photoPath/attachPhoto/page/markHeard/markMissed/setTranscript/pendingTranscripts/unheardFrom` → all `Promise`.
- `LiveLog`: `open(a,b,startedAt): string` returns the id synchronously (implementations may queue the insert; the Bun one writes it immediately) so `LiveState.onOpened` stays sync; everything else (`close/addUtterance/utteranceParties/utterancePath/setUtterance/pendingUtterances/closeAbandoned/readyToFinish/pendingStretches/finish/get/page`) → `Promise`.
- `Registry`: `upsert/remove/get` → `Promise`.
- `server.ts` tx data gains `stashing?: Uint8Array[]` (capped, ~250 frames) for Review Focus 1; `maybeFinish` becomes a per-stretch serialized chain (Review Focus 2).

- [x] **Step 1: Update the store unit tests** to the new names and `await` every call. Run → FAIL (classes not renamed yet).
- [x] **Step 2: Implement** the interfaces, `Bun*` classes (async signatures over the same sync sqlite bodies; `hashToken` via `sha256Hex`), `transcribe.ts` option types.
- [x] **Step 3: Update `server.ts`/`api.ts`/`index.ts`** call sites per the review focus (stash, serialized finish, fire-and-forget flows wrapped in `void …catch(log)`), then the two integration test boots.
- [x] **Step 4: Run** `cd server && bun test` → all PASS (211), `bunx tsc --noEmit` clean, hand-boot smoke (`PING_SECRET=dev bun src/index.ts`) healthy. Absorbed the concurrent live-over-/ctl work (`45e1544`: hello caps, `txRoll`, steady marks, ElevenLabs scribe_v3_live) and re-ran the suite against it, per the [live-ctl handoff](2026-12-05-live-ctl-handoff.md) — the six `describe("live audio over /ctl (streams)")` tests pass, stash included (a rolled start's awaits are exactly the frame-race case). `startRelay` became async (it awaits its startup requeues) so the old invariant holds: once it resolves, every requeued job is already in its queue.
- [x] **Step 5: Commit** `refactor(server): async store interfaces, one codebase for the Bun and Workers shells` — done as `86654b9`

### Task 3: Workers scaffold

**Files:**
- Create: `server/workers/wrangler.toml` (name, compat date, `nodejs_compat` only if the shim sweep missed something — the goal is none), `server/workers/src/index.ts` (fetch entry skeleton, `/health`, 401 gate), `server/workers/migrations/0001-schema.sql` (users/friendships/messages/live_* + `registry`), `.github/workflows/deploy-workers.yml` (test + `wrangler deploy`, manual dispatch only until Task 8)
- Modify: `server/package.json` (devDeps: `wrangler`, `@cloudflare/vitest-pool-workers`; script `test:workers`), `server/workers/test/` harness with one smoke test (real workerd responds to `/health` with 401 without the secret)

**Interfaces:**
- Produces: `Env` with `USER_DO`/`PAIR_DO`/`TELEMETRY_DO` namespaces, `DB` (D1), `AUDIO` + `TELEMETRY` (R2), `PING_SECRET` + `OPENAI_API_KEY` + `ELEVENLABS_API_KEY` + `DEEPINFRA_API_KEY` + `FCM_SERVICE_ACCOUNT` (secrets), `PUBLIC_RELAY_URL`/`TRANSCRIBE_LANGUAGES` (vars). D1 schema is byte-identical to `db.ts` plus `registry`.

Notes from the build: the CF vitest package was renamed mid-2026 — `@cloudflare/vitest-pool-workers` is deprecated for **`@cloudflare/vitest-plugin`** (`cloudflareTest` plugin + `SELF`/`env` from `cloudflare:test`, which also exposes `runDurableObjectAlarm` and `evictDurableObject` — exactly what Review Focus 3's restart tests need). DO classes are stubbed from day one so bindings and the `new_sqlite_classes` migration are stable; `bun test ./test` is explicit so Bun's runner never picks up the workerd-only suite.

- [x] Write the smoke test → FAIL (no worker, no deps) → scaffold → `bun run test:workers` PASS (3 tests, real workerd, 0.7 s)
- [ ] Commit `feat(workers): scaffold, D1 schema, CI deploy (manual)`

### Task 4: D1/R2 stores

**Files:** Create `server/workers/src/stores/d1Users.ts`, `d1Messages.ts`, `d1Live.ts`, `d1Registry.ts` — each `implements` the Task 2 interface over D1 (`prepare/bind/all`), audio/photo bytes in R2 (`audio/<msgId>.wav|jpg`, utterances at `audio/live/<id>.wav`). Test: each store exercised against miniflare's D1 + R2 bindings, including `open()` returning an id before the insert lands.

Notes from the build: importing the shared interfaces dragged the Bun-flavored implementations into the workers typecheck, so the split the design implied became literal — `users.ts`/`history.ts`/`live.ts`/`registry.ts` are now pure interfaces (+ `AlreadyFriendsError`, `LiveState`, `transcriptText`), and the Bun implementations moved to `users.bun.ts`/`history.bun.ts`/`liveLog.bun.ts`/`registry.bun.ts`. Both shells import the same pure files; only the Bun shell sees the `.bun.ts` ones. Migrations are read Node-side (`readD1Migrations`) and applied in the worker by `test/apply.ts` (`applyD1Migrations`); `reset()` + re-apply in `beforeEach` gives each test the fresh database the Bun tests get from `:memory:`. `D1LiveLog` serializes every statement on an internal chain so a close can never land before its open, and reads always see prior writes.

- [x] tests → implement → `bun run test:workers` PASS (10 store tests + 3 smoke, real workerd; `bun test ./test` 211 PASS, both tscs clean)
- [ ] Commit `feat(workers): D1/R2 store implementations`

### Task 5: Worker router

**Files:** Create `server/workers/src/router.ts` — secret gate (`constantTimeEqual`), bearer→user (D1 with a small isolate LRU, 60 s), REST passthrough reusing the portable modules where possible, WS upgrade forwarding: `/tx`→`UserDO(me)`, `/ctl`+`/events`→`UserDO(me)`, `/rx/:id`→pair resolution (`?from=` or one D1 read) →`PairDO`. Test: auth 401s, upgrade routing to the right DO id, old-build `/rx` resolution.

Notes from the build: `api.ts` gained two injections so both shells run it unchanged — the event sink (`EventSink`, satisfied by the Bun shell's in-process `EventHub`, implemented in the Workers shell as an RPC shim to `RelayUser.emit`) and the asset loader (`serveAsset`, files on the VPS, R2 objects in Workers; the photo route's immutable cache header intact). Queue acks inside `/played` and the metrics sinks land with their DOs (Tasks 6/8); their store-side effects already work.

- [x] tests → implement → PASS (20 tests in real workerd; `bun test ./test` 211 PASS, both tscs clean)
- [ ] Commit `feat(workers): edge router + upgrade routing`

### Task 6: UserDO

**Files:** Create `server/workers/src/do/user.ts` — hibernating `/ctl` (tags + attachments, `hello` caps on **every** (re)connect, per the [live-ctl handoff](2026-12-05-live-ctl-handoff.md) #4) and `/events`; `Presence` with the alarm backstop; `DeliveryQueue` + missed/held bookkeeping (alarm-backed `endAckFallback`/`connectTimeout`/`missedGrace`); wake via ctl or FCM (`fcm.ts` unchanged, token cached in DO storage); the `/tx` socket (one per call, rolled starts, idle alarm + frame stash); the per-device **stream-number counter persisted across eviction** (handoff #2); `emit`/`enqueue`/`onPlayed`/`onHeld`/`setTransmitting` RPC entry points. **Ordering invariant (handoff #1):** `incoming` → frames → `streamEnd` all leave through this one object on the receiver's ctl socket, in order — a single ordered-write entry point, not racing fire-and-forget RPCs.

Notes from the build: the DO's model is rebuilt from storage + hibernating sockets on every wake (`ensure()`): the queue restores from its snapshot with timers re-armed on remaining time, presence rebuilds from socket attachments (a stale lastSeen demotes), and the tx press survives (msgId→receiver persisted, the transmitting hold persisted). One platform lesson cost a debugging round: **fire-and-forget RPCs get cancelled when the handler returns** — every one now rides `ctx.waitUntil`, router and DOs alike. Presence sinks are stable per device (Presence matches sinks by identity). The tx idle alarm truncating a live sender mid-test was the alarm *working* — the test now keeps the sender talking.

- [x] Port the relevant `server.test.ts` queue/missed/held flows → implement → PASS → `feat(workers): UserDO — presence, queue, wake, tx socket`
- [ ] Commit `feat(workers): UserDO — presence, queue, wake, tx socket`

### Task 7: PairDO

**Files:** Create `server/workers/src/do/pair.ts` — `MessageStore` in memory + local `/rx` sockets; `start` (buffer, **await the D1 insert**, then enqueue/live-forward), `append` (fan-out + live →`UserDO(to).ctlBytes` + `streamEnd` on end + the `steadyFrameAt` sample at the 100th frame, handoff §steady), `end` (persist D1+R2 via the Task 4 stores, reusing in-memory PCM for the final transcription pass), latch/live + grace alarm, receiver-left fallback; the ElevenLabs realtime session (outbound WS via `fetch` upgrade, `waitUntil` for the ≤15 s settle); batch `TranscriptionQueue`; retention sweep alarm.

Notes from the build: the pair buffers in memory like the VPS relay — an eviction mid-message loses the in-flight buffer (voice notes persist at end, the phone reconnects its /rx, the store's wait-for-start rejects it, `unknown_msg`, clean failure). `liveIncoming` now reports whether the ctl wake was sent (the fall-back signal); the sender's own presence rides the start RPC (`fromHere`, design §6.2's one-isHere rule). Live frames and `streamEnd` share one chained write path per receiver (handoff #1), and the receiver's `onKept` RPC resolves the missed-candidate notification when a message persists. Two workerd lessons earned their keep: RPC-transferred byte buffers get **copied at the boundary** (a detached buffer failed the socket write asynchronously, 1006), and the rolled start resets the socket's per-message state **synchronously** before its awaits — frames in the in-flight window stashed against the previous message's `ended` flag were being dropped. Test clients need `binaryType = "arraybuffer"`; workerd hands binary as a Blob otherwise, and listener exceptions vanish silently.

- [x] Port the cold-wake replay + live-stream flows (incl. Review Focus 4) → implement → PASS (33 workerd tests: /rx replay in seq order + `end` + close 1000, the D1 row existing before any wake, the rolled start through a real tx socket, idle truncation over the alarm) → `feat(workers): PairDO — buffers, live forwarding, transcription`
- [ ] Commit `feat(workers): PairDO — buffers, live forwarding, transcription`

### Task 8: TelemetryDO + integration suite complete

**Files:** Create `server/workers/src/do/telemetry.ts` (MetricsBook with an injected sink — the fs append replaced by R2 batches on an alarm; `/metrics/recent` from a storage-backed ring; decisions batched the same way), finish the vitest suite: DO restart mid-message (Review Focus 3), D1-down delivery (Review Focus 5), and the **step-5 gate from the handoff**: the six tests of `describe("live audio over /ctl (streams)")` in `server/test/live.server.test.ts`, ported to the DO topology — frames + `streamEnd` with no `/rx`, rolled send socket with per-utterance stream numbers, non-streams receiver replaying over `/rx`, ctl death → cold fallback from frame 0, per-receiver stream numbering, and the steady sample visible in `/metrics/recent`.

Notes from the build: MetricsBook gained an injectable flush sink (the fs append stays for the VPS); the router's `/metrics`, `/metrics/recent` and `/metrics/decision` are live (the decision's 16 KiB streamed-cap validation ported whole); PairDO gained the ElevenLabs streaming session (open at start with speech hints from D1, fed per frame in seq order, settled after the end with the batch final pass; stream failure falls back to the saved audio). More ordering lessons from the distributed shell: **the end RPC rides the same chain as the appends** (an end that jumps the queue deletes the in-flight state while buffered frames are still arriving — 79 of 120 frames once went silent to exactly this); **the alarm handler re-arms still-future deadlines** (a passing alarm dropped a pending txIdle once); a stashed `end` behind the stash-flushed frames (the phone may pipeline end); latched utterances get no `messages` row (transcript-only, the fallback inserts one if the receiver leaves).

- [x] tests → implement → `bun run test:workers` PASS (41: the six-test streams gate, steady marks end-to-end through TelemetryDO into R2 batches, eviction ring survival, transcript-none without keys) → Commit `feat(workers): TelemetryDO + full integration suite`

### Task 9: Deploy to preview, real phones

- [ ] `wrangler deploy` to the preview hostname; secrets in; `bun run inject`/`bun run bench` against it from the repo unchanged.
- [ ] §7 trial protocol on the Pixel, side-by-side with the VPS relay, same day. Results table appended to the spec. **Gate: §10 bars — no regressions; total medians at or under the VPS numbers.**

### Task 10: Cutover and retirement

- [ ] `ping-relay.jonathanb.dk` → Worker custom domain; phones unchanged; VPS relay frozen.
- [ ] Two clean weeks → delete `deploy-relay.yml`, the VPS gate, systemd unit; rewrite the README relay section; merge `workers-relay` → `main` along the way per the user's checkpoint calls.
