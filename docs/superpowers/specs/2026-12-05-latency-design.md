# Talkie latency pass — design

Status: approved · 2026-12-05 · builds on [v0 design](2026-12-05-talkie-v0-design.md)

## Intent

There's no specific bug. The goal is to make messages arrive and start noticeably faster, measured rather than guessed. Today the only real data is 3 cold wakes over the VPS: press → first audio took 650–790 ms (median 667). The sender side has never been measured on a real device: every trial used the inject script.

Where the cold-wake time goes today (3 trials, ms):

| Segment | Range | Cause |
|---|---|---|
| press → relay | 19–23 | inject keeps its socket open (a real sender opens a fresh one: unmeasured) |
| relay → push | 76–149 | relay waits for the FCM HTTP response |
| push → woken | 137–198 | FCM delivery (mostly out of our hands) |
| woken → rx open | 292–356 | fresh DNS + TCP + TLS + WS upgrade from a just-started process, after the service starts |
| rx open → audio | 74–108 | replay backlog arriving + 150 ms pre-roll |

## Goals, non-goals, anti-goals

- **Goals:** cold-wake press → first audio median **≤ 450 ms** on Wi-Fi (inject → Pixel killed+locked). Real-sender press → relay at about one network one-way trip. Talk-cue wait (`senderMicWait`) measured on the Pixel, then cut. Listeners hear the message closer to live during long messages.
- **Non-goals:** warm mode as the default (approach B, rejected 2026-12-05), Opus, iOS, the delivery-queue semantics.
- **Anti-goals:** losing the first word (`seq0 played` must stay 20/20), holding the mic or a socket open while the app is in the background, any drop in delivery rate.

## Approaches (picked 2026-12-05: A + C, not B)

- **A. Trim the cold-wake path** (picked): remove setup work and waiting from the existing path. Estimated 650–790 → 400–500 ms. No battery or policy cost.
- **B. Warm mode by default** (rejected): ~200–300 ms, but an always-on service and persistent notification. That's an anti-goal in the v0 design.
- **C. Sender-side responsiveness** (picked): faster talk cue and a pre-connected send socket. Felt on every message, warm or cold, and an earlier "start" also makes the push leave sooner.

## Design

**0. Benchmark first.** Everything else is kept only if this shows it helps.
- Relay: authed `GET /metrics/recent?n=N` returns the last N completed breakdowns.
- `server/scripts/bench.ts`: runs N inject trials spaced out (default 20, ≥ 10 s apart so the receiver goes back to sleep), then prints median / p90 / max per segment and the `seq0 played` count. `--summary-only` summarizes the last N messages, for manual trials sent from the Pixel.
- Record a baseline before any change, and a row per change, in a results table in this doc.

**A1. Relay → push.** No setup on the hot path: refresh the FCM OAuth token in the background before it expires (today the exchange runs inline once an hour), and keep the HTTPS connection to `fcm.googleapis.com` warm (periodic cheap request; mechanism is the builder's call).

**A2. Woken → rx open.** Start opening `/rx/:msgId` inside `WalkieFcmService.onMessageReceived`, in parallel with starting the foreground service; the service adopts the already-connecting socket and its buffered frames. Also try an OkHttp `Dns` that falls back to the relay's last-known IP (stored in Prefs) so a cold process skips the DNS lookup. Keep each part only if the benchmark shows a gain.

**A3. Rx open → audio.** Adaptive pre-roll: when frames arrive faster than real time (the replay backlog), start playing after ~2–3 frames instead of 150 ms. Keep the full pre-roll for a live tail that's arriving at real time.

**A4. Catch up to live (my call, easy to drop).** A cold-wake listener starts ~0.5–0.8 s behind the speaker and stays that far behind for the whole message. While the backlog exceeds ~200 ms, play at up to 1.1× (`AudioTrack.setPlaybackParams`, pitch preserved) until caught up. It doesn't change time-to-first-audio, but long messages feel live.

**C1. Pre-connected send socket.** While the app is in the foreground, keep one idle authed `/tx` socket open (OkHttp pings keep it alive). On press, send `start` on it immediately and open a fresh spare after. Close it when the app goes to the background. The relay protocol is unchanged: `start` is already the first text frame. `start` is sent straight from the button handler (`startTransmitting`), before the foreground service spins up, so the wake push leaves the relay one network hop after touch-down (added 2026-12-05).

**Not doing: speculative pre-wake** (pushing to the friend when the sender opens the app or picks them, before any press). Android demotes apps whose high-priority FCM messages don't lead to anything user-visible, which would slow down real wakes. It's also warm mode's battery cost through the back door.

**C2. Faster talk cue.** First measure `senderMicWait` on the Pixel. Then try, keeping only what helps: firing the cue when `startRecording` succeeds rather than after the first full 20 ms read; constructing the `AudioRecord` ahead of time while the app is in the foreground (without `startRecording`, so the mic isn't live); and comparing the `VOICE_COMMUNICATION` and `MIC` sources (echo-cancellation setup can be slow). Never record before the press.

## Verification

Per change: 20 cold-wake inject trials (Pixel killed + locked, Wi-Fi), plus 10 manual sends from the Pixel for C1/C2. Pass: the targets above, `seq0 played` 20/20, and no missed deliveries. Kotlin unit tests for the adaptive pre-roll and catch-up logic (JitterBuffer/Player), and Bun tests for the new endpoint and the FCM token refresh.

## Left to the builder

The FCM keep-warm mechanism, the exact adaptive pre-roll thresholds, the catch-up rate curve, how the FCM service hands its socket to the service, and the order of A/C changes after the baseline.
