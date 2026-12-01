import AVFoundation

// The iPad's own text-to-speech (AVSpeechSynthesizer) for Talk & Draw: free, offline, and — with an
// Enhanced or Premium voice — quite natural. A sentence is rendered to audio (not played here), with
// the time each word starts, and handed to the page exactly like an ElevenLabs clip, so the page's
// queue, prefetching and word-anchored actions work the same way.
//   page → { op: "listVoices", id }                 → { type: "voices", id, voices: [{ id, name, quality, lang }] }
//   page → { op: "synthesize", id, text, voice, rate } → { type: "synth", id, wav (base64), words: [{ charIndex, t0, t1 }] }
//                                                       or { type: "synth", id, error }

final class NativeVoice {
  private let send: ([String: Any]) -> Void
  /// Renders in progress (each keeps its synthesizer alive until done).
  private var active: [Int: AVSpeechSynthesizer] = [:]
  private var loggedMarkers = false
  private var volumeObserver: NSKeyValueObservation?

  init(send: @escaping ([String: Any]) -> Void) {
    self.send = send
    // The page shows speech as bubbles while the volume is all the way down.
    volumeObserver = AVAudioSession.sharedInstance().observe(\.outputVolume, options: [.initial, .new]) { session, _ in
      let level = session.outputVolume
      DispatchQueue.main.async { send(["type": "volume", "level": level]) }
    }
  }

  /// The page asks when it loads (the first report may have come before it was listening).
  func reportVolume() {
    send(["type": "volume", "level": AVAudioSession.sharedInstance().outputVolume])
  }

  func listVoices(id: Any) {
    let voices = AVSpeechSynthesisVoice.speechVoices()
      .filter { $0.language.hasPrefix("en") && !$0.voiceTraits.contains(.isNoveltyVoice) && !$0.voiceTraits.contains(.isPersonalVoice) }
      .map { v -> [String: Any] in
        let q: String
        switch v.quality {
        case .premium: q = "premium"
        case .enhanced: q = "enhanced"
        default: q = "default"
        }
        return ["id": v.identifier, "name": v.name, "quality": q, "lang": v.language]
      }
    send(["type": "voices", "id": id, "voices": voices])
  }

  func synthesize(id: Int, text: String, voice: String?, rate: Double?) {
    let utterance = AVSpeechUtterance(string: text)
    if let voice, let v = AVSpeechSynthesisVoice(identifier: voice) {
      utterance.voice = v
    } else {
      utterance.voice = AVSpeechSynthesisVoice(language: "en-US")
    }
    // The page's rate is relative (1 = normal).
    let r = Float(rate ?? 1) * AVSpeechUtteranceDefaultSpeechRate
    utterance.rate = min(max(r, AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)

    let synth = AVSpeechSynthesizer()
    active[id] = synth
    var pcm = Data()
    var sampleRate: Double = 0
    var bytesPerFrame: Double = 0
    var frames = 0
    var markers: [(range: NSRange, offset: Int, framesBefore: Int)] = []
    var finished = false

    let finish = { [weak self] in
      guard let self, !finished else { return }
      finished = true
      self.active[id] = nil
      guard sampleRate > 0, frames > 0 else {
        self.send(["type": "synth", "id": id, "error": "no audio"])
        return
      }
      // byteSampleOffset: frames or bytes from the start of the audio, depending on the voice —
      // take whichever fits inside the clip.
      let maxOffset = markers.map(\.offset).max() ?? 0
      let divisor: Double = maxOffset <= frames ? 1 : max(1, bytesPerFrame)
      if !self.loggedMarkers {
        self.loggedMarkers = true
        let sample = markers.prefix(4).map { "\($0.offset)@\($0.framesBefore)" }.joined(separator: " ")
        self.send(["type": "listenLog", "message": "native voice: \(Int(sampleRate)) Hz, \(frames) frames, \(Int(bytesPerFrame)) bytes/frame, markers \(sample) → divisor \(Int(divisor))"])
      }
      let duration = Double(frames) / sampleRate
      var words: [[String: Any]] = []
      for (i, m) in markers.enumerated() {
        let t0 = Double(m.offset) / divisor / sampleRate
        let t1 = i + 1 < markers.count ? Double(markers[i + 1].offset) / divisor / sampleRate : duration
        words.append(["charIndex": m.range.location, "t0": t0, "t1": max(t0, t1)])
      }
      let wav = NativeVoice.wav(pcm: pcm, sampleRate: Int(sampleRate))
      self.send(["type": "synth", "id": id, "wav": wav.base64EncodedString(), "words": words])
    }

    synth.write(utterance, toBufferCallback: { buffer in
      guard let b = buffer as? AVAudioPCMBuffer else { return }
      if b.frameLength == 0 {
        DispatchQueue.main.async { finish() }
        return
      }
      sampleRate = b.format.sampleRate
      bytesPerFrame = Double(b.format.streamDescription.pointee.mBytesPerFrame)
      pcm.append(NativeVoice.int16(b))
      frames += Int(b.frameLength)
    }, toMarkerCallback: { list in
      for m in list where m.mark == .word {
        markers.append((m.textRange, Int(m.byteSampleOffset), frames))
      }
    })
    // write() calls back on the main queue; if it never says it's done, don't hang the page.
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { finish() }
  }

  /// Mono 16-bit little-endian samples from a float or int16 buffer (first channel).
  private static func int16(_ b: AVAudioPCMBuffer) -> Data {
    let n = Int(b.frameLength)
    var out = Data(count: n * 2)
    out.withUnsafeMutableBytes { raw in
      let dst = raw.bindMemory(to: Int16.self)
      if let f = b.floatChannelData {
        for i in 0..<n { dst[i] = Int16(max(-1, min(1, f[0][i])) * 32767).littleEndian }
      } else if let s = b.int16ChannelData {
        for i in 0..<n { dst[i] = s[0][i].littleEndian }
      } else if let s = b.int32ChannelData {
        for i in 0..<n { dst[i] = Int16(truncatingIfNeeded: s[0][i] >> 16).littleEndian }
      }
    }
    return out
  }

  private static func wav(pcm: Data, sampleRate: Int) -> Data {
    var d = Data()
    func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
    func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
    d.append("RIFF".data(using: .ascii)!)
    u32(UInt32(36 + pcm.count))
    d.append("WAVEfmt ".data(using: .ascii)!)
    u32(16); u16(1); u16(1)
    u32(UInt32(sampleRate)); u32(UInt32(sampleRate * 2))
    u16(2); u16(16)
    d.append("data".data(using: .ascii)!)
    u32(UInt32(pcm.count))
    d.append(pcm)
    return d
  }
}
