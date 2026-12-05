import ExpoModulesCore
import UIKit

public final class WalkieModule: Module {
    private var service: WalkieEngine?
    @MainActor private func engine() -> WalkieEngine {
        if let service { return service }
        let value = WalkieEngine { [weak self] name, body in self?.sendEvent(name, body) }
        service = value
        return value
    }
    public func definition() -> ModuleDefinition {
        Name("ExpoWalkieService")
        Events("onPushToken", "onTalkCue", "onIncomingTransmission", "onTransmissionEnded",
               "onTransmissionHeld", "onLatencyMarks", "onLevel", "onError", "onLatch")
        OnAppBecomesActive { Task { @MainActor in self.engine().foreground(true) } }
        OnAppEntersBackground { Task { @MainActor in self.engine().foreground(false) } }
        OnDestroy { Task { @MainActor in self.service?.shutdown(); self.service = nil } }

        // Read-only synchronous bootstrap: preserves credentials from the first native build.
        Function("getConnection") { () -> [String: String] in
            var value = ["relayUrl": UserDefaults.standard.string(forKey: "relayURL") ?? "wss://ping-relay.jonathanb.dk"]
            value["secret"] = Keychain.read("relay-secret").flatMap { String(data: $0, encoding: .utf8) } ?? ""
            return value
        }
        Function("getLegacyIdentity") { () -> [String: String]? in
            let url = UserDefaults.standard.string(forKey: "relayURL") ?? "wss://ping-relay.jonathanb.dk"
            guard let data = Keychain.read("identity:\(url)"), let id = try? JSONDecoder().decode(Identity.self, from: data) else { return nil }
            return ["id": id.id, "token": id.token]
        }
        Function("clearLegacyIdentity") {
            let url = UserDefaults.standard.string(forKey: "relayURL") ?? "wss://ping-relay.jonathanb.dk"
            Keychain.delete("identity:\(url)")
        }
        AsyncFunction("configure") { (config: [String: String]) async throws in try await self.engine().configure(config) }
        AsyncFunction("getConfig") { () async -> [String: Any]? in await self.engine().configValue() }
        AsyncFunction("requestPermissions") { () async -> Bool in await self.engine().audio.permission() }
        AsyncFunction("requestSafetyPermissions") { () async -> [String: Bool] in
            let granted = await self.engine().location.permission()
            return ["location": granted, "nearby": true]
        }
        AsyncFunction("startTransmitting") { (to: String, live: Bool) async throws -> [String: String] in
            do { return try await self.engine().start(to: to, live: live) }
            catch PingFailure.microphoneDenied { throw MicPermissionException() }
        }
        AsyncFunction("stopTransmitting") { () async in await self.engine().stop() }
        AsyncFunction("setLatched") { (to: String, on: Bool) async throws in try await self.engine().latch(to: to, on: on) }
        AsyncFunction("prepareTransmitting") { () async in _ = await self.engine() }
        AsyncFunction("cancelPrepare") {}
        AsyncFunction("setWarmMode") { (on: Bool) async in await self.engine().setWarm(on) }
        AsyncFunction("setMicSource") { (source: String) async throws in try await self.engine().setting("micSource", source, allowed: ["voice", "mic"]) }
        AsyncFunction("getLoudness") { () -> String in UserDefaults.standard.string(forKey: "walkie.loudness") ?? "loud" }
        AsyncFunction("setLoudness") { (level: String) async throws in try await self.engine().setting("loudness", level, allowed: ["quiet", "normal", "loud", "max"]) }
        AsyncFunction("getAlwaysLoud") { UserDefaults.standard.bool(forKey: "walkie.alwaysLoud") }
        AsyncFunction("setAlwaysLoud") { (on: Bool) in UserDefaults.standard.set(on, forKey: "walkie.alwaysLoud") }
        AsyncFunction("getBatteryOptimizationStatus") { "unknown" }
        AsyncFunction("openBatteryOptimizationSettings") {} // No Android battery exemption on iOS.
        AsyncFunction("setSleep") { (windows: [String: [String: Double]]) async throws in try await self.engine().setSleep(windows) }
        AsyncFunction("getSafety") { () async -> [String: Any] in await self.engine().safety() }
        AsyncFunction("setBold") { (on: Bool) in UserDefaults.standard.set(on, forKey: "walkie.bold") }
        AsyncFunction("setSafetyOnboarded") { (on: Bool) in UserDefaults.standard.set(on, forKey: "walkie.onboarded") }
        AsyncFunction("markHomeHere") { () async -> Bool in await self.engine().location.markHome() }
        AsyncFunction("setOverride") { (kind: String?, minutes: Double?) async throws in try await self.engine().override(kind, minutes: minutes) }
        AsyncFunction("setFriendSounds") { (map: [String: String]) in UserDefaults.standard.set(map, forKey: "walkie.sounds") }
        AsyncFunction("playSoundId") { (recipe: String, options: [String: String]?) async throws -> Bool in
            try await self.engine().sound(recipe, options: options)
        }
        AsyncFunction("playSampleSound") { () async throws -> Bool in
            try await self.engine().sound(nil, options: ["moment": "maker"])
        }
        AsyncFunction("getRecentDecisions") { (count: Int) -> [String] in
            Array((UserDefaults.standard.stringArray(forKey: "walkie.decisions") ?? []).suffix(max(0, min(500, count))).reversed())
        }
        AsyncFunction("clearHeld") { (_: String) in }
        Function("setReplayVolume") { (_: Bool) in } // System volume remains under the user's control.
    }
}

private final class MicPermissionException: Exception {
    override var reason: String { "Allow the microphone in Settings to talk." }
    override var code: String { "E_NO_MIC_PERMISSION" }
}
