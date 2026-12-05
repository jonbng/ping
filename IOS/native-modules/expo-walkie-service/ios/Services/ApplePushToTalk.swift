import AVFoundation
import PushToTalk
import UIKit
import ExpoModulesCore

/// Apple owns the live audio session; the relay still carries the encoded audio.
@MainActor final class ApplePushToTalk: NSObject, PTChannelManagerDelegate, PTChannelRestorationDelegate {
    static let shared = ApplePushToTalk()
    private var manager: PTChannelManager?
    private var initialization: Task<Void, Never>?
    private var failure: Error?
    private(set) var audioActive = false
    private(set) var transmitting = false
    private(set) var stopping = false
    private var requesting = false
    private var requestID = UUID()
    private(set) var pushToken: String?
    var onToken: ((String) -> Void)?
    var onLeave: ((String?) -> Void)?
    static var pushEnvironment: String {
        Bundle.main.object(forInfoDictionaryKey: "PingAPNSEnvironment") as? String ?? "production"
    }
    var onBegin: (() -> Void)?
    var onEnd: (() -> Void)?
    var onError: ((Error) -> Void)?
    var joined: Bool { manager?.activeChannelUUID != nil }
    private let channelID = UUID(uuidString: "702A3DBA-2918-4210-A4E3-528BB835A814")!

    func initialize() {
        guard initialization == nil else { return }
        initialization = Task {
            do { manager = try await PTChannelManager.channelManager(delegate: self, restorationDelegate: self) }
            catch { failure = error; onError?(error) }
        }
    }
    private func wait(until condition: () -> Bool) async throws {
        for _ in 0..<100 {
            if let failure { throw failure }
            if condition() { return }
            try Task.checkCancellation()
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw PingFailure.server(408, "Apple Push to Talk did not activate. Try again.")
    }
    /// Called only from an explicit microphone-permission or talk gesture in the foreground.
    func joinForListening() async throws {
        initialize()
        await initialization?.value
        failure = nil
        guard let manager else { throw PingFailure.disconnected }
        if !joined {
            manager.requestJoinChannel(channelUUID: channelID, descriptor: channelDescriptor(restoredChannelUUID: channelID))
            try await wait { self.joined }
        }
    }
    func begin() async throws {
        initialize()
        await initialization?.value
        failure = nil
        guard let manager else { throw PingFailure.disconnected }
        let ticket = UUID(); requestID = ticket
        try await wait { !self.stopping }
        requesting = true
        defer { requesting = false }
        if !joined {
            manager.requestJoinChannel(channelUUID: channelID, descriptor: channelDescriptor(restoredChannelUUID: channelID))
            try await wait { self.joined }
        }
        guard ticket == requestID else { throw PingFailure.disconnected }
        failure = nil
        manager.requestBeginTransmitting(channelUUID: channelID)
        try await wait { ticket != self.requestID || (self.transmitting && self.audioActive) }
        guard ticket == requestID else { throw PingFailure.disconnected }
    }
    func stop() {
        requestID = UUID()
        if joined, transmitting { stopping = true; manager?.stopTransmitting(channelUUID: channelID) }
    }
    func leave() {
        stop()
        if let id = manager?.activeChannelUUID { manager?.leaveChannel(channelUUID: id) }
    }
    func prepareReplay() async throws {
        failure = nil
        if joined { try await receive(name: "Ping") }
    }
    func receive(name: String) async throws {
        guard let manager, let id = manager.activeChannelUUID else { return }
        try await manager.setActiveRemoteParticipant(PTParticipant(name: name, image: nil), channelUUID: id)
        try await wait { self.audioActive }
    }
    func endReceive() {
        guard let manager, let id = manager.activeChannelUUID else { return }
        manager.setActiveRemoteParticipant(nil, channelUUID: id, completionHandler: nil)
    }
    nonisolated func channelDescriptor(restoredChannelUUID channelUUID: UUID) -> PTChannelDescriptor {
        PTChannelDescriptor(name: "Ping", image: nil)
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, didJoinChannel channelUUID: UUID, reason: PTChannelJoinReason) {
        Task { @MainActor [self] in
            // Ping's latched live conversations support talking in both directions.
            do { try await channelManager.setTransmissionMode(.fullDuplex, channelUUID: channelUUID) }
            catch { failure = error; onError?(error) }
        }
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, didLeaveChannel channelUUID: UUID, reason: PTChannelLeaveReason) {
        Task { @MainActor [self] in
            let expiredToken = pushToken
            pushToken = nil
            onLeave?(expiredToken)
            transmitting = false; stopping = false; audioActive = false; onEnd?()
        }
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, channelUUID: UUID, didBeginTransmittingFrom source: PTChannelTransmitRequestSource) {
        Task { @MainActor [self] in
            transmitting = true
            if !requesting { onBegin?() }
        }
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, channelUUID: UUID, didEndTransmittingFrom source: PTChannelTransmitRequestSource) {
        Task { @MainActor [self] in
            transmitting = false; stopping = false; onEnd?()
        }
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, didActivate audioSession: AVAudioSession) {
        Task { @MainActor [self] in
            audioActive = true
        }
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, didDeactivate audioSession: AVAudioSession) {
        Task { @MainActor [self] in
            audioActive = false; onEnd?()
        }
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, receivedEphemeralPushToken pushToken: Data) {
        Task { @MainActor [self] in
            let token = pushToken.map { String(format: "%02x", $0) }.joined()
            self.pushToken = token
            onToken?(token)
        }
    }
    nonisolated func incomingPushResult(channelManager: PTChannelManager, channelUUID: UUID, pushPayload: [String: Any]) -> PTPushResult {
        guard let id = pushPayload["msgId"] as? String, !id.isEmpty,
              let from = pushPayload["from"] as? String, !from.isEmpty else { return .leaveChannel }
        // Do no networking on this callback. The engine enforces quiet hours before playing audio.
        Task { @MainActor [self] in
            self.manager = channelManager
            WalkieRuntime.shared.engine.incomingPush(pushPayload)
        }
        return .activeRemoteParticipant(PTParticipant(name: pushPayload["senderName"] as? String ?? from, image: nil))
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, failedToJoinChannel channelUUID: UUID, error: Error) {
        Task { @MainActor [self] in
            failure = error; onError?(error)
        }
    }
    nonisolated func channelManager(_ channelManager: PTChannelManager, failedToBeginTransmittingInChannel channelUUID: UUID, error: Error) {
        Task { @MainActor [self] in
            failure = error; onError?(error)
        }
    }
}

/// Retained independently of React Native so APNs can play audio during a cold launch.
@MainActor final class WalkieRuntime {
    static let shared = WalkieRuntime()
    let engine: WalkieEngine
    private init() {
        engine = WalkieEngine { _, _ in }
        engine.restore()
    }
}

public final class WalkieAppDelegate: ExpoAppDelegateSubscriber {
    public func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        _ = WalkieRuntime.shared
        ApplePushToTalk.shared.initialize()
        return true
    }
    public func applicationDidEnterBackground(_ application: UIApplication) {
        WalkieRuntime.shared.engine.foreground(false)
    }
    public func applicationDidBecomeActive(_ application: UIApplication) {
        WalkieRuntime.shared.engine.foreground(true)
    }
}
