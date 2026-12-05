import AVFoundation
import UIKit

/// AVAudioEngine resamples hardware input to the relay's mono 16 kHz PCM16 format.
@MainActor final class AudioIO: NSObject, AVAudioPlayerDelegate {
    private let capture = AVAudioEngine()
    private var playback = AVAudioEngine()
    private var player = AVAudioPlayerNode()
    private var replayPlayer: AVAudioPlayer?
    private var replayTimer: Timer?
    private var tapping = false
    private(set) var pendingBuffers = 0
    private var playbackGeneration = UUID()
    var onLevel: ((Float) -> Void)?
    var onReplayEnd: (() -> Void)?
    var onUnsafeRoute: (() -> Void)?
    private var observers: [NSObjectProtocol] = []
    private(set) var interrupted = false

    override init() {
        super.init()
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification,
            object: nil, queue: .main) { [weak self] note in
                let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue
                Task { @MainActor in
                    self?.interrupted = began
                    if began { self?.onUnsafeRoute?() }
                }
            })
        observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification,
            object: nil, queue: .main) { [weak self] note in
                let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
                if reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue ||
                    reason == AVAudioSession.RouteChangeReason.newDeviceAvailable.rawValue {
                    Task { @MainActor in self?.onUnsafeRoute?() }
                }
            })
    }
    deinit { observers.forEach(NotificationCenter.default.removeObserver) }
    var headphones: Bool {
        // A2DP/HFP also describe speakers and cars, so they aren't positive headphone evidence.
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .headphones }
    }
    var volume: Float { AVAudioSession.sharedInstance().outputVolume }
    func activate() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        try session.setPreferredIOBufferDuration(0.02)
        if !ApplePushToTalk.shared.joined { try session.setActive(true) }
    }
    func permission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
        }
    }
    func startCapture(onPCM: @escaping (Data, Float) -> Void) throws {
        stopReplay()
        try activate()
        let input = capture.inputNode
        // Voice processing provides echo cancellation for two-way live talk.
        try input.setVoiceProcessingEnabled(true)
        let source = input.outputFormat(forBus: 0)
        guard source.sampleRate > 0, source.channelCount > 0,
              let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: source, to: target) else { throw PingFailure.invalidResponse }
        input.installTap(onBus: 0, bufferSize: 1024, format: source) { buffer, _ in
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16_000 / source.sampleRate) + 32
            guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
            var supplied = false
            var error: NSError?
            converter.convert(to: output, error: &error) { _, status in
                if supplied { status.pointee = .noDataNow; return nil }
                supplied = true; status.pointee = .haveData; return buffer
            }
            guard error == nil, let samples = output.floatChannelData?[0], output.frameLength > 0 else { return }
            var bytes = Data(capacity: Int(output.frameLength) * 2)
            var square: Float = 0
            for i in 0..<Int(output.frameLength) {
                let value = max(-1, min(1, samples[i]))
                square += value * value
                let pcm = UInt16(bitPattern: Int16(value * 32767))
                bytes.append(UInt8(truncatingIfNeeded: pcm)); bytes.append(UInt8(pcm >> 8))
            }
            let level = min(1, sqrt(square / Float(output.frameLength)) * 4)
            DispatchQueue.main.async { onPCM(bytes, level) }
        }
        tapping = true
        capture.prepare()
        do { try capture.start() } catch { stopCapture(); throw error }
        if !ApplePushToTalk.shared.joined { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    }
    func stopCapture() {
        if tapping { capture.inputNode.removeTap(onBus: 0); tapping = false }
        capture.stop()
    }
    func startPlayback() throws {
        stopPlayback()
        try activate()
        playback = AVAudioEngine(); player = AVAudioPlayerNode()
        playback.attach(player)
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
        playback.connect(player, to: playback.mainMixerNode, format: format)
        playback.prepare()
        try playback.start()
        player.play()
    }
    func playPCM(_ data: Data) {
        let count = data.count / 2
        guard count > 0, playback.isRunning,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
              let samples = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = AVAudioFrameCount(count)
        let bytes = [UInt8](data)
        var square: Float = 0
        for i in 0..<count {
            let value = Float(Int16(bitPattern: UInt16(bytes[i * 2]) | (UInt16(bytes[i * 2 + 1]) << 8))) / 32768
            samples[i] = value; square += value * value
        }
        onLevel?(min(1, sqrt(square / Float(count)) * 4))
        pendingBuffers += 1
        let generation = playbackGeneration
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.playbackGeneration == generation else { return }
                self.pendingBuffers = max(0, self.pendingBuffers - 1)
            }
        }
    }
    func stopPlayback() {
        playbackGeneration = UUID()
        player.stop(); playback.stop(); pendingBuffers = 0
        onLevel?(0)
    }
    func replay(_ data: Data) throws {
        stopReplay(); try activate()
        replayPlayer = try AVAudioPlayer(data: data)
        replayPlayer?.delegate = self
        replayPlayer?.isMeteringEnabled = true
        guard replayPlayer?.play() == true else { throw PingFailure.invalidResponse }
        replayTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, let player = self.replayPlayer else { return }
                player.updateMeters()
                self.onLevel?(min(1, pow(10, player.averagePower(forChannel: 0) / 20) * 4))
            }
        }
    }
    func stopReplay() {
        replayPlayer?.stop(); replayPlayer = nil
        replayTimer?.invalidate(); replayTimer = nil
        onLevel?(0)
    }
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in self.stopReplay(); self.onReplayEnd?() }
    }
    func deactivateIfIdle() {
        guard !tapping, !playback.isRunning, replayPlayer == nil else { return }
        guard !ApplePushToTalk.shared.joined else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
