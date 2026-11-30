# Friends, Blobs and History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Android PoC into an app Jonathan's friends can use: name + self-made blob + friend code, a single calm "space" of friend blobs, hold-to-talk, and stored, transcribed, replayable history.

**Architecture:** The Bun relay gains SQLite (`bun:sqlite`) for users, friendships and messages, plus WAV files on disk, a token-authenticated JSON API, an `/events` WebSocket and a transcription queue. The native Android module gains a per-user token, live loudness events, mic pre-warm and a "missed message" notification. The Expo app replaces the spike screen with one screen whose states (name / make / field / focus / me / add) are animated layouts of the same Skia-drawn blobs.

**Tech Stack:** Bun + TypeScript + `bun:sqlite` (relay), Kotlin + Expo Modules API (native), Expo SDK 58 + Expo Router + `@shopify/react-native-skia` + `react-native-reanimated` + `expo-audio` + `expo-secure-store` + `zustand` (app).

**Spec:** `docs/superpowers/specs/2026-11-30-friends-and-field-design.md` (read it first). Visual reference: `.superpowers/brainstorm/18627-1796039738/content/clean-proto.html` (interactive; its `SHAPES`, `shapePath`, `EYES` and layout numbers are the source for Tasks 14 and 17).

## Global Constraints

- **Start after the latency pass** (`docs/superpowers/plans/2026-11-30-latency.md`, branch `perf/latency`) has finished and been merged. It rewrites the same native files (`WalkieService.kt`, `Capture.kt`, `RelayClient.kt`, `Player.kt`, `WalkieFcmService.kt`, `Prefs.kt`, `WalkieModule.kt`) and parts of `server.ts` and `fcm.ts`. Build on its final code; don't redo what it did.
- Work on branch `friends-field`, created from wherever the latency pass was merged. Never push to `main` during this plan: pushing `main` deploys the relay, and the installed PoC must keep working until Task 21.
- `cd server && bun test` and `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest` must stay green after every task. Pure TS app logic is tested with `cd mobile && bun test src`.
- The shared secret (`x-talkie-secret` header / `secret` query) stays required on every route except `/health`. The per-user token is in addition to it.
- Colors (exact, in this order): `#ff6b4a #ffb547 #b9dd55 #3ccf9e #4aa8ff #7b6cff #ff6fa8 #c9b39a #2b2c31`.
- Eyes ids: `dots ovals tilted wide sleepy happy odd cyclops`. Shape ids: `round pebble bean cloud drop lump`.
- Names: trimmed, 1–16 characters (count code points), no control characters.
- Friend code: `WORD-WORD-NN`, uppercase, two short common English words (3–5 letters, nothing rude) and a number 10–99. Input matching ignores case, spaces, dashes and underscores. Codes never change.
- Tokens: 32 random bytes, base64url. The DB stores only the SHA-256 hex hash. HTTP sends `Authorization: Bearer <token>`. WebSockets send `token=<token>` in the query.
- Data: `server/.data/talkie.sqlite` and `server/.data/audio/<msgId>.wav` (PCM16, 16 kHz, mono).
- Transcription: OpenAI `gpt-4o-mini-transcribe`, language auto-detect, key from `OPENAI_API_KEY`. With no key, `transcript_status = "none"`.
- Hold threshold 230 ms. Transmission starts only at the threshold. Mic pre-warm on touch-down.
- Motion: transitions are 600 ms with `Easing.bezier(0.22, 1, 0.36, 1)` and no springs or overshoot. Idle breathing is scale 1 → 1.018 over 5 s; a blink is scaleY → 0.08 for about 120 ms every ~7 s; both are phase-offset per blob. Wobble happens only when level > 0.
- Palette: background `#f6f5f2`, text `#1d1e22`, secondary text `#8d8e93`, my bubble `#eae9e5`, their bubble = friend color lightened 82% toward white.
- Copy (exact): "what do your friends call you?", "that's me", "{name} hears you", "sent to {name}", "your code", "friends add you with this", "edit my blob", "add a friend", "tap yourself to add a friend", "Missed message from {name}", "{n} missed messages from {name}", "no transcript".

## Review Focus

1. **Short tap vs. hold.** Releasing before 230 ms must never open `/tx` or wake the friend. A hold released before the talk cue sends a message with zero frames, which the relay must discard: no history row, no transcript, no missed notification. Tests in Tasks 6 and 19.
2. **Friend code typed loosely** ("fog moss 27", "fogmoss27", "Fog-Moss-27") must find the user; your own code and an already-added friend give clear errors. Tests in Tasks 1 and 3.
3. **Server data reset or bad stored token.** If `/me` returns 401 at launch, the app must clear its identity and show the name screen, not hang. Test in Task 16.
4. **Relay restart mid-transcription.** Rows left `pending` are re-queued on startup. Test in Task 7.
5. **More friends than slots.** With 12 friends, the field layout must have no overlapping blobs, and the focus row must still fit. Test in Task 17.

---

## Relay

### Task 1: Avatar catalog and friend codes

**Files:**
- Create: `server/src/avatar.ts`, `server/src/codes.ts`
- Test: `server/test/avatar.test.ts`, `server/test/codes.test.ts`

**Interfaces:**
- Produces: `COLORS`, `EYES`, `SHAPES` (readonly string tuples, values from Global Constraints); `type Profile = { name: string; color: string; eyes: string; shape: string }`; `validateProfile(input: unknown): { ok: true; value: Profile } | { ok: false; error: string }`; `validateProfilePatch(input: unknown): { ok: true; value: Partial<Profile> } | { ok: false; error: string }`; `generateCode(rand?: () => number): string`; `codeKey(input: string): string` (uppercase letters and digits only).

- [ ] **Step 1: Write the failing tests**

```ts
test("validateProfile trims and accepts a good profile", () => {
  expect(validateProfile({ name: "  Mia ", color: "#ff6b4a", eyes: "tilted", shape: "bean" }))
    .toEqual({ ok: true, value: { name: "Mia", color: "#ff6b4a", eyes: "tilted", shape: "bean" } });
});
test("rejects empty, 17-char, control-char names and unknown ids", () => {
  for (const bad of ["", "   ", "a".repeat(17), "Mi\u0007a"])
    expect(validateProfile({ name: bad, color: "#ff6b4a", eyes: "dots", shape: "round" }).ok).toBe(false);
  expect(validateProfile({ name: "Mia", color: "#000000", eyes: "dots", shape: "round" }).ok).toBe(false);
  expect(validateProfile({ name: "Mia", color: "#ff6b4a", eyes: "lasers", shape: "round" }).ok).toBe(false);
});
test("16 emoji count as 16 characters", () => {
  expect(validateProfile({ name: "🙂".repeat(16), color: "#ff6b4a", eyes: "dots", shape: "round" }).ok).toBe(true);
});
test("generateCode format", () => {
  for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^[A-Z]{3,5}-[A-Z]{3,5}-[1-9]\d$/);
});
test("codeKey ignores case, spaces, dashes, underscores", () => {
  for (const s of ["fog moss 27", "fogmoss27", "Fog-Moss-27", " FOG_MOSS-27 "]) expect(codeKey(s)).toBe("FOGMOSS27");
});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test test/avatar.test.ts test/codes.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `server/src/avatar.ts` and `server/src/codes.ts`**

The word list is a `WORDS` array of at least 256 short common English words (3–5 letters, nothing rude). `generateCode` picks two words and a number 10–99.

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd server && bun test test/avatar.test.ts test/codes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/avatar.ts server/src/codes.ts server/test/avatar.test.ts server/test/codes.test.ts
git commit -m "feat(relay): avatar catalog and friend codes"
```

### Task 2: Database, users, tokens, friendships

**Files:**
- Create: `server/src/db.ts`, `server/src/users.ts`
- Test: `server/test/users.test.ts`

**Interfaces:**
- Consumes: Task 1 (`Profile`, `generateCode`, `codeKey`).
- Produces:
  - `openDb(path: string): Database`. Use `":memory:"` in tests. It creates every table if missing, using the spec §6 schema plus `users.code_key TEXT UNIQUE NOT NULL` and an index on `messages(from_id, to_id, started_at)`. `messages` has `heard_at` and `missed_at` (not `seen_at`).
  - `type User = Profile & { id: string; code: string; createdAt: number }`
  - `type PublicUser = Profile & { id: string }`
  - `type FriendSummary = PublicUser & { lastMessageAt: number | null; unheard: number }`
  - `class UserStore`:
    - `constructor(db: Database, opts?: { now?: () => number })`
    - `create(p: Profile): { user: User; token: string }`
    - `byToken(token: string): User | undefined`, `byId(id: string): User | undefined`, `byCode(input: string): User | undefined`
    - `update(id: string, patch: Partial<Profile>): User`
    - `addFriendship(a: string, b: string): void`, `areFriends(a: string, b: string): boolean`
    - `friendsOf(id: string): FriendSummary[]`
    - `toPublic(u: User): PublicUser`

- [ ] **Step 1: Write the failing tests**

```ts
test("create returns a token that resolves to the user; DB keeps only a hash", () => {
  const db = openDb(":memory:"); const users = new UserStore(db);
  const { user, token } = users.create({ name: "Mia", color: "#ff6b4a", eyes: "tilted", shape: "bean" });
  expect(users.byToken(token)?.id).toBe(user.id);
  expect(users.byToken(token + "x")).toBeUndefined();
  const row = db.query("select token_hash from users").get() as { token_hash: string };
  expect(row.token_hash).not.toContain(token);
  expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
});
test("byCode matches loosely", () => {
  const users = new UserStore(openDb(":memory:"));
  const { user } = users.create({ name: "Theo", color: "#3ccf9e", eyes: "odd", shape: "lump" });
  expect(users.byCode(user.code.toLowerCase().replaceAll("-", " "))?.id).toBe(user.id);
});
test("friendship is two-way; friendsOf orders by last message, then newest friend", () => {
  // create a, b, c; addFriendship(a,b); addFriendship(a,c)
  // insert a message row b→a (started_at 100, heard_at null)
  // expect areFriends(b,a) true; friendsOf(a).map(f=>f.id) == [b, c]; friendsOf(a)[0].unheard == 1; lastMessageAt == 100
});
test("update changes only the given fields", () => { /* update(id,{color:"#4aa8ff"}) keeps name/eyes/shape */ });
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test test/users.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `openDb` and `UserStore`**

Hash with `new Bun.CryptoHasher("sha256")`. `friendsOf` computes `lastMessageAt` as the max of `messages.started_at` in either direction, and `unheard` as the count of rows from that friend to me where `heard_at IS NULL` and `ended_at IS NOT NULL`.

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd server && bun test test/users.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/db.ts server/src/users.ts server/test/users.test.ts
git commit -m "feat(relay): sqlite users, tokens, friendships"
```

### Task 3: Token auth and the identity/friends API

**Files:**
- Create: `server/src/api.ts`, `server/src/events.ts`
- Modify: `server/src/server.ts` (auth, routing, `RelayOptions`, `Relay`), `server/src/index.ts` (open the DB file)
- Test: `server/test/api.test.ts`, and update the `boot()` helper in `server/test/server.test.ts`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `class EventHub`:
    - `subscribe(userId: string, send: (e: ServerEvent) => void): () => void`
    - `emit(userId: string, e: ServerEvent): void`
  - `type ServerEvent`:
    - `{ type: "message"; phase: "started" | "ended" | "discarded"; msgId: string; from: string; to: string; at: number; durationMs?: number }`
    - `{ type: "transcript"; msgId: string; status: "done" | "failed" | "none"; text?: string }`
    - `{ type: "friend"; friend: FriendSummary }`
    - `{ type: "profile"; user: PublicUser }`
    - `{ type: "heard"; msgId: string; from: string }` (`from` = the message's sender, so the app can decrement that friend's unheard count without having the thread loaded)
  - `RelayOptions` gains `dbPath?: string` (default `":memory:"`) and `audioDir?: string` (default a fresh temp dir). Task 7 adds `transcriber?: Transcriber`.
  - `Relay` gains `users: UserStore` and `hub: EventHub`.
  - Error bodies are always JSON `{ error: string }`. Codes: `bad_profile`, `unauthorized`, `unknown_code`, `own_code`, `already_friends`, `not_found`, `not_friends`.
  - Routes:
    - `POST /users {name,color,eyes,shape}` → `201 {id, code, token, user: PublicUser}`. Needs the shared secret only.
    - `GET /me` → `{...PublicUser, code}`
    - `PATCH /me` (a partial profile) → `{...PublicUser, code}`, and emits `profile` to every friend.
    - `POST /friends {code}` → `201 FriendSummary`, and emits `friend` to the other person.
    - `GET /friends` → `FriendSummary[]`

- [ ] **Step 1: Write the failing tests** (`api.test.ts`, booting the relay as `server.test.ts` does)

```ts
test("POST /users → token works for GET /me; missing/invalid token → 401 unauthorized", async () => { /* ... */ });
test("POST /users rejects a bad profile with 400 bad_profile", async () => { /* ... */ });
test("add friend by loose code; both sides see each other; other side gets a friend event", async () => {
  // a, b created; b opens ws /events?token=..; a POST /friends {code: b.code.toLowerCase().replaceAll("-"," ")}
  // expect 201 and body.id == b.id; GET /friends for b contains a; b's events include {type:"friend"}
});
test("own code → 400 own_code; twice → 409 already_friends; unknown → 404 unknown_code", async () => {});
test("PATCH /me emits profile to friends", async () => {});
test("every route except /health still needs the shared secret", async () => {});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test test/api.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Put the user from the token into the request context. In `api.ts`, export `createApi(deps: { users: UserStore; hub: EventHub; messages: MessageLog }): (req: Request, url: URL, me: User | undefined) => Promise<Response | null>`. Leave `messages` optional until Task 5. Add the `/events` WebSocket kind (`{ kind: "events"; userId }`), which subscribes to the hub.

Every WebSocket (`/tx`, `/rx`, `/ctl`, `/events`) requires a valid `token`. If `deviceId` is present, it must equal the token's user id; reject with HTTP 401 before the upgrade. Exception: `/events` with a missing or invalid token is upgraded and then closed at once with code `4401`, because a browser-style WebSocket client can't see an HTTP 401; the app treats `4401` as "identity revoked".

`POST /register` requires the token, and `deviceId` must equal the token's user.

`index.ts` opens `${dataDir}/talkie.sqlite` and passes `audioDir: ${dataDir}/audio`.

Note: the working tree may hold Jonathan's uncommitted `HOST` edits in `server/src/index.ts` and `server/src/server.ts`. Keep them, and don't revert them.

- [ ] **Step 4: Update `server.test.ts`**

Its `boot()` now creates users `A` and `B` through `relay.users.create`, makes them friends, and passes their tokens on every socket. Existing behavior must not change.

- [ ] **Step 5: Run all relay tests**

Run: `cd server && bun test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add server/src/api.ts server/src/events.ts server/src/server.ts server/src/index.ts server/test/api.test.ts server/test/server.test.ts
git commit -m "feat(relay): token auth, users + friends API, /events socket"
```

### Task 4: Friend check on /tx and message start events

**Files:**
- Modify: `server/src/server.ts` (the `start` handling)
- Test: `server/test/server.test.ts`

**Interfaces:**
- Consumes: Task 3 (`relay.users`, `relay.hub`).
- Produces: on an accepted `start`, the relay emits `{type:"message", phase:"started", msgId, from, to, at}` to both `from` and `to`. A rejected `start` gets the error frame `{type:"error", code:"bad_request", message:"not_friends"}` (or `"from must equal deviceId"`), then the socket closes with code `4403`.

- [ ] **Step 1: Write the failing tests**

```ts
test("start to a non-friend is refused: error frame not_friends, close 4403, no wake", async () => {});
test("start with from ≠ token user is refused", async () => {});
test("accepted start emits a started event to sender and receiver", async () => {});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test test/server.test.ts`
Expected: the 3 new tests FAIL.

- [ ] **Step 3: Implement the check before `store.start`, and emit the event after `queue.enqueue`**

- [ ] **Step 4: Run all relay tests**

Run: `cd server && bun test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/server.ts server/test/server.test.ts
git commit -m "feat(relay): only friends can talk to you"
```

### Task 5: Audio files and the message log

**Files:**
- Create: `server/src/audio.ts`, `server/src/history.ts`
- Test: `server/test/audio.test.ts`, `server/test/history.test.ts`

**Interfaces:**
- Consumes: `StoredMessage` from `server/src/messageStore.ts`, `decodeFrame` from `server/src/protocol.ts`, and `openDb`.
- Produces:
  - `framesToPcm(frames: Uint8Array[]): Uint8Array`: decodes the frames, sorts them by `seq`, drops duplicate seqs, and concatenates the payloads.
  - `pcm16ToWav(pcm: Uint8Array, sampleRate?: number): Uint8Array`: a 44-byte RIFF header plus the data.
  - `levelsEnvelope(pcm: Uint8Array, sampleRate?: number, perSecond?: number): Uint8Array`: one byte per 1/20 s window (800 samples at 16 kHz), the RMS mapped to 0–255.
  - `type MessageRow = { id: string; from: string; to: string; startedAt: number; endedAt: number | null; durationMs: number | null; truncated: boolean; transcript: string | null; transcriptStatus: "pending" | "done" | "failed" | "none" | null; heard: boolean; levels: string /* base64 */ }`
  - `class MessageLog`:
    - `constructor(db: Database, audioDir: string, opts?: { now?: () => number })`
    - `started(m: { msgId: string; from: string; to: string; codec: string; startedAt: number }): void`
    - `ended(m: StoredMessage): Promise<{ kept: boolean; durationMs: number }>`: zero frames → delete the row and return `kept: false`. A `pcm16/16000` message → write `<audioDir>/<id>.wav` and the levels, with `transcript_status = "pending"`. Any other codec → no file, with `transcript_status = "none"`.
    - `get(id: string): MessageRow | undefined`, `audioPath(id: string): string | undefined`
    - `page(me: string, friend: string, before?: number, limit?: number): MessageRow[]`: newest first; the default limit is 50 and the maximum is 100.
    - `markHeard(msgId: string, by: string): boolean`: only the receiver can mark a message heard; returns true if the row changed.
    - `markMissed(msgId: string): void`
    - `unheardFrom(receiver: string, sender: string): number`
    - `setTranscript(id: string, status: "done" | "failed" | "none", text?: string): void`
    - `pendingTranscripts(): string[]`

- [ ] **Step 1: Write the failing tests**

```ts
test("framesToPcm orders by seq and drops duplicates", () => {
  const f = (seq: number, b: number) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(4).fill(b) });
  expect([...framesToPcm([f(1, 2), f(0, 1), f(1, 9)])]).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
});
test("pcm16ToWav header", () => {
  const wav = pcm16ToWav(new Uint8Array(32000));
  expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
  expect(wav.length).toBe(44 + 32000);
  expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16000);
});
test("levelsEnvelope: silence → zeros, loud → high, 20 per second", () => {
  expect([...levelsEnvelope(new Uint8Array(32000))]).toEqual(new Array(20).fill(0));
  const loud = new Int16Array(16000).map((_, i) => (i % 2 ? 20000 : -20000));
  expect(Math.min(...levelsEnvelope(new Uint8Array(loud.buffer)))).toBeGreaterThan(200);
});
test("ended with zero frames deletes the row", async () => { /* started(); ended({...frames:[]}) → kept false; get(id) undefined */ });
test("ended writes wav + pending transcript; page returns newest first; markHeard only by receiver", async () => {});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test test/audio.test.ts test/history.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

The level mapping is `byte = round(255 * min(1, sqrt(rms / 32768) * 1.6))`.

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd server && bun test test/audio.test.ts test/history.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/audio.ts server/src/history.ts server/test/audio.test.ts server/test/history.test.ts
git commit -m "feat(relay): persist messages as wav + loudness envelope"
```

### Task 6: Wire persistence into the relay, plus the history API

**Files:**
- Modify: `server/src/server.ts`, `server/src/api.ts`
- Test: `server/test/api.test.ts`, `server/test/server.test.ts`

**Interfaces:**
- Consumes: Task 5's `MessageLog`.
- Produces:
  - `Relay.messages: MessageLog`
  - Routes:
    - `GET /messages?with=<friendId>&before=<ms>&limit=<n>` → `MessageRow[]`; 403 `not_friends` for a non-friend.
    - `GET /messages/:id/audio` → `audio/wav`; only the sender or receiver may fetch it, otherwise 404.
    - `POST /messages/:id/heard` → 204, and emits `heard` to the receiver.
  - `/played` now also calls `markHeard`.
  - Message events: on start, `MessageLog.started`. On end, `ended`, then emit to both people: `phase: "ended"` with `durationMs`, or `phase: "discarded"` if it wasn't kept.

- [ ] **Step 1: Write the failing tests**

```ts
test("a real message lands in history for both sides with audio", async () => {});
test("a hold released before any frames is discarded: no row, discarded event, nothing in /messages", async () => {});
test("audio is 404 for a third user", async () => {});
test("/played marks heard; GET /friends unheard drops to 0", async () => {});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement**

`ended` is async. Await it before emitting, and make sure the delivery queue isn't blocked on it.

- [ ] **Step 4: Run all relay tests**

Run: `cd server && bun test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/server.ts server/src/api.ts server/test/api.test.ts server/test/server.test.ts
git commit -m "feat(relay): message history API"
```

### Task 7: Transcription

**Files:**
- Create: `server/src/transcribe.ts`
- Modify: `server/src/server.ts` (enqueue on kept end, re-queue pending rows at start), `server/src/index.ts` (`OPENAI_API_KEY`)
- Test: `server/test/transcribe.test.ts`

**Interfaces:**
- Consumes: `MessageLog.audioPath`, `MessageLog.setTranscript`, `MessageLog.pendingTranscripts`, `EventHub.emit`.
- Produces:
  - `interface Transcriber { transcribe(file: Uint8Array, mime: string): Promise<string> }`
  - `class OpenAiTranscriber implements Transcriber`, with `constructor(apiKey: string, fetchFn?: typeof fetch)`. It POSTs multipart form data to `https://api.openai.com/v1/audio/transcriptions` with `model=gpt-4o-mini-transcribe` and `file=<id>.wav`, and returns the response's `text` trimmed. It throws on a non-2xx response.
  - `class TranscriptionQueue`:
    - `constructor(opts: { transcriber?: Transcriber; load(id: string): Promise<{ bytes: Uint8Array; mime: string } | undefined>; save(id: string, status: "done" | "failed" | "none", text?: string): void })`
    - `enqueue(id: string): void`, `idle(): Promise<void>`
    - Runs one job at a time and retries once. With no transcriber, it saves `"none"` immediately.
  - `RelayOptions.transcriber?: Transcriber` and `Relay.transcriptions: TranscriptionQueue`.
  - On save, the relay emits `{type:"transcript", msgId, status, text}` to both people.

- [ ] **Step 1: Write the failing tests**

```ts
test("OpenAiTranscriber sends model + file and returns trimmed text", async () => {
  // fake fetch captures the FormData; assert form.get("model") === "gpt-4o-mini-transcribe"; returns {text:" hej "} → "hej"
});
test("queue retries once, then marks failed", async () => {});
test("no transcriber → none", async () => {});
test("relay started over a DB with pending rows re-queues them", async () => {
  // open a file DB in a temp dir, insert an ended row with transcript_status 'pending' and a wav, boot relay with a fake transcriber,
  // await relay.transcriptions.idle(); expect messages.get(id).transcriptStatus === "done"
});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test test/transcribe.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Expose `Relay.transcriptions: TranscriptionQueue` for the tests. `index.ts` uses `OpenAiTranscriber` when `OPENAI_API_KEY` is set, and otherwise logs `[transcribe] DISABLED: no OPENAI_API_KEY`.

- [ ] **Step 4: Run all relay tests**

Run: `cd server && bun test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/transcribe.ts server/src/server.ts server/src/index.ts server/test/transcribe.test.ts
git commit -m "feat(relay): transcribe messages with gpt-4o-mini-transcribe"
```

### Task 8: Missed-message pushes

**Files:**
- Modify: `server/src/deliveryQueue.ts`, `server/src/push/fcm.ts`, `server/src/push/router.ts`, `server/src/server.ts`
- Test: `server/test/deliveryQueue.test.ts`, `server/test/push.test.ts`, `server/test/server.test.ts`

**Interfaces:**
- Consumes: `MessageLog.markMissed`, `MessageLog.unheardFrom`, `MessageLog.get`, `UserStore.byId`.
- Produces:
  - `type FinishReason = "played" | "undeliverable" | "connect_timeout" | "no_ack"`
  - `DeliveryQueueOptions.onFinished?: (receiverId: string, msgId: string, reason: FinishReason) => void`
  - `FcmSender.sendData(token: string, data: Record<string, string>, android: { priority: "HIGH" | "NORMAL"; ttl: string })`. The existing `send()` delegates to it.
  - `Waker.notifyMissed(receiverId: string, n: { from: string; senderName: string; count: number }): Promise<void>`. `PushRouter` sends the FCM data `{type:"missed", senderId, senderName, count}` with priority `NORMAL` and ttl `"86400s"`. With no Android registration, it does nothing.
  - The server's `onFinished` handler acts only when the reason isn't `played`, the row exists, and `heard` is false. It calls `markMissed`, then `notifyMissed` with `count = unheardFrom(receiver, from)`.

- [ ] **Step 1: Write the failing tests**

```ts
// deliveryQueue.test.ts
test("onFinished reports played / undeliverable / connect_timeout / no_ack", () => {});
// push.test.ts
test("notifyMissed sends type=missed, NORMAL priority, 24h ttl, count as string", async () => {});
// server.test.ts
test("undeliverable wake → missed push with count of unheard from that sender", async () => {});
test("a played message never triggers a missed push", async () => {});
test("a discarded (zero-frame) message never triggers a missed push", async () => {});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd server && bun test`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement**

`finish()` takes a reason. The test boot's fake router gets a `notifyMissed` that records its calls.

- [ ] **Step 4: Run all relay tests**

Run: `cd server && bun test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/deliveryQueue.ts server/src/push/fcm.ts server/src/push/router.ts server/src/server.ts server/test/
git commit -m "feat(relay): missed-message notifications"
```

### Task 9: Inject script as a real test user

**Files:**
- Modify: `server/scripts/inject.ts`, `README.md` (the inject usage line)

**Interfaces:**
- Consumes: `POST /users`, `POST /friends`, and token auth on `/tx`.
- Produces: the usage becomes `bun run inject --code <friend code> [--wav …] [--relay …] [--secret …] [--name Injector]`.
  - On the first run, the script creates the bot user (`name` from `--name`, color `#c9b39a`, eyes `dots`, shape `round`) and saves `{id, token}` to `server/.data/inject-bot.json`.
  - It then adds `--code` as a friend (ignoring `already_friends`) and streams the WAV as that user.

- [ ] **Step 1: Implement**

- [ ] **Step 2: Verify against a local relay**

Run: `cd server && TALKIE_SECRET=dev bun src/index.ts`. In a second shell, create a target user with `curl -s -X POST -H 'x-talkie-secret: dev' -d '{"name":"T","color":"#ff6b4a","eyes":"dots","shape":"round"}' localhost:8787/users`, then run `bun run inject --code <its code> --relay ws://localhost:8787`.
Expected: the relay logs `[tx] … start <botId> → <targetId>` and `[tx] … end`. `GET /messages?with=<botId>` with the target's token returns one row.

- [ ] **Step 3: Commit**

```bash
git add server/scripts/inject.ts README.md
git commit -m "chore(relay): inject sends as a bot friend"
```

## Native module (Android)

### Task 10: Per-user token in config and every request

**Files:**
- Modify: `mobile/modules/expo-walkie-service/android/src/main/java/expo/modules/walkieservice/Prefs.kt`, `RelayClient.kt`, `WalkieModule.kt`; `mobile/modules/expo-walkie-service/src/types.ts`
- Test: `mobile/modules/expo-walkie-service/android/src/test/java/expo/modules/walkieservice/PrefsTest.kt`

**Interfaces:**
- Produces:
  - `WalkieConfig(relayUrl, deviceId, secret, displayName, token: String = "")`
  - `Prefs` persists `token`.
  - `RelayClient` appends `&token=` to every WebSocket URL and adds `Authorization: Bearer <token>` to `post()`.
  - `configure()` requires `token` (`E_BAD_CONFIG` otherwise), and `getConfig()` returns it.
  - TS: `WalkieConfig.token: string`

- [ ] **Step 1: Write the failing test**

```kotlin
@Test fun tokenSurvivesANewInstance() {
  val store = InMemoryKeyValueStore()
  val cfg = WalkieConfig("wss://relay.example", "u1", "dev", "Mia", "tok")
  Prefs(store).config = cfg
  assertEquals("tok", Prefs(store).config?.token)
}
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest`
Expected: FAIL (compile error: no `token`).

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mobile/modules/expo-walkie-service
git commit -m "feat(android): per-user token on all relay calls"
```

### Task 11: Live loudness events

**Files:**
- Create: `.../walkieservice/LevelMeter.kt`
- Modify: `.../walkieservice/WalkieService.kt` (TX `onFrame`), `.../walkieservice/Player.kt` (new `onFrameWritten: (ByteArray) -> Unit = {}` parameter), `.../walkieservice/WalkieModule.kt` (add `"onLevel"` to `Events`), `mobile/modules/expo-walkie-service/src/types.ts`
- Test: `.../src/test/.../LevelMeterTest.kt`

**Interfaces:**
- Produces:
  - `object Level { fun rms(pcm: ByteArray): Float }`, which returns 0..1 (RMS / 32768).
  - `class LevelMeter(private val intervalMs: Long = 50, private val emit: (Float) -> Unit) { fun push(pcm: ByteArray, atMs: Long) }`
    - It emits at most once per `intervalMs`.
    - The value is `min(1, sqrt(rms) * 1.6)`, the same curve as the relay envelope.
    - Smoothing has an instant attack and decays by ×0.7 per emit.
  - The event `onLevel: { msgId: string; role: "sender" | "receiver"; level: number }`, plus a TS type `LevelEvent`.
  - A final `level: 0` is emitted when TX stops or playback drains.

- [ ] **Step 1: Write the failing tests**

```kotlin
@Test fun silenceIsZero() { assertEquals(0f, Level.rms(ByteArray(640)), 0f) }
@Test fun throttlesTo50ms() { /* push 10 frames 20 ms apart → 4 emits (t=0,60,120,180) or per your rule; assert ≤ 1 per 50 ms */ }
@Test fun decaysAfterLoud() { /* loud frame then silent frames → emitted values strictly decrease toward 0 */ }
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest`
Expected: FAIL.

- [ ] **Step 3: Implement, and hook the meters into TX capture and RX playback**

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mobile/modules/expo-walkie-service
git commit -m "feat(android): onLevel loudness events for talk + playback"
```

### Task 12: Mic pre-warm

**First check what the latency pass shipped.** Its Task 10 fires the talk cue when recording starts and may keep `MicPrewarm` (an `AudioRecord` constructed but never started while the app is open). If `MicPrewarm` was kept, this task shrinks to: `prepareTransmitting()` makes sure the prebuilt `AudioRecord` exists, `cancelPrepare()` does nothing, and `MicWarmer.kt` is not created. Then skip to Step 2 and measure.

Otherwise, build what follows. One rule applies either way, and it's the latency pass's anti-goal: the Android mic privacy indicator (green dot) must not show while the app sits idle. A brief dot during a tap that started a pre-warm is acceptable **only** if pre-warm saves ≥ 30 ms (`press→mic`). If it doesn't, drop the touch-down recording and keep the construct-only approach.

**Files:**
- Create: `.../walkieservice/MicWarmer.kt`
- Modify: `.../walkieservice/Capture.kt`, `.../walkieservice/WalkieService.kt` (`startTx` adopts a warm capture), `.../walkieservice/WalkieModule.kt`, `mobile/modules/expo-walkie-service/src/index.ts`

**Interfaces:**
- Produces:
  - JS: `prepareTransmitting(): Promise<void>` starts `AudioRecord` and discards the frames. With no mic permission it does nothing. It releases itself after 1500 ms if not adopted.
  - JS: `cancelPrepare(): Promise<void>` releases now.
  - `Capture.attach(onFrame: (AudioFrame) -> Unit, onLive: () -> Unit)`. Frames delivered after `attach` restart at `seq 0` / `captureOffsetMs 0`. If the capture is already live, `onLive` fires at once, so the talk cue comes right away.
  - `MicWarmer.take(): Capture?` returns the warm capture and cancels its release timer.
  - `startTx` uses `MicWarmer.take()` when available, otherwise starts a new `Capture` as today.

- [ ] **Step 1: Implement**

- [ ] **Step 2: Build and verify on the Pixel with the debug screen (Task 17 moves it; until then, use the current spike screen)**

Run the build commands from `README.md`, then hold to talk with `prepareTransmitting()` called on press-in and `startTransmitting()` 230 ms later.
Expected: the relay `[latency]` line shows the sender's `mic − press` about 230 ms lower than before, and "one" is still heard first.

- [ ] **Step 3: Commit**

```bash
git add mobile/modules/expo-walkie-service
git commit -m "feat(android): pre-warm the mic on touch-down"
```

### Task 13: Missed-message notification

**Files:**
- Create: `.../walkieservice/MissedNotifier.kt`
- Modify: `.../walkieservice/WalkieFcmService.kt`
- Test: `.../src/test/.../MissedNotifierTest.kt`

**Interfaces:**
- Consumes: the FCM data `{type:"missed", senderId, senderName, count}` from Task 8.
- Produces:
  - `fun missedText(senderName: String, count: Int): String`: `"Missed message from Mia"` when the count is ≤ 1, `"3 missed messages from Mia"` otherwise.
  - `MissedNotifier.post(ctx, senderId, senderName, count)`:
    - Uses the channel `"missed"` (name "Missed messages") at default importance.
    - The notification id is `senderId.hashCode()`, so each sender has one notification that updates in place.
    - Auto-cancels when tapped, and the tap opens `Intent(ACTION_VIEW, Uri.parse("talkie://friend/$senderId"))` with the app package set.
  - `WalkieFcmService`: when `type == "missed"` it posts the notification and returns without starting the service. A message with no `type` is a live wake, as today.

- [ ] **Step 1: Write the failing test** (asserting both strings above)

- [ ] **Step 2: Run it to make sure it fails**

Run: `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest`
Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mobile/modules/expo-walkie-service
git commit -m "feat(android): missed-message notification"
```

## App

### Task 14: Dependencies and blob geometry

**Files:**
- Modify: `mobile/package.json` (via the commands below)
- Create: `mobile/src/blob/catalog.ts`, `mobile/src/blob/geometry.ts`
- Test: `mobile/src/blob/geometry.test.ts`

**Interfaces:**
- Produces:
  - `COLORS`, `EYES`, `SHAPES: Record<ShapeId, Harmonic[]>` with `type Harmonic = [k: number, amp: number, phase: number]`. The values are the prototype's `SHAPES`, verbatim.
  - `type Avatar = { color: string; eyes: EyeId; shape: ShapeId }`
  - `shapePath(h: Harmonic[], t?: number, wobble?: number): string`. It is a worklet (it starts with `'worklet'`), using the prototype's 36-point Catmull-Rom algorithm in a 100×100 box: center (50,52), base radius 40.
  - `eyeParts(eyes: EyeId, ink: string): EyePart[]` with `type EyePart = { kind: "circle"; cx; cy; r; fill } | { kind: "ellipse"; cx; cy; rx; ry; fill } | { kind: "capsule"; x; y; w; h; rotate; fill } | { kind: "stroke"; d; width; color }`. The coordinates are the prototype's `EYES`, verbatim.
  - `inkFor(color: string): "#ffffff" | "#1d1e22"`: luminance < 0.5 → white.
  - `lighten(hex: string, t: number): string`

- [ ] **Step 1: Install the dependencies**

Run: `cd mobile && npx expo install @shopify/react-native-skia expo-secure-store expo-audio && npm install zustand`
Expected: `package.json` lists all four.

- [ ] **Step 2: Write the failing tests**

```ts
test("every shape path is closed and deterministic", () => {
  for (const h of Object.values(SHAPES)) { const d = shapePath(h); expect(d.startsWith("M")).toBe(true); expect(d.endsWith("Z")).toBe(true); expect(shapePath(h)).toBe(d); }
});
test("no wobble → time-independent", () => expect(shapePath(SHAPES.bean, 3)).toBe(shapePath(SHAPES.bean, 0)));
test("wobble changes the outline", () => expect(shapePath(SHAPES.bean, 1, 1)).not.toBe(shapePath(SHAPES.bean, 1, 0)));
test("ink", () => { expect(inkFor("#2b2c31")).toBe("#ffffff"); expect(inkFor("#ffb547")).toBe("#1d1e22"); });
test("lighten", () => expect(lighten("#000000", 0.1)).toBe("#1a1a1a"));
test("every eye style has parts", () => { for (const e of EYES) expect(eyeParts(e, "#000").length).toBeGreaterThan(0); });
test("catalog matches the relay", () => { expect(COLORS).toEqual(["#ff6b4a","#ffb547","#b9dd55","#3ccf9e","#4aa8ff","#7b6cff","#ff6fa8","#c9b39a","#2b2c31"]); });
```

- [ ] **Step 3: Run them to make sure they fail**

Run: `cd mobile && bun test src/blob`
Expected: FAIL.

- [ ] **Step 4: Implement**

- [ ] **Step 5: Run the tests and make sure they pass**

Run: `cd mobile && bun test src/blob && npx tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 6: Commit**

```bash
git add mobile/package.json mobile/package-lock.json mobile/src/blob
git commit -m "feat(app): blob catalog + shape geometry"
```

### Task 15: The `<Blob>` component

**Files:**
- Create: `mobile/src/blob/Blob.tsx`

**Interfaces:**
- Consumes: Task 14.
- Produces: `<Blob avatar={Avatar} size={number} level?={SharedValue<number>} phase?={number} squeeze?={SharedValue<number>} />`
  - It draws a Skia `Canvas` of `size × size`: the path filled with a vertical linear gradient from `lighten(color, 0.1)` to `color`, and the eyes in `inkFor(color)`. The "wide" and "cyclops" styles have white eyeballs with `#1d1e22` pupils.
  - Breathing and blinking follow Global Constraints, offset by `phase`.
  - When `level.value > 0.02`, the outline is `shapePath(h, t, level)` per frame (`useFrameCallback` / derived value) and the breathing pauses. `squeeze` (0..1) scales the blob down by up to 6% for the "getting ready" state.

- [ ] **Step 1: Implement**

- [ ] **Step 2: Check it visually**

Temporarily render all 6 shapes × 2 colors × 8 eye styles in a scroll view on the Pixel (`npx expo prebuild --platform android --clean`, then build and install as in `README.md`, because Skia is native). Drive `level` from a slider.
Expected: it matches the prototype (flat, no shadows); the wobble only shows when level > 0; nothing drifts. Delete the temporary screen afterwards.

- [ ] **Step 3: Commit**

```bash
git add mobile/src/blob/Blob.tsx
git commit -m "feat(app): Skia blob with breathe, blink, voice wobble"
```

### Task 16: API client, identity, events, store

**Files:**
- Create: `mobile/src/api/client.ts`, `mobile/src/api/events.ts`, `mobile/src/state/identity.ts`, `mobile/src/state/store.ts`, `mobile/src/state/boot.ts`, `mobile/src/config.ts`
- Test: `mobile/src/state/boot.test.ts`

**Interfaces:**
- Consumes: the relay API (Tasks 3–6), and the event shapes from Task 3's `ServerEvent`, mirrored in TS.
- Produces:
  - `config.ts`: `RELAY_URL = "wss://talkie.jonathanb.dk"`, `SECRET = process.env.EXPO_PUBLIC_TALKIE_SECRET ?? ""`, and `httpBase(): string` (`wss` → `https`).
  - `createApi({ baseUrl, secret, getToken }): Api` with these methods:
    - `createUser(p: Profile)`, `me()`, `updateMe(patch)`
    - `addFriend(code)`, `friends()`
    - `messages(friendId, before?)`, `markHeard(msgId)`
    - `audioSource(msgId): { uri: string; headers: Record<string, string> }`
    - Non-2xx responses throw `ApiError { status: number; code: string }`.
  - `loadIdentity(): Promise<{ id: string; token: string } | null>`, `saveIdentity(i)`, `clearIdentity()`. Secure-store key: `talkie.identity`.
  - `connectEvents({ url, token, onEvent, onOpen }): () => void`, with reconnect backoff 1 s → 30 s.
  - `type Me = PublicUser & { code: string }`, `type Friend = FriendSummary` (mirrors of the relay types).
  - `useStore` (zustand):
    - `{ me: Me | null; friends: Friend[]; order: string[]; threads: Record<string, MessageRow[]>; mode: Mode; focusedId: string | null }`
    - Actions: `setMode`, `focus(id)`, `unfocus()`, `bump(id)`, `applyEvent(e)`, `setFriends(list)`.
    - `type Mode = "name" | "make" | "field" | "focus" | "me" | "edit" | "add"`
  - `boot(deps: { api; identity; walkie; now? }): Promise<"onboarding" | "ready">`:
    - No identity → `"onboarding"`.
    - Identity but `me()` returns 401 → `clearIdentity()` and `"onboarding"`.
    - Otherwise → `walkie.configure({ relayUrl, deviceId: id, secret, displayName: name, token })`, load friends, and return `"ready"`.

- [ ] **Step 1: Write the failing tests** (`boot.test.ts`, with fakes for `api`, `identity` and `walkie`)

```ts
test("no identity → onboarding", async () => {});
test("stored token rejected (401) → identity cleared, onboarding", async () => {});
test("valid identity → configure called with token, ready", async () => {});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd mobile && bun test src/state`
Expected: FAIL.

- [ ] **Step 3: Implement**

`applyEvent` handles the following, and it never stores per-frame levels (those are SharedValues in Task 19):
- `friend` → add the friend.
- `profile` → replace that friend's avatar.
- `message` `ended` / `discarded` → bump the order and update the open thread.
- `transcript` → fill the bubble.
- `heard` → recount unheard.

- [ ] **Step 4: Run the tests, plus a type check**

Run: `cd mobile && bun test src/state && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mobile/src/api mobile/src/state mobile/src/config.ts
git commit -m "feat(app): api client, identity, events, store"
```

### Task 17: The space (layout + field/focus/you states) and the debug route

**Files:**
- Create: `mobile/src/space/layout.ts`, `mobile/src/space/Space.tsx`, `mobile/src/space/FriendBlob.tsx`, `mobile/src/space/StatusPill.tsx`, `mobile/src/space/MeCard.tsx`
- Move: `mobile/src/app/index.tsx` → `mobile/src/app/debug.tsx` (adapt: drop the A/B/C/D identity picker; use the stored identity; pick the peer from friends; pass the token to `configure`)
- Create: `mobile/src/app/index.tsx` (renders `<Space/>`, using `boot()` from Task 16)
- Modify: `mobile/src/app/_layout.tsx` (`headerShown: false` on index)
- Test: `mobile/src/space/layout.test.ts`

**Interfaces:**
- Consumes: Tasks 14–16.
- Produces: `layout(mode: Mode, order: string[], focusedId: string | null, screen: { w: number; h: number }): Record<string, { x: number; y: number; size: number }>`, with the key `"me"` for you.
  - Coordinates are blob centers in a 320 × 660 design space, scaled by `w / 320` (x and size) and `h / 660` (y).
  - **field:** `me` at (286, 40, 30). Friends in recency order fill the slots `(160,292,120) (74,176,84) (248,190,88) (250,392,78) (72,404,76) (162,508,62) (158,96,54)`. Friends 8 and up get size 44 and fill extra non-overlapping positions inside the band y 120–560.
  - **focus:** the focused friend at (160, 136, 140). The others sit in a row at y 610, evenly spaced across x 14–306, at size 32 (shrinking to a minimum of 24 to fit). Only the 10 most recent appear.
  - **me / edit:** me at (160, 196, 150) for `me` and (160, 156, 130) for `edit`. Friends use the focus-row rule.
  - **name / make:** me at (160, 220, 120) for `name` and (160, 156, 130) for `make`. Friends are hidden.

- [ ] **Step 1: Write the failing tests**

```ts
test("field: most recent friend is center + biggest", () => {
  const l = layout("field", ["a","b","c"], null, { w: 320, h: 660 });
  expect(l.a).toEqual({ x: 160, y: 292, size: 120 });
});
test("12 friends: no two blobs overlap in the field", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `f${i}`); const l = layout("field", ids, null, { w: 390, h: 844 });
  const all = Object.values(l);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++)
    expect(Math.hypot(all[i].x - all[j].x, all[i].y - all[j].y)).toBeGreaterThanOrEqual((all[i].size + all[j].size) / 2);
});
test("focus: row fits the width with 12 friends", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `f${i}`); const l = layout("focus", ids, "f0", { w: 320, h: 660 });
  const row = ids.slice(1).filter((id) => l[id]);
  expect(row.length).toBe(10);
  for (const id of row) { expect(l[id].size).toBeGreaterThanOrEqual(24); expect(l[id].x - l[id].size / 2).toBeGreaterThanOrEqual(0); expect(l[id].x + l[id].size / 2).toBeLessThanOrEqual(320); }
});
test("scales to screen size", () => {
  const l = layout("field", ["a"], null, { w: 390, h: 844 });
  expect(l.a.x).toBeCloseTo(195); expect(l.a.y).toBeCloseTo(373.4, 1); expect(l.a.size).toBeCloseTo(146.25);
});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd mobile && bun test src/space`
Expected: FAIL.

- [ ] **Step 3: Implement `layout`**

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd mobile && bun test src/space`
Expected: PASS.

- [ ] **Step 5: Implement `Space`, `FriendBlob`, `StatusPill` and `MeCard`**

- Each blob animates `x`, `y` and `size` with `withTiming(600, Easing.bezier(0.22,1,0.36,1))`. Names (11.5 px, `#8d8e93`) sit under field blobs only.
- Tapping empty space → field. Android back → field (`BackHandler`) from focus / me / edit / add.
- In the field, if you have no friends, show "tap yourself to add a friend" near your blob.
- MeCard shows "your code", the code, "friends add you with this", and the buttons "edit my blob" / "add a friend". Tapping the code opens the share sheet (`Share.share`).
- Long-pressing your own blob for 600 ms → `router.push("/debug")`.

- [ ] **Step 6: Verify on the Pixel**

Run: prebuild, then build and install (README).
Expected: field → focus → field transitions are a single smooth move with no bounce; the debug screen still sends a message to a friend.

- [ ] **Step 7: Commit**

```bash
git add mobile/src/space mobile/src/app
git commit -m "feat(app): the single space: field, focus, you; debug route"
```

### Task 18: Onboarding, edit blob, add friend

**Files:**
- Create: `mobile/src/space/NameStep.tsx`, `mobile/src/space/BlobMaker.tsx`, `mobile/src/space/AddFriend.tsx`, `mobile/src/space/permissions.ts`
- Modify: `mobile/src/space/Space.tsx`

**Interfaces:**
- Consumes: `api.createUser`, `api.updateMe`, `api.addFriend`, `saveIdentity`, `Walkie.configure`, `Walkie.getBatteryOptimizationStatus`, `Walkie.openBatteryOptimizationSettings`.
- Produces: the `name` → `make` → field flow, `edit`, and `add`, all inside `Space` (no new routes).
  - **NameStep:** "what do your friends call you?", a pill input (max 16), and a → button.
  - **BlobMaker:** your name, then the rows "color" (9 swatches, 22 px), "eyes" (8 chips) and "shape" (6 chips), then "that's me". Each change redraws the blob and gives a 380 ms wobble (drive `level` with a short timing curve). In `make` mode, "that's me" calls `createUser`, saves the identity, configures the native module, asks for permissions, enters the field and shows the "your code is …" pill for 2.4 s. In `edit` mode it calls `updateMe`.
  - **`requestPermissions(): Promise<void>`** asks for RECORD_AUDIO and POST_NOTIFICATIONS (API 33+), the same calls the spike makes. If the battery is `optimized`, a StatusPill offers "let Talkie run in the background", which opens the settings.
  - **AddFriend:** a code input and "add". Success → the friend appears in the field. Errors show as a pill: `unknown_code` → "no one has that code", `own_code` → "that's your code", `already_friends` → "you're already friends", network → "couldn't reach Talkie".

- [ ] **Step 1: Implement**

- [ ] **Step 2: Verify on the Pixel + emulator**

First run on both: make two different blobs, add each other by code, typing it in lowercase with spaces on one side.
Expected: both fields show the other blob within a second (the `friend` event); editing a blob on one device updates it on the other.

- [ ] **Step 3: Commit**

```bash
git add mobile/src/space
git commit -m "feat(app): onboarding, blob maker, add friend"
```

### Task 19: Talking and live wobble

**Files:**
- Create: `mobile/src/talk/hold.ts`, `mobile/src/talk/useTalk.ts`, `mobile/src/talk/levels.ts`
- Modify: `mobile/src/space/FriendBlob.tsx`, `mobile/src/space/Space.tsx`
- Test: `mobile/src/talk/hold.test.ts`

**Interfaces:**
- Consumes: `Walkie.prepareTransmitting`, `cancelPrepare`, `startTransmitting`, `stopTransmitting`, and the events `onTalkCue`, `onLevel`, `onIncomingTransmission`, `onTransmissionEnded` (Tasks 11–12).
- Produces:
  - `createHold(o: { thresholdMs: number; setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (h: unknown) => void; onPrepare(): void; onStart(): void; onStop(): void; onCancel(): void; onTap(): void }): { down(): void; up(): void; leave(): void }`
  - `levelFor(userId: string): SharedValue<number>`, `squeezeFor(userId: string): SharedValue<number>`
  - `useTalk(friendId: string)` returns the press handlers for a `FriendBlob`.

- [ ] **Step 1: Write the failing tests**

```ts
test("tap: prepare, cancel, tap — never start", () => {});
test("hold: start fires at 230 ms; up → stop", () => {});
test("leave during hold → stop; leave before threshold → cancel, no tap", () => {});
test("down twice without up is ignored", () => {});
```

- [ ] **Step 2: Run them to make sure they fail**

Run: `cd mobile && bun test src/talk`
Expected: FAIL.

- [ ] **Step 3: Implement `hold.ts`**

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `cd mobile && bun test src/talk`
Expected: PASS.

- [ ] **Step 5: Wire it up**

- **Sending:**
  - Press-in → `prepareTransmitting`.
  - At the threshold → `startTransmitting(friendId)`, and `squeezeFor(friend)` animates to 1.
  - `onTalkCue` → squeeze back to 0, and the pill reads "{name} hears you".
  - `onLevel` with role `sender` → `levelFor(friend)` (the friend's blob wobbles with *your* voice, as in the prototype).
  - Release → `stopTransmitting`, then `bump(friend)`. In the field, the pill reads "sent to {name}" for 1.2 s. In focus, a "…" bubble appears.
- **Receiving:**
  - `onIncomingTransmission` → remember msgId → from.
  - `onLevel` with role `receiver` → `levelFor(from)`.
  - Outside that friend's focus, the pill shows "{name}" while they talk.

- [ ] **Step 6: Verify on the Pixel + emulator**

Expected:
- A tap opens focus and nothing reaches the other phone (the relay logs no `[tx]`).
- A hold talks, and "one" is heard.
- The blob wobbles only while sound is playing.
- The sender moves to the most-recent slot.

- [ ] **Step 7: Commit**

```bash
git add mobile/src/talk mobile/src/space
git commit -m "feat(app): hold to talk, live voice wobble"
```

### Task 20: Thread, replay, unheard, deep link

**Files:**
- Create: `mobile/src/space/Thread.tsx`, `mobile/src/space/Bubble.tsx`, `mobile/src/talk/replay.ts`, `mobile/src/space/UnheardDrop.tsx`, `mobile/src/app/friend/[id].tsx`

**Interfaces:**
- Consumes: `api.messages`, `api.audioSource`, `api.markHeard`, store threads, `levelFor`.
- Produces:
  - **Thread:** an inverted list under the focused blob (top ≈ 236/660 of the height, bottom ≈ 92/660). It pages older messages with `before` = the oldest `startedAt`.
  - **Bubble:** 14 px text, 20 px radius, their bubble tinted / mine `#eae9e5`, duration in 11 px `#9a9b9f` (with " · you" on mine).
    - The transcript shows "…" while pending, "no transcript" for `none` / `failed`, and "…" plus the duration while the message is still live.
    - Bubbles enter with opacity + translateY 10 → 0 over 400 ms.
  - **`replay(msg: MessageRow, onLevel: (v: number) => void): { stop(): void }`:**
    - Plays the WAV through `expo-audio` using `audioSource` (with headers).
    - Samples `levels[floor(currentTime * 20)] / 255` into `onLevel`.
    - While playing, the bubble fills left to right with `rgba(0,0,0,.06)`.
    - When it finishes on a message from them that wasn't heard yet → `api.markHeard`.
  - **UnheardDrop:** a 10 px dot in the friend's color beside their blob whenever `unheard > 0`, slowly orbiting once per 5 s. It disappears when the count reaches 0.
  - **`app/friend/[id].tsx`:** sets `focus(id)`, then `router.replace("/")`. This is the target of the missed-message notification.

- [ ] **Step 1: Implement**

- [ ] **Step 2: Verify on the Pixel + emulator**

Expected:
- Old messages load and scroll; a transcript appears a few seconds after a message ends (with `OPENAI_API_KEY` set on the relay).
- A replay wobbles the friend's blob in time with the voice.
- The droplet shows after a missed message and clears after a replay.
- With the Pixel in airplane mode, a message sent to it shows the "Missed message from …" notification once it's back online, and tapping it opens that friend's focus.

- [ ] **Step 3: Commit**

```bash
git add mobile/src/space mobile/src/talk mobile/src/app
git commit -m "feat(app): history, replay, unheard droplet, missed deep link"
```

## Ship

### Task 21: Release APK and hand-off

**Files:**
- Create: `mobile/plugins/withReleaseSigning.js` (config plugin: reads the keystore path and passwords from `secrets/release.properties`, and sets `signingConfigs.release` in `android/app/build.gradle`)
- Modify: `mobile/app.json` (register the plugin), `README.md` (release build + "update by installing over, never uninstall", the `OPENAI_API_KEY` on the VPS, the inject usage)

- [ ] **Step 1: Ask Jonathan to create the keystore**

```bash
keytool -genkeypair -v -keystore secrets/release.keystore -alias talkie -keyalg RSA -keysize 2048 -validity 10000
```

Jonathan writes `secrets/release.properties` himself, and backs both files up outside the repo (`secrets/` is git-ignored). Never generate, print or commit the passwords.

- [ ] **Step 2: Implement the plugin and build**

Run: `cd mobile && npx expo prebuild --platform android --clean && cd android && ./gradlew :app:assembleRelease`
Expected: `app/build/outputs/apk/release/app-release.apk`, signed. `apksigner verify --print-certs` shows the talkie cert.

- [ ] **Step 3: Full check on the release build (Pixel + emulator), with both devices freshly onboarded**

Expected: everything from Tasks 18–20 works without Metro running.

- [ ] **Step 4: Commit, and stop for Jonathan**

```bash
git add mobile/plugins mobile/app.json README.md
git commit -m "chore: signed release build for friends"
```

Then stop. Jonathan sets `OPENAI_API_KEY` in the VPS environment and decides when to merge `friends-field` into `main`, which deploys the relay and breaks the old PoC build, as intended.
