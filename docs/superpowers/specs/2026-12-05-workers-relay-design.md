# Relay on Cloudflare Workers — design

Status: approved · 2026-12-05 · replaces the VPS relay from [the v0 design](2026-11-30-talkie-v0-design.md) §5; preserves [live talk](2026-12-01-live-talk-design.md) and the [latency](2026-11-30-latency-design.md) work as-is. The /ctl `hello` caps, `txRoll` (one send socket per call) and steady-delay marks that landed after this spec was drafted fit unchanged: `hello` rides UserDO's ctl open, rolling starts reuse the same UserDO tx socket, and the steady mark stays a PairDO frame counter.

## 1. Intent

Move the relay off the Oracle VPS (Caddy + systemd + rsync deploys + state on one disk) onto Cloudflare Workers. WebSockets terminate at the PoP nearest the phone, live state lives in Durable Objects, durable data in D1 and R2, and deploys are `wrangler` from CI with no restart and no dropped sockets. We start fresh (decided 2026-12-05): no VPS data migration; the VPS stays as a frozen fallback until the Workers relay passes the §10 bars on real phones.

## 2. Goals, non-goals, anti-goals

**Goals**
- Same wire protocol. Shipped Android builds keep working against the Workers relay with only a DNS change.
- The cold-wake path (buffer-from-frame-0, per-receiver queue, held/missed) behaves identically, including all its timer-driven rules.
- The press→ear audio path touches only Durable Objects. D1, R2 and OpenAI are off-path: if they fail, live delivery still works.
- The portable modules (`MessageStore`, `DeliveryQueue`, `Presence`, `LiveState`, `fcm`, `realtime`, `protocol`, `audio`, …) keep their unit tests under `bun test`, and the integration suite runs against real workerd.

**Non-goals**
- iOS, WebRTC, mobile UI changes, migrating VPS data.
- Re-sharding the per-pair live audio path to zero-RPC (see §15).

**Anti-goals (a failure even if it "works")**
- A cutover that requires an app update.
- Regressed §7 latency numbers. The bench decides, not vibes.
- Losing a queue timer to hibernation/eviction: every timer must survive a DO restart.

## 3. Constraints and platform facts (verified 2026-12-05)

- **Durable Objects (DOs)** accept and own WebSocket upgrades (`WebSocketPair`, `ctx.acceptWebSocket(server, tags)`). A DO with only hibernatable sockets is evicted from memory when idle; the sockets stay connected and wake the DO on the next message. Per-socket state survives via `ws.serializeAttachment` / `deserializeAttachment`; sockets are found again via `ctx.getWebSockets(tag)`.
- **Alarms:** one alarm per DO (`ctx.storage.setAlarm`). We use them as the backstop for every in-memory timer (§9).
- **Plain-Worker WebSockets** (no DO) pin the isolate and die on eviction — fine for nothing we run; all our sockets live in DOs.
- **Outbound WebSockets** work from DOs via `fetch` with `Upgrade: websocket` → `resp.webSocket` (custom headers included — this is how the ElevenLabs realtime session authenticates). An open outbound WebSocket prevents DO eviction for up to 15 minutes — far more than our 15 s final-transcript window.
- **D1** is serverless SQLite with bindings usable from Workers and DOs (async API). **R2** is S3-compatible storage. Both have free tiers comfortably above our scale.
- **Billing:** a Workers Paid plan ($5/mo) is required for DOs at production scale. Frame messages over hibernatable sockets bill as DO requests at CF's WebSocket discount (≈ 20 messages per billed request at the time of writing — verify at build); a 10-minute PCM message at 50 frames/s is ≈ 750 billed requests. At friends-PoC volume this lands inside the paid plan's included requests plus a dollar or two.
- **CPU:** per-message CPU limits are generous; our per-frame work (8-byte header parse, base64 into the Scribe stream) is microseconds.
- **DO memory cap 128 MB.** A 10-minute PCM buffer is ~19 MB; the retention sweep (10 min after end) keeps a handful at most.

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | One global relay DO — port `server.ts` into a single object | Faithful and fast to build, but it re-creates the VPS's properties we're leaving: single shard, single point of failure, all traffic funnels to one region. |
| **B (chosen)** | **Sharded DOs: one per user, one per pair, plus a telemetry singleton** | The delivery queue and the audio buffer each get a single-point-of-coordination of exactly the right scope. Objects are created near their users; the cold-wake replay path has zero RPCs. Cost: the orchestration in `server.ts` splits across objects, and timers need an alarm backstop. |
| C | Keep the VPS, put a CF proxy in front | Saves connect latency but keeps the box, the rsync deploys and the single-disk state. Rejected. |
| D | LiveKit or another hosted realtime service | Rejected in v0 §4 already: no buffering, so cold wake loses first words. |

**Picked: B** (decided with Jonathan, 2026-12-05: full sharded redesign now; D1 + R2; fresh start).

## 5. Architecture overview

```
 phone A (sender)                         phone B (receiver)
   │ wss (nearest PoP)                       │ wss (nearest PoP)
 ┌─▼──────────────────────────────────────────────────────────┐
 │ Worker (stateless, every PoP): auth gate, pair resolution,  │
 │ REST routes → D1/R2, forwards WS upgrades to the right DO   │
 └──┬──────────────────────────┬───────────────────────────┬───┘
    │ /tx, /ctl, /events       │ /rx/:id                    │ REST → D1
 ┌──▼─────────────┐   RPC      │                                          R2
 │ UserDO(A)      │◄────────► PairDO(A,B) ── D1 (users, messages…) ──► audio/
 │ presence, ctl  │  append/   │ message buffers, /rx sockets,           telemetry/
 │ events hub,    │  start/end │ latch + live state, streaming           metrics…jsonl
 │ delivery queue │            │ transcript, batch transcribe
 └──┬─────────────┘            └──────────┬───────────────┘
    │ wake: ctl (warm) or FCM              │ frame fan-out: rx sockets (local),
    │ enqueue/played/held RPCs             │ live → RPC UserDO(B).ctlBytes
 ┌──▼─────────────┐            TelemetryDO: MetricsBook, decisions, /metrics/recent,
 │ UserDO(B)      │            batches both to R2; [latency] lines to Workers Logs
 │ queue, ctl, …   │
 └────────────────┘
```

**Object inventory**

| Object | id | Owns |
|---|---|---|
| `UserDO` | `userId` | `/ctl` and `/events` sockets (hibernating), presence + its timeout, the per-receiver `DeliveryQueue` with missed/held bookkeeping, wake routing (warm ctl → FCM), the user's `/tx` socket for a whole call (rolled starts), stream-number counter, FCM OAuth token cache |
| `PairDO` | `pair:<min>:<max>` | message buffers (`MessageStore`) while in flight, `/rx` sockets, latch + live state + stretch/utterance flow, the streaming transcription session (outbound WS), batch transcription queue, end-of-message persistence (D1 row + R2 WAV) |
| `TelemetryDO` | `"global"` | `MetricsBook` (server marks + both device reports per message), playback-decision records, `/metrics/recent`, batched R2 appends |

**Sockets and routes**

| Route | Terminates in | Why |
|---|---|---|
| `/tx` | `UserDO(from)` — the sender's own DO, known from the bearer token at upgrade time | The pair is only known after the first "start" frame, but the *sender* is known from auth. Frames then RPC to the PairDO (1 RPC/frame). |
| `/rx/:msgId` | `PairDO(from,to)` | Replay-from-frame-0 and the live tail are pure buffer reads here: the coldest-wake path pays zero per-frame RPCs. |
| `/ctl`, `/events` | `UserDO(me)` | Long-lived, hibernating; presence pings and event fan-out. |
| `/health`, REST (`/users`, `/me`, `/friends`, `/messages*`, `/live`, `/register`, `/played`, `/held`, `/metrics*`) | stateless Worker | All D1/R2-backed, with fire-and-forget RPCs into DOs for queue acks and event emits. |

Pair resolution for `/rx`: new builds send `?from=<senderId>` (additive; the sender id is already in the wake payload), so the Worker routes to `PairDO(me,from)` with no query. Old builds without it: one D1 read (`SELECT from_id,to_id FROM messages WHERE id=?`). Because PairDO awaits that D1 insert before waking the receiver (§8), the row always exists when the push goes out.

## 6. The three Durable Objects

### 6.1 UserDO

- **`/ctl`:** `acceptWebSocket` + attachment `{deviceId, here, streams, lastSeen}`. The warm-mode wake and live-audio sink stay as today (`Presence`, `PushRouter` logic moves in). `hello {caps:{txRoll}}` is sent on **every** (re)connect — the phone keeps its caps process-wide and treats absence as an old relay (live-ctl handoff #4). Presence timeout (10 s) = in-memory timer while warm + a DO alarm backstop; on wake, the alarm handler demotes anyone whose `lastSeen` is stale.
- **`/events`:** hibernating, tagged `events:<userId>`; `EventHub.emit` becomes an RPC target `UserDO.emit(userId, e)` that pushes to local sockets.
- **Delivery queue:** `DeliveryQueue` moves in unchanged (it already takes injected timers). `enqueue`, `onRxConnected`, `onPlayed`, `onHeld`, `onMessageEnded`, `setTransmitting` become RPC entry points. Wake: if a ctl socket is here/attached → send `incoming` (warm mode); else read the registry from D1 (cached in DO memory after the first wake) and POST FCM. `notifyMissed` likewise.
- **Live ordering invariant (handoff #1):** `incoming` → frames → `streamEnd` all traverse the receiver's UserDO on its one ctl socket, in order. `streamEnd` must not take a different RPC path than the frames it closes — one `ctlBytes`-style entry point that appends to the socket's write order, not separate fire-and-forget RPCs that can race.
- **Stream numbers** are assigned inside `UserDO(to)` — a monotonic per-device counter with zero relay-global state, **persisted across DO eviction/restart** (storage or the socket attachment): a fresh DO resetting to 1 could reuse a number the phone still has registered as a live stream (handoff #2).
- **`/tx`:** one socket per **call**, not per press — rolled starts reset per-message state on the same socket (handoff #3; superseded: this section once said "per press"). Per-socket attachment `{msgId, ended, starting, lastFrameAt}`; the 5 s idle timer arms only while a message is in flight (never between utterances) and is in-memory + alarm-backed. "start" → friendship check against a 60 s cached friends/profile list, then RPC `PairDO(from,to).start(...)`; each binary frame → RPC `PairDO.append(msgId, bytes)`; "end"/close/idle → RPC `PairDO.end(msgId, truncated)`. A dead rolled socket is the client's problem: it detects it via its own pings and connects fresh for the next utterance.
- **FCM token:** cached in DO storage `{value, expiresAt}`, refreshed inline when within margin (once per ~45 min per warm user, ~100–300 ms, rare). The VPS's 45 s keep-warm loop is dropped — connection pooling is Cloudflare's problem now.

### 6.2 PairDO

- **MessageStore** stays in memory exactly as today (buffers, subscribers, waiters, 5 s wait-for-start, 10 min retention). `/rx` upgrades arrive as `PairDO.fetch(req)`: subscribe, replay buffered frames straight to the local socket, then the live tail — no RPC per frame on the cold path.
- **start:** buffer the message, **await the D1 `messages` insert**, then either (a) live: RPC `UserDO(to).liveIncoming(...)` — PairDO forwards each frame to `UserDO(to).ctlBytes`, which writes to the ctl socket; or (b) cold: RPC `UserDO(to).enqueue(msgId)`. `queue.setTransmitting(from)`, started-events to both `UserDO.emit`s, and the `relayStart` mark to TelemetryDO are fire-and-forget.
- **end:** same logic as today (persist to D1 + R2 WAV, or keep as stretch utterance), then RPCs: `UserDO(to).onMessageEnded`, `UserDO(from).setTransmitting(false)`, `messages ended` events. The final transcription pass reuses the in-memory PCM before the buffer is dropped — no R2 read-back.
- **Streaming transcript:** the ElevenLabs realtime session (scribe_v3_live) is opened from inside PairDO (outbound WS via `fetch` upgrade, fed by the same `append` path). `waitUntil` holds the invocation for the ≤15 s final-transcript window; the open outbound socket also prevents eviction.
- **Latch/live:** `LiveState` moves in (grace timer = in-memory + alarm). Latch requests arrive as RPCs from each side's UserDO (which checks both users' presence first — one `isHere` RPC — as today). Stretch/utterance persistence (D1) and summaries (DeepInfra fetch) run here.
- **Live→cold fallback:** when `UserDO(to)` loses presence mid-stream, it RPCs `PairDO.receiverLeft(to)`; the PairDO runs today's `fallBackToCold` and re-enqueues via `UserDO(to).enqueue`.

### 6.3 TelemetryDO

`MetricsBook` moves in as-is; marks arrive as fire-and-forget RPCs from PairDO (`relayStart`, `pushSent` via UserDO) and as `POST /metrics` from the Worker. Completed entries append to R2 `telemetry/metrics/YYYY/MM/DD.jsonl` batched on an alarm (every ~30 s or 100 entries), and the last 200 are kept in DO storage so `/metrics/recent` survives eviction. Playback decisions (`/metrics/decision`) batch the same way to `telemetry/decisions/...`. The `[latency]` line goes to `console.log` → Workers Logs (replaces journalctl).

## 7. Storage

**D1** (async; same schema as `db.ts`, plus a registry table):

```
users, friendships, messages, live_stretches, live_utterances   (unchanged)
registry(device_id PRIMARY KEY, platform, token, updated_at)    (was registry.json)
```

**R2:**

```
audio/<msgId>.wav, audio/<msgId>.jpg      (was .data/audio/)
telemetry/metrics/YYYY/MM/DD.jsonl       (was .data/metrics.jsonl)
telemetry/decisions/YYYY/MM/DD.jsonl    (was .data/decisions.jsonl)
```

R2 lifecycle rule: delete `telemetry/` objects after 1 year. D1 gets Time Travel plus a monthly `wrangler d1 export` into R2 (a scheduled GitHub Action).

**One codebase, two backends.** The stores become async-interface (`UserStore`, `MessageLog`, `LiveLog`, `Registry` as interfaces with Promise-returning methods). Bun keeps a synchronous implementation of the same async interface (sync calls wrapped in resolved promises), so the VPS relay runs the same code during migration and every existing `bun test` keeps passing until the VPS retires. Workers gets D1/R2 implementations.

**Hashing:** `Bun.CryptoHasher` → `crypto.subtle.digest("SHA-256", …)` (portable, works in both runtimes). The secret compare gets a hand-rolled constant-time XOR (`timingSafeEqual` isn't a Web API). The three `Buffer` uses (base64 in `realtime.ts`, `history.ts`, `users.ts`) move to a small portable base64 helper.

## 8. Flows

- **Cold wake:** press → `/tx` upgrade lands in `UserDO(from)` → "start" → RPC `PairDO.start` (buffer from frame 0, **await D1 insert**) → RPC `UserDO(to).enqueue` → pump → warm ctl `incoming` or FCM POST → phone wakes → `/rx/:id[?from=]` upgrade lands in `PairDO` → replay + live tail with zero per-frame RPCs → `POST /played` → Worker: D1 `markHeard` + RPC `UserDO(to).onPlayed` → queue pumps the next message. The D1 insert is awaited so old builds' D1-based pair resolution always finds the row.
- **Live talk:** both here → `PairDO.start` takes the live branch → each frame: `UserDO(from)` →(RPC)→ `PairDO.append` →(RPC)→ `UserDO(to).ctlBytes` → ctl socket. Two in-colo RPCs per 20 ms frame (§10 measures the cost).
- **Latch:** ctl `latch` → `UserDO(me)` checks `UserDO(other).isHere` → RPC `PairDO.latch` → events to both. Utterances transcribe in PairDO; long stretches summarize there.
- **Missed / held:** unchanged logic, relocated: the Worker handles the REST call (D1), RPCs the receiver's UserDO for queue/missed bookkeeping, and emits the events. The `/held` → cancel-pending-missed race stays inside one UserDO, so it stays race-free.

## 9. Timers: the one rule

Every `setTimeout` in today's relay becomes **an in-memory timer while the DO is warm, mirrored by a DO alarm** (single alarm per DO, set to the earliest deadline; the alarm handler fires due items, then re-arms). A DO that hibernates or restarts loses the in-memory timer but never the alarm.

| Timer (today) | Where it lands | Alarm-backed |
|---|---|---|
| tx idle 5 s (half-open) | UserDO(from), per-socket `lastFrameAt` in the attachment | yes — the half-open case *is* the hibernation case |
| connect timeout 30 s, end-ack fallback 5 s, missed grace 30 s | UserDO(to) queue bookkeeping | yes |
| presence 10 s | UserDO(me) | yes |
| live grace 5 s | PairDO | yes |
| retention sweep 60 s / 10 min buffers | PairDO sweeper | yes |
| metrics sweep 600 s, R2 batch cadence | TelemetryDO | yes (it's the batcher) |
| FCM keep-warm 45 s | dropped (token cached in storage, §6.1) | — |

## 10. Latency: where the wins actually are

**Unchanged (not ours):** FCM delivery, OS wake, mic/speaker time — the dominant cold-wake segments.

**Improved:** the woken phone's TLS+WS handshake terminates at the nearest PoP instead of a round-trip to one VPS (helps `woken→rx`); streams ride the CF backbone instead of public-internet paths; both phones on cellular/traveling get whatever PoP is near them.

**New costs, measured not assumed:** +1 DO RPC per tx frame and +2 per live frame (in-colo, ≈1–3 ms each, absorbed by the 60–100 ms jitter target); D1 reads on REST auth (cached 60 s in the Worker isolate); one awaited D1 insert before the wake (inside the sender's mic warm-up window, which the wake already overlaps).

**Bars (same-day VPS vs Workers, §7 protocol on the Pixel, 20 trials per state):**
- Median `total` per receiver state no worse than the VPS relay; expected better on cellular.
- Every "one" heard (19/20 delivery unchanged).
- Live talk §9 bars unchanged: median ≤ 300 ms / p90 ≤ 500 ms Wi-Fi; no buildup over a 20-minute call — judged on `steadyTotal` medians (the mid-sentence sample the phone reports), not on `total` alone (live-ctl handoff §steady; without sender marks only `steadyPlay` is honest, and the line says so).

## 11. Testing

- **`bun test` stays the unit suite** for all portable modules (unchanged — they already inject fetch/timers/sockets).
- **Async-store refactor gate:** the Bun relay keeps running and passing against the sync-backed async interface, so the migration never forks the logic.
- **New integration suite** with `@cloudflare/vitest-pool-workers` (real workerd, real DOs/D1/R2 via wrangler): port the flows covered by `server.test.ts` and `live.server.test.ts`, plus the cases the platform makes new — a DO restart between "start" and "played" must still fire the queue's alarms; a hibernation during a press must still truncate on idle; an old-build `/rx` (no `?from=`) must resolve via D1.
- **`inject` and `bench` run unchanged** (they speak the wire protocol over WSS) — they double as the E2E suite against the deployed Workers relay.

## 12. Ops, CI and secrets

- **Deploy:** `deploy-workers.yml` — on push to `main` touching `server/**`: `bun test`, the vitest-pool-workers suite, then `wrangler deploy`. Deploys don't drop open sockets. PRs get `wrangler versions upload` preview URLs (builder's call whether to bother).
- **Secrets:** `PING_SECRET`, `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPINFRA_API_KEY`, `FCM_SERVICE_ACCOUNT` (the JSON, ~2 KB) via `wrangler secret put`. Vars (`PUBLIC_RELAY_URL`, `TRANSCRIBE_LANGUAGES`) in `wrangler.toml`.
- **Logs:** `wrangler tail` / Workers Logs replace journalctl; `[latency]`, `[fcm]`, `[live]` lines all flow there.
- **Backups:** D1 Time Travel + monthly export to R2; R2 is already durable. Better than today (one VPS disk, no backups).
- **Cost watch:** one dashboard glance a month; the frame-billing math in §3 says we sit inside the paid plan's included quota at PoC scale.

## 13. Build order and gates

1. **Async stores + portability shims** (§7). Gate: full `bun test` green; VPS relay runs the refactored code.
2. **Worker scaffold + D1/R2 provisioning + CI deploy** to a preview hostname (`relay-workers.jonathanb.dk`). Gate: `/health` + `inject` round-trip on a phone.
3. **UserDO + PairDO + TelemetryDO, cold path only** (start/append/end, /rx replay, queue + FCM wake, /register, /played, /held). Gate: vitest-pool-workers port of the cold-wake flows green; §7 quick pass (5 trials/state) on real phones.
4. **Transcripts, summaries, metrics, decisions** (PairDO sessions, TelemetryDO batching). Gate: transcript + `[latency]` parity with the VPS.
5. **Live talk** (presence, latch, live forwarding, fallback). Gate: live.server tests ported; §9 bars on Wi-Fi.
6. **Full §7 + §9 trial protocol**, side-by-side against the VPS relay. Gate: §10 bars.
7. **Cutover** (§14), then retire the VPS: delete `deploy-relay.yml`, rewrite the README relay section, Caddy and systemd off.

## 14. Cutover and rollback

- Point `ping-relay.jonathanb.dk` at the Worker (Cloudflare custom domain — the zone moves to CF, or we start on a `workers.dev` hostname and flip DNS last; §16).
- The app's `RELAY_URL` and the push payload's `relayUrl` never change. No app update.
- Rollback for two weeks: DNS back to the VPS relay (kept running, frozen). Accepted loss on rollback: registrations and history created on Workers after cutover stay there — fine at PoC scale.
- After two clean weeks: VPS relay off, gate script and deploy workflow deleted.

## 15. Left open / builder's calls

- `locationHint` for DO creation (likely `eeur`; first-access colo is usually right anyway — only TelemetryDO really wants a hint).
- Whether `/tx` gains `?to=` in a future app update to skip the UserDO hop (protocol addition, not needed for cutover; §5 note).
- `setWebSocketAutoResponse` for any literal ping/pong on `/ctl` (our clock-sync pings carry `serverTime`, so they stay in the handler).
- Telemetry to Workers Analytics Engine for querying, in addition to the R2 jsonl archive.
- Whether `/metrics/decision` batch size (§6.3) also needs a Queue when volume grows.

## 16. Manual setup you need to do

1. **Cloudflare account + Workers Paid** ($5/mo). (Durable Objects now have a real free tier — 100k requests/day, 13k GB-s/day — enough to dogfood the preview before paying.)
2. **Zone:** move `jonathanb.dk` DNS to Cloudflare (custom domains need the zone in the account), or run on a `workers.dev` hostname first and move the zone at cutover.
3. **D1:** `wrangler d1 create ping-relay` + apply the schema as a migration.
4. **R2:** create the `ping-relay` bucket (`audio/`, `telemetry/` prefixes are just key layouts; add the 1-year lifecycle rule on `telemetry/`).
5. **Secrets:** `wrangler secret put` for `PING_SECRET`, `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPINFRA_API_KEY`, `FCM_SERVICE_ACCOUNT` (paste the service-account JSON; the parser in `fcm.ts` already gives readable errors for the google-services.json mix-up).
6. **CI:** create a scoped Cloudflare API token (Workers scripts: edit; D1 + R2: edit) → GitHub secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; delete `DEPLOY_SSH_KEY`/`DEPLOY_KNOWN_HOSTS` at retirement.

## 17. Adjacent Cloudflare features (asked and answered, verified 2026-12-05)

| Feature | What it is | Verdict for Talkie |
|---|---|---|
| Realtime SFU + TURN | WebRTC SFU, $0.05/GB egress (1 TB/mo free); anycast TURN, free when used with the SFU | **Held.** This is approach B from the live-talk spec §4 — the upgrade if the §9 bars miss. It doesn't buffer, so cold wake still needs this relay either way, and WebRTC on Android is real native work. If that day comes, its **WebSocket adapter** (PCM in/out of the SFU) is the likely hybrid: phones keep the buffered relay, the live path rides the SFU. |
| RealtimeKit | Managed conferencing, prebuilt UI, $0.0005/min audio-only | Rejected. A meeting product; a call app is a live-talk anti-goal. |
| Workers AI (Whisper-class ASR) | Edge speech-to-text | Optional future fallback for the *batch* pass only. Streaming (ElevenLabs) and finals (OpenAI) are the design; don't add a third transcriber without a reason. |
| Analytics Engine | Write-per-event, SQL-queried metrics | Builder's call (§15): candidate queryable sink for latency marks alongside the R2 jsonl archive. |
| Queues | Durable async job queues | Not yet. Per-pair `TranscriptionQueue` inside PairDO is simpler; revisit at group-call scale. |
| Cron Triggers | Scheduled Workers | Alternative to the GH Action for the monthly D1 export; either is fine. |
| Argo Smart Routing | Backbone routing for HTTP origins | **Do not enable.** Incompatible with WebSockets. |
| Containers | Run the Bun relay as-is on Cloudflare | Rejected: keeps the code, forfeits the point (single region, no DOs, no edge). |
| Smart Placement | Moves origin-bound Workers nearer their backends | N/A. Our placement is user geography; the edge does it automatically. |
