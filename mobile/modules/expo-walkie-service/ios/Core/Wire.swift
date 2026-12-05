import Foundation

struct RelayAddress: Equatable {
    let base: URL
    init(_ raw: String) throws {
        guard let c = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              ["wss", "ws"].contains(c.scheme), let host = c.host, !host.isEmpty,
              c.user == nil, c.password == nil, c.query == nil, c.fragment == nil,
              c.path.isEmpty || c.path == "/" else { throw PingFailure.invalidURL }
        var clean = c
        clean.path = ""
        guard let url = clean.url else { throw PingFailure.invalidURL }
        base = url
    }
    func url(_ path: String, query: [String: String] = [:], socket: Bool = false) -> URL {
        var c = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        if !socket { c.scheme = c.scheme == "wss" ? "https" : "http" }
        c.path = path
        c.queryItems = query.isEmpty ? nil : query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        return c.url!
    }
}

/// Same eight-byte network-order header and little-endian PCM16 payload as the Android client.
struct AudioFrame: Equatable {
    let sequence: UInt32
    let offsetMs: UInt32
    let pcm: Data
    func encoded() -> Data {
        var out = Data()
        for value in [sequence, offsetMs] {
            out.append(contentsOf: [UInt8(value >> 24), UInt8(truncatingIfNeeded: value >> 16),
                                    UInt8(truncatingIfNeeded: value >> 8), UInt8(truncatingIfNeeded: value)])
        }
        out.append(pcm)
        return out
    }
    init(sequence: UInt32, offsetMs: UInt32, pcm: Data) {
        self.sequence = sequence; self.offsetMs = offsetMs; self.pcm = pcm
    }
    init(data: Data) throws {
        guard data.count >= 8, (data.count - 8).isMultiple(of: 2) else { throw PingFailure.invalidFrame }
        let bytes = Array(data.prefix(8))
        func u32(_ i: Int) -> UInt32 {
            bytes[i..<i + 4].reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
        }
        sequence = u32(0); offsetMs = u32(4); pcm = Data(data.dropFirst(8))
    }
}

struct PlaybackPreferences: Codable {
    var quiet = false
    var weeknightStart = 23 * 60 + 30
    var weeknightEnd = 7 * 60 + 30
    var weekendStart = 60
    var weekendEnd = 10 * 60
    var onboarded = false

    /// iOS doesn't expose DND/ringer/pocket state. Auto-play only with an open app or confirmed headphones.
    func allowsPlayback(now: Date, appActive: Bool, headphones: Bool, volume: Float, interrupted: Bool,
                        calendar: Calendar = .current) -> Bool {
        guard !quiet, !interrupted, volume > 0 else { return false }
        if headphones { return true }
        return appActive && !isSleeping(now, calendar: calendar)
    }

    func isSleeping(_ now: Date, calendar: Calendar = .current) -> Bool {
        let today = calendar.startOfDay(for: now)
        for offset in [-1, 0] {
            guard let night = calendar.date(byAdding: .day, value: offset, to: today) else { continue }
            let weekday = calendar.component(.weekday, from: night)
            let weekend = weekday == 6 || weekday == 7
            let start = weekend ? weekendStart : weeknightStart
            let end = weekend ? weekendEnd : weeknightEnd
            let startDay = start < end && start < 720 ? 1 : 0
            let endDay = start > end ? 1 : startDay
            guard let sDay = calendar.date(byAdding: .day, value: startDay, to: night),
                  let eDay = calendar.date(byAdding: .day, value: endDay, to: night),
                  let s = calendar.date(bySettingHour: start / 60, minute: start % 60, second: 0, of: sDay),
                  let e = calendar.date(bySettingHour: end / 60, minute: end % 60, second: 0, of: eDay) else { continue }
            if now >= s && now < e { return true }
        }
        return false
    }
}
