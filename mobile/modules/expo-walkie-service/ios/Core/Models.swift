import Foundation

struct SoundRecipe: Codable, Equatable {
    var v = 1
    var voice = "marimba"
    var motif = "knock"
    var pitch = "mid"
    static let voices = ["marimba", "pluck", "bell", "whistle", "hum", "wood"]
    static let motifs = ["up", "down", "updown", "downup", "knock", "triple", "climb", "fall"]
    static let pitches = ["low", "mid", "high"]
}

struct Profile: Codable, Equatable {
    var name = ""
    var color = "#ff6b4a"
    var eyes = "dots"
    var shape = "pebble"
    var sound: SoundRecipe? = nil
    static let colors = ["#ff6b4a", "#ffb547", "#b9dd55", "#3ccf9e", "#4aa8ff", "#7b6cff", "#ff6fa8", "#c9b39a", "#2b2c31"]
    static let eyes = ["dots", "ovals", "tilted", "wide", "sleepy", "happy", "odd", "cyclops"]
    static let shapes = ["round", "pebble", "bean", "cloud", "drop", "lump"]
    var validName: Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        // The relay counts Unicode scalars, rather than Swift grapheme clusters.
        return (1...16).contains(trimmed.unicodeScalars.count)
            && !trimmed.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
    }
}

struct Person: Codable, Identifiable, Equatable {
    var id: String
    var name: String
    var color: String
    var eyes: String
    var shape: String
    var sound: SoundRecipe?
    var code: String?
    var lastMessageAt: Double?
    var unheard: Int?
    var here: Bool?
    var theirLatch: Bool?
    var myLatch: Bool?
    var profile: Profile { Profile(name: name, color: color, eyes: eyes, shape: shape, sound: sound) }
}

struct Identity: Codable {
    let id: String
    let token: String
}

struct Registration: Decodable {
    let id: String
    let code: String
    let token: String
    var user: Person
}

struct VoiceMessage: Codable, Identifiable, Equatable {
    var id: String
    var from: String
    var to: String
    var startedAt: Double
    var endedAt: Double?
    var durationMs: Double?
    var truncated: Bool
    var transcript: String?
    var transcriptStatus: String?
    var heard: Bool
    var levels: String
    var photo: Bool?
    var hasAudio: Bool { (durationMs ?? 0) > 0 }
    var date: Date { Date(timeIntervalSince1970: startedAt / 1000) }
}

struct Utterance: Codable, Identifiable, Equatable {
    var id: String
    var speaker: String
    var startedAt: Double
    var endedAt: Double
    var text: String?
    var status: String
}

struct LiveStretch: Codable, Identifiable, Equatable {
    var id: String
    var a: String
    var b: String
    var startedAt: Double
    var endedAt: Double?
    var summary: String?
    var status: String
    var utterances: [Utterance]
}

struct RelayEvent: Decodable {
    var type: String
    var phase: String?
    var msgId: String?
    var from: String?
    var to: String?
    var at: Double?
    var durationMs: Double?
    var status: String?
    var text: String?
    var friend: Person?
    var user: Person?
    var friendId: String?
    var here: Bool?
    var by: String?
    var with: String?
    var on: Bool?
    var stretch: LiveStretch?
    var stretchId: String?
    var utterance: Utterance?
}

enum PingFailure: LocalizedError {
    case invalidURL, invalidFrame, missingSecret, microphoneDenied, disconnected, invalidResponse
    case server(Int, String)
    var errorDescription: String? {
        switch self {
        case .invalidURL: return "Enter a valid wss:// relay address."
        case .invalidFrame: return "The relay sent an invalid audio frame."
        case .missingSecret: return "Add your relay secret in connection settings."
        case .microphoneDenied: return "Allow microphone access in Settings to talk."
        case .disconnected: return "Can't reach Ping. Check your connection and try again."
        case .invalidResponse: return "The relay sent an unexpected response."
        case let .server(_, code):
            switch code {
            case "unknown_code": return "That friend code wasn't found."
            case "own_code": return "That's your own code. Ask a friend for theirs."
            case "already_friends": return "You're already friends."
            case "unauthorized": return "Check your relay secret and connection settings."
            case "not_friends": return "Add this person as a friend first."
            default: return "Ping couldn't finish: \(code.replacingOccurrences(of: "_", with: " "))."
            }
        }
    }
}
