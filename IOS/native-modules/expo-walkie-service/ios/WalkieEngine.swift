import Foundation
import UIKit

/// Native transport only. All screens, gestures and animation are the Android app's shared JS/Skia code.
@MainActor final class WalkieEngine {
    private let ptt = ApplePushToTalk.shared
    private var selectedPeer: String?
    private var starting = false
    let audio = AudioIO()
    let location = HomeLocation()
    var emit: (String, [String: Any]) -> Void
    private let control = RelayLink()
    private var api: RelayAPI?
    private var config: [String: String]?
    private var active = UIApplication.shared.applicationState == .active
    private var tx: URLSessionWebSocketTask?
    private var txReader: Task<Void, Never>?
    private var serial: Task<Void, Never>?
    private var ending: Task<Void, Never>?
    private var generation = UUID()
    private var msgID: String?
    private var to: String?
    private var latched: String?
    private var pcm = Data()
    private var seq: UInt32 = 0
    private var samples: UInt32 = 0
    private var queuedBytes = 0
    private var rx: URLSessionWebSocketTask?
    private var rxTask: Task<Void, Never>?
    private var rxID: String?
    private var rxFrom: String?
    private var pending: [[String: Any]] = []
    private var seen = Set<String>()
    private var soundFriend: String?
    private var txLevelAt: TimeInterval = 0
    private var rxLevelAt: TimeInterval = 0

    init(emit: @escaping (String, [String: Any]) -> Void) {
        self.emit = emit
        ptt.initialize()
        ptt.onToken = { [weak self] _ in self?.registerPushToken() }
        ptt.onLeave = { [weak self] token in self?.unregisterPushToken(token) }
        ptt.onBegin = { [weak self] in
            guard let self else { return }
            guard let peer = self.selectedPeer else { self.ptt.stop(); return }
            guard !self.starting, self.msgID == nil else { return }
            Task {
                do { _ = try await self.start(to: peer, live: self.latched == peer) }
                catch { self.stop(); self.error("E_PTT", error.localizedDescription) }
            }
        }
        ptt.onEnd = { [weak self] in self?.stop(stopSystem: false) }
        ptt.onError = { [weak self] error in self?.error("E_PTT", error.localizedDescription) }
        audio.onLevel = { [weak self] level in
            guard let self else { return }
            if let friend = soundFriend { self.emit("onLevel", ["msgId": "", "role": "sound", "friendId": friend, "level": level]) }
            else if let id = rxID, Date.timeIntervalSinceReferenceDate - rxLevelAt >= 0.045 || level == 0 {
                rxLevelAt = Date.timeIntervalSinceReferenceDate
                self.emit("onLevel", ["msgId": id, "role": "receiver", "level": level])
            }
        }
        audio.onReplayEnd = { [weak self] in
            guard let self else { return }
            if let friend = soundFriend { self.emit("onLevel", ["msgId": "", "role": "sound", "friendId": friend, "level": 0]) }
            soundFriend = nil; ptt.endReceive(); audio.deactivateIfIdle()
        }
        audio.onUnsafeRoute = { [weak self] in
            guard let self else { return }
            stop(); holdReceive(); audio.stopReplay()
            if let peer = latched { Task { try? await self.latch(to: peer, on: false) } }
        }
    }
    /// Rehydrate without leaving a channel restored by iOS or waiting for JavaScript.
    func restore() {
        guard config == nil, let data = Keychain.read("walkie.config"),
              let value = try? JSONDecoder().decode([String: String].self, from: data),
              let url = value["relayUrl"], let address = try? RelayAddress(url),
              let secret = value["secret"], !secret.isEmpty,
              let id = value["deviceId"], let token = value["token"] else { return }
        let client = RelayAPI(address: address, secret: secret)
        client.identity = Identity(id: id, token: token)
        api = client; config = value
        registerPushToken()
    }
    func registerPushToken() {
        guard let api, let identity = api.identity, let token = ptt.pushToken, ptt.joined else { return }
        Task {
            for attempt in 0..<3 {
                guard self.ptt.joined, self.ptt.pushToken == token else { return }
                do {
                    try await api.post("/register", ["deviceId": identity.id, "platform": "ios", "token": token,
                        "environment": ApplePushToTalk.pushEnvironment])
                    if !self.ptt.joined || self.ptt.pushToken != token {
                        try? await api.post("/unregister", ["deviceId": identity.id, "token": token])
                    }
                    return
                } catch {
                    if attempt == 2 { self.error("E_PTT_PUSH", "Background listening could not connect. Reopen Ping to retry.") }
                    else { try? await Task.sleep(nanoseconds: UInt64(attempt + 1) * 1_000_000_000) }
                }
                guard self.ptt.joined, self.ptt.pushToken == token else { return }
            }
        }
    }
    private func unregisterPushToken(_ token: String?) {
        guard let api, let identity = api.identity, let token else { return }
        Task { try? await api.post("/unregister", ["deviceId": identity.id, "token": token]) }
    }
    func incomingPush(_ object: [String: Any]) {
        restore()
        guard api != nil, let id = object["msgId"] as? String, let from = object["from"] as? String else {
            ptt.endReceive(); return
        }
        guard seen.insert(id).inserted else {
            if rxID == nil { ptt.endReceive() }
            return
        }
        if seen.count > 512 { seen = Set([id]) }
        pending.append(["msgId": id, "from": from, "senderName": object["senderName"] ?? from])
        receiveNext()
    }
    func enableListening() async throws {
        try await ptt.joinForListening()
        registerPushToken()
    }
    func configure(_ value: [String: String]) throws {
        guard let url = value["relayUrl"], let secret = value["secret"], !secret.isEmpty,
              let id = value["deviceId"], let token = value["token"], !id.isEmpty, !token.isEmpty else { throw PingFailure.missingSecret }
        if config == value { registerPushToken(); return }
        let connectionKeys = ["relayUrl", "secret", "deviceId", "token"]
        if let config, connectionKeys.contains(where: { config[$0] != value[$0] }) { shutdown() }
        let client = RelayAPI(address: try RelayAddress(url), secret: secret)
        client.identity = Identity(id: id, token: token)
        api = client; config = value
        try Keychain.write(JSONEncoder().encode(value), key: "walkie.config")
        registerPushToken()
        if active { connect() }
    }
    func configValue() -> [String: Any]? {
        guard let config else { return nil }
        var result: [String: Any] = config
        result["warmMode"] = UserDefaults.standard.bool(forKey: "walkie.warm")
        result["micSource"] = UserDefaults.standard.string(forKey: "walkie.micSource") ?? "voice"
        return result
    }
    func foreground(_ on: Bool) {
        active = on
        if on { if api != nil, !control.connected { connect() }; location.refresh(); registerPushToken() }
        else {
            // A suspended control socket is not proof the phone can receive. APNs wakes it.
            control.stop(); latched = nil
            if soundFriend != nil { audio.stopReplay(); soundFriend = nil; ptt.endReceive() }
        }
    }
    func setWarm(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: "walkie.warm")
        if !on {
            shutdown(); api = nil; config = nil
            Keychain.delete("walkie.config")
            return
        }
        if active, api != nil, !control.connected { connect() }
    }
    private func connect() {
        guard let api else { return }
        control.onAuthFailure = { [weak self] in self?.error("E_WARM_STOPPED", "Your relay identity expired. Reopen Ping.") }
        control.start(api: api, path: "/ctl") { [weak self] object in
            guard let self else { return }
            switch object["type"] as? String {
            case "incoming":
                guard let id = object["msgId"] as? String, seen.insert(id).inserted else { return }
                if seen.count > 512 { seen = Set([id]) }
                pending.append(object); receiveNext()
            case "latch":
                var event = object
                event.removeValue(forKey: "type")
                event["rejected"] = event["rejected"] ?? NSNull()
                emit("onLatch", event)
                if object["by"] as? String == config?["deviceId"] {
                    latched = object["on"] as? Bool == true ? object["with"] as? String : nil
                    if latched == nil { stop() }
                }
            case "error": error("E_WARM_STOPPED", object["message"] as? String ?? "relay error")
            default: break
            }
        }
    }
    func shutdown() {
        unregisterPushToken(ptt.pushToken)
        stop(); ptt.leave(); selectedPeer = nil; latched = nil; control.stop(); holdReceive(); pending = []
        audio.stopReplay(); audio.deactivateIfIdle()
    }
    func start(to peer: String, live: Bool) async throws -> [String: String] {
        if let ending { await ending.value }
        guard (active || ptt.transmitting), !starting, let api, let config, msgID == nil else { throw PingFailure.disconnected }
        starting = true
        defer { starting = false }
        selectedPeer = peer
        let ticket = UUID(); generation = ticket
        guard await audio.permission() else { throw PingFailure.microphoneDenied }
        guard generation == ticket, (active || ptt.transmitting) else { throw PingFailure.disconnected }
        if !control.connected { connect() }
        // Wait for the foreground control handshake so presence and incoming audio are ready.
        for _ in 0..<50 {
            if control.connected { break }
            try await Task.sleep(nanoseconds: 100_000_000)
            guard generation == ticket, (active || ptt.transmitting) else { throw PingFailure.disconnected }
        }
        guard control.connected else { throw PingFailure.disconnected }
        do {
            if !ptt.transmitting || ptt.stopping { try await ptt.begin() }
            else {
                for _ in 0..<100 {
                    if ptt.audioActive { break }
                    try await Task.sleep(nanoseconds: 50_000_000)
                }
            }
            guard generation == ticket, ptt.audioActive, ptt.transmitting else { throw PingFailure.disconnected }
        } catch { stop(); throw error }
        let socket = api.socket("/tx")
        let id = UUID().uuidString.lowercased()
        tx = socket; msgID = id; to = peer; seq = 0; samples = 0; pcm = Data(); queuedBytes = 0
        let press = Date().timeIntervalSince1970 * 1000
        let object: [String: Any] = ["type": "start", "msgId": id, "from": config["deviceId"]!, "to": peer,
            "codec": "pcm16/16000", "clientPressAt": press, "senderName": config["displayName"] ?? "",
            "mode": latched == peer ? "live" : "message"]
        do {
            try await socket.send(.string(String(decoding: JSONSerialization.data(withJSONObject: object), as: UTF8.self)))
            guard generation == ticket, (active || ptt.transmitting) else { throw PingFailure.disconnected }
            txReader = Task { [weak self] in
                do {
                    while !Task.isCancelled {
                        if case let .string(text) = try await socket.receive(),
                           let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                           object["type"] as? String == "error" { throw PingFailure.server(400, object["message"] as? String ?? "send_failed") }
                    }
                } catch {
                    guard let self, generation == ticket else { return }
                    self.error("E_TX_SOCKET", error.localizedDescription); stop()
                }
            }
            try audio.startCapture { [weak self] bytes, level in
                guard let self, generation == ticket, msgID == id else { return }
                if Date.timeIntervalSinceReferenceDate - txLevelAt >= 0.045 {
                    txLevelAt = Date.timeIntervalSinceReferenceDate
                    emit("onLevel", ["msgId": id, "role": "sender", "level": level])
                }
                pcm.append(bytes)
                while pcm.count >= 640 {
                    let chunk = Data(pcm.prefix(640)); pcm.removeFirst(640)
                    enqueue(chunk, socket: socket, ticket: ticket)
                }
            }
            emit("onTalkCue", ["msgId": id])
            emit("onLatencyMarks", ["msgId": id, "role": "sender", "marks": ["press": press, "micLive": Date().timeIntervalSince1970 * 1000]])
            return ["msgId": id]
        } catch { stop(); throw error }
    }
    private func enqueue(_ bytes: Data, socket: URLSessionWebSocketTask, ticket: UUID) {
        guard queuedBytes < 512_000 else { pcm = Data(); stop(); error("E_TX_SOCKET", "Connection too slow"); return }
        let frame = AudioFrame(sequence: seq, offsetMs: samples / 16, pcm: bytes).encoded()
        seq &+= 1; samples &+= UInt32(bytes.count / 2); queuedBytes += frame.count
        let previous = serial
        serial = Task { [weak self] in
            await previous?.value
            do { try await socket.send(.data(frame)) }
            catch { if let self, generation == ticket { self.error("E_TX_SOCKET", error.localizedDescription); stop() } }
            if let self, generation == ticket { queuedBytes -= frame.count }
        }
    }
    func stop(stopSystem: Bool = true) {
        if stopSystem { ptt.stop() }
        audio.stopCapture()
        if let tx, !pcm.isEmpty { let tail = pcm; pcm = Data(); enqueue(tail, socket: tx, ticket: generation) }
        generation = UUID(); pcm = Data()
        guard let socket = tx else { return }
        let id = msgID
        tx = nil; msgID = nil; to = nil
        let pending = serial; serial = nil
        let reader = txReader; txReader = nil
        ending = Task {
            await pending?.value
            try? await socket.send(.string("{\"type\":\"end\"}"))
            socket.cancel(with: .normalClosure, reason: nil); reader?.cancel()
            if let id { emit("onLevel", ["msgId": id, "role": "sender", "level": 0]) }
            audio.deactivateIfIdle()
        }
    }
    func latch(to peer: String, on: Bool) async throws {
        try await control.send(["type": "latch", "with": peer, "on": on])
        latched = on ? peer : nil
        if on, to == peer {
            // The held utterance ends and the next recording belongs to the confirmed live stretch.
            stop()
            Task {
                try? await Task.sleep(nanoseconds: 150_000_000)
                guard active, latched == peer else { return }
                do { _ = try await start(to: peer, live: true) }
                catch { self.error("E_TX_SOCKET", error.localizedDescription); try? await self.latch(to: peer, on: false) }
            }
        } else if !on { stop() }
    }
    private func receiveNext() {
        guard rxID == nil, !pending.isEmpty, let api else { return }
        let object = pending.removeFirst()
        guard let id = object["msgId"] as? String, let from = object["from"] as? String else { receiveNext(); return }
        let socket = api.socket("/rx/\(id)")
        rx = socket; rxID = id; rxFrom = from
        var event: [String: Any] = ["msgId": id, "from": from, "senderName": object["senderName"] ?? from]
        if let live = object["live"] { event["live"] = live }
        emit("onIncomingTransmission", event)
        let allowed = mayPlay() && (latched == nil || latched == from)
        recordDecision(id, allowed: allowed)
        rxTask = Task { [weak self] in
            guard let self else { return }
            var received = false, truncated = false
            do {
                if allowed {
                    audio.stopReplay(); soundFriend = nil
                    try await ptt.receive(name: object["senderName"] as? String ?? from)
                    guard !Task.isCancelled, rxID == id else { return }
                    try audio.startPlayback()
                }
                else {
                    emit("onTransmissionHeld", ["msgId": id, "from": from, "level": "buzz"])
                    UIImpactFeedbackGenerator(style: .soft).impactOccurred()
                }
                var sequence: UInt32 = 0
                while !Task.isCancelled {
                    switch try await socket.receive() {
                    case let .data(data):
                        let frame = try AudioFrame(data: data)
                        guard frame.sequence == sequence else { throw PingFailure.invalidFrame }
                        sequence &+= 1
                        if !frame.pcm.isEmpty { received = true }
                        if allowed {
                            while audio.pendingBuffers > 100 && !Task.isCancelled { try await Task.sleep(nanoseconds: 20_000_000) }
                            if !Task.isCancelled { audio.playPCM(frame.pcm) }
                        }
                    case let .string(text):
                        let control = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
                        if control?["type"] as? String == "error" { throw PingFailure.invalidResponse }
                        if control?["type"] as? String == "end" {
                            truncated = control?["truncated"] as? Bool ?? false
                            while audio.pendingBuffers > 0 && !Task.isCancelled { try await Task.sleep(nanoseconds: 20_000_000) }
                            guard !Task.isCancelled, rxID == id else { return }
                            await acknowledge(id, played: allowed && received)
                            finishReceive(id, truncated: truncated); return
                        }
                    @unknown default: break
                    }
                }
            } catch {
                if !Task.isCancelled { await acknowledge(id, played: false); self.error("E_RX_SOCKET", error.localizedDescription) }
            }
            finishReceive(id, truncated: true)
        }
    }
    private func acknowledge(_ id: String, played: Bool) async {
        guard let api, let identity = api.identity else { return }
        try? await api.post(played ? "/played" : "/held", ["deviceId": identity.id, "msgId": id])
    }
    private func finishReceive(_ id: String, truncated: Bool) {
        guard rxID == id else { return }
        audio.stopPlayback(); ptt.endReceive(); rx?.cancel(with: .normalClosure, reason: nil)
        rx = nil; rxID = nil; rxFrom = nil; rxTask = nil
        emit("onTransmissionEnded", ["msgId": id, "truncated": truncated])
        audio.deactivateIfIdle(); receiveNext()
    }
    private func holdReceive() {
        if let id = rxID {
            emit("onTransmissionHeld", ["msgId": id, "from": rxFrom ?? "", "level": "silent"])
            emit("onTransmissionEnded", ["msgId": id, "truncated": true])
            Task { await acknowledge(id, played: false) }
        }
        rxTask?.cancel(); rxTask = nil; rx?.cancel(with: .goingAway, reason: nil)
        audio.stopPlayback(); ptt.endReceive(); rxID = nil; rxFrom = nil; rx = nil
    }
    func setting(_ key: String, _ value: String, allowed: [String]) throws {
        guard allowed.contains(value) else { throw PingFailure.server(400, "bad_argument") }
        UserDefaults.standard.set(value, forKey: "walkie.\(key)")
    }
    private var preferences: PlaybackPreferences {
        get { UserDefaults.standard.data(forKey: "walkie.sleep").flatMap { try? JSONDecoder().decode(PlaybackPreferences.self, from: $0) } ?? PlaybackPreferences() }
        set { UserDefaults.standard.set(try? JSONEncoder().encode(newValue), forKey: "walkie.sleep") }
    }
    func setSleep(_ windows: [String: [String: Double]]) throws {
        func minute(_ day: String, _ key: String) throws -> Int {
            guard let n = windows[day]?[key], n.isFinite, n.rounded() == n, (0..<1440).contains(n) else { throw PingFailure.server(400, "bad_argument") }
            return Int(n)
        }
        var p = preferences
        p.weeknightStart = try minute("weeknight", "start"); p.weeknightEnd = try minute("weeknight", "end")
        p.weekendStart = try minute("weekend", "start"); p.weekendEnd = try minute("weekend", "end")
        guard p.weeknightStart != p.weeknightEnd, p.weekendStart != p.weekendEnd else { throw PingFailure.server(400, "bad_argument") }
        preferences = p
    }
    private func activeOverride() -> [String: Any]? {
        guard let value = UserDefaults.standard.dictionary(forKey: "walkie.override"), let kind = value["kind"] as? String else { return nil }
        if kind == "quietUntilHome" { return location.atHome ? nil : value }
        return (value["untilMs"] as? Double ?? 0) > Date().timeIntervalSince1970 * 1000 ? value : nil
    }
    func override(_ kind: String?, minutes: Double?) throws {
        guard let kind else { UserDefaults.standard.removeObject(forKey: "walkie.override"); return }
        guard ["loud", "quiet", "quietUntilHome"].contains(kind) else { throw PingFailure.server(400, "bad_argument") }
        if kind == "quietUntilHome", !location.hasHome { throw PingFailure.server(400, "no_home") }
        let duration = minutes ?? 60
        guard duration.isFinite, duration.rounded() == duration, (1...1440).contains(duration) else { throw PingFailure.server(400, "bad_argument") }
        var value: [String: Any] = ["kind": kind]
        if kind != "quietUntilHome" { value["untilMs"] = Date().timeIntervalSince1970 * 1000 + duration * 60_000 }
        UserDefaults.standard.set(value, forKey: "walkie.override")
        if kind != "loud" { holdReceive(); receiveNext() }
    }
    func safety() -> [String: Any] {
        let p = preferences
        var current = activeOverride()
        if current?["untilMs"] == nil, current != nil { current?["untilMs"] = NSNull() }
        return ["sleep": ["weeknight": ["start": p.weeknightStart, "end": p.weeknightEnd],
                          "weekend": ["start": p.weekendStart, "end": p.weekendEnd]],
                "bold": UserDefaults.standard.bool(forKey: "walkie.bold"), "hasHome": location.hasHome,
                "override": current as Any? ?? NSNull(), "onboarded": UserDefaults.standard.bool(forKey: "walkie.onboarded")]
    }
    private func mayPlay() -> Bool {
        guard !audio.interrupted, audio.volume > 0 else { return false }
        let kind = activeOverride()?["kind"] as? String
        if kind == "quiet" || kind == "quietUntilHome" { return false }
        if UserDefaults.standard.bool(forKey: "walkie.alwaysLoud") { return true }
        if preferences.isSleeping(Date()), !audio.headphones { return false }
        if kind == "loud" { return active || ptt.joined || audio.headphones }
        return active || ptt.joined || audio.headphones
    }
    func sound(_ json: String?, options: [String: String]?) async throws -> Bool {
        guard !starting, msgID == nil, rxID == nil, !audio.interrupted, audio.volume > 0 else { return false }
        let moment = options?["moment"] ?? "maker"
        guard moment == "maker" || mayPlay() else { return false }
        let recipe = try json.map { try JSONDecoder().decode(SoundRecipe.self, from: Data($0.utf8)) } ?? SoundRecipe()
        try await ptt.prepareReplay()
        soundFriend = options?["friendId"] ?? ""
        do { try audio.replay(SoundSynth.wav(recipe)); return true }
        catch { soundFriend = nil; ptt.endReceive(); throw error }
    }
    private func recordDecision(_ id: String, allowed: Bool) {
        let object: [String: Any] = ["msgId": id, "level": allowed ? "LOUD" : "BUZZ", "rule": "ios-push-to-talk",
                                   "nowMs": Date().timeIntervalSince1970 * 1000]
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        var rows = UserDefaults.standard.stringArray(forKey: "walkie.decisions") ?? []
        rows.append(String(decoding: data, as: UTF8.self))
        UserDefaults.standard.set(Array(rows.suffix(100)), forKey: "walkie.decisions")
    }
    private func error(_ code: String, _ message: String) { emit("onError", ["code": code, "message": message]) }
}

