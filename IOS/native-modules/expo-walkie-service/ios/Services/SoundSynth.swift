import Foundation

enum SoundSynth {
    /// Deterministic local sound IDs; no bundled audio or external dependency.
    static func wav(_ recipe: SoundRecipe) -> Data {
        let motifs = ["up": [0, 3], "down": [3, 0], "updown": [0, 3, 1], "downup": [3, 0, 2],
                      "knock": [0, 0], "triple": [2, 2, 2], "climb": [0, 1, 2, 4], "fall": [4, 2, 1, 0]]
        let notes = motifs[recipe.motif] ?? [0, 0]
        let base = recipe.pitch == "low" ? 220.0 : recipe.pitch == "high" ? 440 : 330
        let pentatonic = [0, 2, 4, 7, 9]
        let rate = 16_000.0, spacing = 0.17, duration = 0.30
        let count = Int((Double(notes.count - 1) * spacing + duration) * rate)
        var samples = [Double](repeating: 0, count: count)
        for (index, note) in notes.enumerated() {
            let frequency = base * pow(2, Double(pentatonic[note % 5]) / 12)
            let start = Int(Double(index) * spacing * rate)
            for n in 0..<Int(duration * rate) where start + n < count {
                let t = Double(n) / rate
                let p = 2 * Double.pi * frequency * t
                let envelope = min(1, t / 0.008) * exp(-t * (recipe.voice == "hum" ? 8 : 17))
                let wave: Double
                switch recipe.voice {
                case "bell": wave = sin(p) + 0.35 * sin(p * 2.76)
                case "wood": wave = sin(p) * exp(-t * 15) + 0.3 * sin(p * 3.8)
                case "pluck": wave = sin(p) + 0.22 * sin(p * 2) + 0.1 * sin(p * 3)
                case "whistle": wave = sin(p + 0.4 * sin(t * 30))
                case "hum": wave = sin(p) + 0.2 * sin(p * 2)
                default: wave = sin(p) + 0.25 * sin(p * 4)
                }
                samples[start + n] += wave * envelope * 0.3
            }
        }
        var pcm = Data()
        for sample in samples {
            let value = UInt16(bitPattern: Int16(max(-1, min(1, sample)) * 32767))
            pcm.append(UInt8(truncatingIfNeeded: value)); pcm.append(UInt8(value >> 8))
        }
        var out = Data("RIFF".utf8)
        func le32(_ value: UInt32) { for shift in stride(from: 0, to: 32, by: 8) { out.append(UInt8(truncatingIfNeeded: value >> shift)) } }
        func le16(_ value: UInt16) { out.append(UInt8(truncatingIfNeeded: value)); out.append(UInt8(value >> 8)) }
        le32(UInt32(pcm.count + 36)); out.append(Data("WAVEfmt ".utf8))
        le32(16); le16(1); le16(1); le32(16_000); le32(32_000); le16(2); le16(16)
        out.append(Data("data".utf8)); le32(UInt32(pcm.count)); out.append(pcm)
        return out
    }
}
