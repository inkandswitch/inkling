import AVFoundation
import Speech

// Listening for Talk & Draw (the web page can't use the mic from an http dev server). The mic itself is
// always on while Inkling is open (HotMic.swift), so the first words aren't lost. While a session is
// listening, the mic's audio (starting with a short pre-roll from just before) is
//   - recorded as 16 kHz mono 16-bit PCM, which goes to the page when listening stops; the page
//     transcribes it with Whisper (the same model as the other Talk & Draw versions), and
//   - streamed into SFSpeechRecognizer (on-device when available), for the live preview while the user
//     talks and as a fallback transcript if Whisper isn't loaded or fails.
// Messages to the page:
//   { type: "listenStarted" }
//   { type: "listenPartial", text }                          (while listening)
//   { type: "listenAudio", sampleRate: 16000, pcm }          (on stop; pcm = base64 little-endian Int16)
//   { type: "listenFinal", text, words: [{ word, start, end }], onDevice }   (after listenAudio)
//   { type: "listenError", message }   (before listenAudio: couldn't listen; after it: the recognizer failed)
// The recording keeps going until the user stops, even if the recognizer gives up early ("no speech
// detected" after a quiet stretch); its result is held and sent after the audio.
//
// Permissions: iOS asks once per install for Speech Recognition and once for the Microphone; no app can
// skip or pre-grant those. We ask as soon as Inkling's web view is created (not mid-question), one prompt
// after the other, and if the user taps Talk while a prompt is still up, listening starts as soon as they
// allow it. The web view itself never asks: the page doesn't use getUserMedia in the wrapper, and the
// coordinator grants WebKit's media requests anyway.

/// 16 kHz mono Int16 samples, appended from the audio thread.
private final class PcmRecording {
  static let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
  /// Five minutes is plenty for one question (and ~13 MB of base64).
  static let maxBytes = 16000 * 2 * 300
  private let lock = NSLock()
  private var data = Data()
  private let converter: AVAudioConverter?
  private let ratio: Double

  init(from input: AVAudioFormat) {
    converter = AVAudioConverter(from: input, to: PcmRecording.format)
    ratio = 16000 / input.sampleRate
  }

  func append(_ buffer: AVAudioPCMBuffer) {
    guard let converter else { return }
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
    guard let out = AVAudioPCMBuffer(pcmFormat: PcmRecording.format, frameCapacity: capacity) else { return }
    var fed = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if fed {
        status.pointee = .noDataNow
        return nil
      }
      fed = true
      status.pointee = .haveData
      return buffer
    }
    guard error == nil, out.frameLength > 0, let samples = out.int16ChannelData else { return }
    lock.lock()
    if data.count < PcmRecording.maxBytes {
      data.append(UnsafeBufferPointer(start: samples[0], count: Int(out.frameLength)))
    }
    lock.unlock()
  }

  func base64() -> String {
    lock.lock()
    defer { lock.unlock() }
    return data.base64EncodedString()
  }
}

final class SpeechBridge {
  private let send: ([String: Any]) -> Void
  private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var recording: PcmRecording?
  /// No session (never started, finished or canceled).
  private var finished = true
  /// The user stopped; the recognizer's result goes out as soon as it's in.
  private var stopped = false
  /// The recognizer's result, if it came before the user stopped.
  private var heldResult: [String: Any]?
  /// Apple's newer speech model (ModernSpeech, iPadOS 26+) for this session, when it's in use: the
  /// tap feeds it, and stop() gets the transcript from it. (Closures, so no iOS-26 type is stored.)
  private var modernFeed: ((AVAudioPCMBuffer) -> Void)?
  private var modernFinish: (() async -> (text: String, words: [[String: Any]]))?
  private var modernCancel: (() -> Void)?
  private var lastPartial = Date.distantPast
  private var latestPartial: (String, String)?
  private var partialScheduled = false
  private var onDevice = false
  /// A start() is waiting for the permission prompts; bumped to drop stale ones.
  private var pendingStart = false
  private var generation = 0

  /// The always-on microphone (see HotMic.swift), started once the user has allowed it.
  private lazy var mic = HotMic { [weak self] message in
    DispatchQueue.main.async { self?.send(["type": "listenLog", "message": message]) }
  }

  init(send: @escaping ([String: Any]) -> Void) {
    self.send = send
  }

  /// Playback that ignores the silent switch, so Talk & Draw's voice is heard.
  static func configurePlaybackSession() {
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .spokenAudio, options: [])
    try? session.setActive(true)
  }

  /// Ask for the speech and mic permissions up front (once per install), so the first question
  /// doesn't stall on dialogs. Safe to call repeatedly: once granted it does nothing.
  func prepare() {
    SpeechBridge.ensurePermissions { [weak self] granted, _ in
      guard granted else { return }
      do {
        try self?.mic.start()
      } catch {
        self?.send(["type": "listenLog", "message": "couldn't start the microphone: \(error.localizedDescription)"])
      }
      if #available(iOS 26.0, *) {
        // Get Apple's newer speech model onto the device now (once), not mid-question.
        let send = self?.send
        Task { await ModernSpeech.prepare { message in DispatchQueue.main.async { send?(["type": "listenLog", "message": message]) } } }
      }
    }
  }

  /// Makes sure both permissions are granted, showing the one-time iOS prompts (speech recognition, then
  /// microphone) one after the other if needed. Calls back on the main queue — right away if already granted.
  static func ensurePermissions(_ done: @escaping (_ granted: Bool, _ problem: String?) -> Void) {
    let micOff = "Microphone access is off for Inkling. Turn it on in Settings > Privacy & Security > Microphone."
    let speechOff = "Speech Recognition is off for Inkling. Turn it on in Settings > Privacy & Security > Speech Recognition."
    let askMic = {
      switch AVAudioApplication.shared.recordPermission {
      case .granted:
        done(true, nil)
      case .denied:
        done(false, micOff)
      default:
        AVAudioApplication.requestRecordPermission { granted in
          DispatchQueue.main.async { done(granted, granted ? nil : micOff) }
        }
      }
    }
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized:
      askMic()
    case .notDetermined:
      SFSpeechRecognizer.requestAuthorization { status in
        DispatchQueue.main.async {
          if status == .authorized { askMic() } else { done(false, speechOff) }
        }
      }
    default:
      done(false, speechOff)
    }
  }

  /// Whether this session's raw audio goes to the page (only for Whisper, which the iPad doesn't use).
  private var wantAudio = true

  func start(wantAudio: Bool = true) {
    cancel()
    self.wantAudio = wantAudio
    generation += 1
    let gen = generation
    pendingStart = true
    SpeechBridge.ensurePermissions { [weak self] granted, problem in
      guard let self, self.pendingStart, gen == self.generation else { return }
      self.pendingStart = false
      if granted { self.beginListening(gen) } else { self.fail(problem ?? "Can't listen.") }
    }
  }

  private func beginListening(_ gen: Int) {
    guard let recognizer else { return fail("Speech recognition isn't available for English on this device.") }

    do {
      try mic.start()
      guard let format = mic.format else { return fail("No microphone input.") }

      let req = SFSpeechAudioBufferRecognitionRequest()
      req.shouldReportPartialResults = true
      req.addsPunctuation = true
      onDevice = recognizer.supportsOnDeviceRecognition
      if onDevice { req.requiresOnDeviceRecognition = true }
      request = req

      let rec: PcmRecording? = wantAudio ? PcmRecording(from: format) : nil
      recording = rec
      if #available(iOS 26.0, *), let m = ModernSpeech(inputFormat: format, onPartial: { [weak self] final, volatile in
        DispatchQueue.main.async { self?.partial(final, volatile: volatile, gen: gen) }
      }) {
        modernFeed = { m.append($0) }
        modernFinish = { await m.finish() }
        modernCancel = { m.cancel() }
      }
      let modern = modernFeed
      finished = false
      stopped = false
      heldResult = nil
      // The audio starts with the pre-roll (what was said just before this): word times count from
      // there, so the page shifts them back by its length.
      let preroll = mic.attach { buffer in
        rec?.append(buffer)
        if let modern { modern(buffer) } else { req.append(buffer) }
      }
      send(["type": "listenStarted", "prerollSeconds": preroll])

      if modernFeed != nil {
        // Apple's newer model does the listening; the old recognizer isn't needed.
        request = nil
      } else if recognizer.isAvailable {
        task = recognizer.recognitionTask(with: req) { [weak self] result, error in
          DispatchQueue.main.async { self?.handle(result: result, error: error, gen: gen) }
        }
      } else {
        // Whisper still gets the audio; there's just no live preview or fallback.
        heldResult = ["type": "listenError", "message": "iOS speech recognition is unavailable right now."]
      }
    } catch {
      stopAudio()
      fail("Couldn't start listening: \(error.localizedDescription)")
    }
  }

  /// Stops listening: sends the recording (listenAudio), then the recognizer's transcript (listenFinal)
  /// as soon as it has finished the last words.
  func stop() {
    if pendingStart {
      // Released before the permission prompts were answered: nothing was heard.
      pendingStart = false
      send(["type": "listenAudio", "sampleRate": 16000, "pcm": ""])
      send(["type": "listenFinal", "text": "", "words": [], "onDevice": false])
      return
    }
    guard !finished, !stopped else { return }
    stopped = true
    mic.detach()
    send(["type": "listenAudio", "sampleRate": 16000, "pcm": recording?.base64() ?? ""])
    recording = nil
    if let modernFinish {
      let gen = generation
      Task { [weak self] in
        let (text, words) = await modernFinish()
        DispatchQueue.main.async {
          guard let self, gen == self.generation, !self.finished else { return }
          self.finish(["type": "listenFinal", "text": text, "words": words, "onDevice": true, "engine": "SpeechAnalyzer"])
        }
      }
    } else if let held = heldResult {
      finish(held)
    } else {
      request?.endAudio()
    }
  }

  /// Drops everything (no final result).
  func cancel() {
    pendingStart = false
    finished = true
    stopped = false
    heldResult = nil
    recording = nil
    modernCancel?()
    modernFeed = nil
    modernFinish = nil
    modernCancel = nil
    task?.cancel()
    task = nil
    request = nil
    stopAudio()
  }

  private func handle(result: SFSpeechRecognitionResult?, error: Error?, gen: Int) {
    guard gen == generation, !finished else { return }
    var outcome: [String: Any]?
    if let result {
      let t = result.bestTranscription
      if result.isFinal {
        let words: [[String: Any]] = t.segments.map { s in
          ["word": s.substring, "start": s.timestamp, "end": s.timestamp + s.duration]
        }
        outcome = ["type": "listenFinal", "text": t.formattedString, "words": words, "onDevice": onDevice]
      } else if !stopped, Date().timeIntervalSince(lastPartial) > 0.25 {
        lastPartial = Date()
        send(["type": "listenPartial", "text": t.formattedString])
      }
    }
    if outcome == nil, let error {
      // "No speech detected" is an error too: report it as an empty transcript.
      let ns = error as NSError
      if ns.domain == "kAFAssistantErrorDomain" && (ns.code == 1110 || ns.code == 203) {
        outcome = ["type": "listenFinal", "text": "", "words": [], "onDevice": onDevice]
      } else {
        outcome = ["type": "listenError", "message": error.localizedDescription]
      }
    }
    guard let outcome else { return }
    task = nil
    if stopped {
      finish(outcome)
    } else if heldResult == nil {
      // The recognizer gave up early; keep recording for Whisper and send this after the audio.
      heldResult = outcome
    }
  }

  /// The running transcript from Apple's newer model, as the live preview.
  private func partial(_ final: String, volatile: String, gen: Int) {
    guard gen == generation, !finished, !stopped else { return }
    latestPartial = (final, volatile)
    let wait = 0.1 - Date().timeIntervalSince(lastPartial)
    if wait <= 0 {
      sendLatestPartial(gen: gen)
    } else if !partialScheduled {
      // Throttled, but never dropped: the newest text goes out when the window ends.
      partialScheduled = true
      DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
        self?.partialScheduled = false
        self?.sendLatestPartial(gen: gen)
      }
    }
  }

  private func sendLatestPartial(gen: Int) {
    guard gen == generation, !finished, !stopped, let (final, volatile) = latestPartial else { return }
    latestPartial = nil
    lastPartial = Date()
    send(["type": "listenPartial", "text": final + volatile, "final": final, "volatile": volatile])
  }

  private func finish(_ message: [String: Any]) {
    modernFeed = nil
    modernFinish = nil
    modernCancel = nil
    finished = true
    stopped = false
    heldResult = nil
    task = nil
    request = nil
    stopAudio()
    send(message)
  }

  private func fail(_ message: String) {
    finished = true
    send(["type": "listenError", "message": message])
  }

  /// Stops feeding this session (the mic itself keeps running for the next question).
  private func stopAudio() {
    mic.detach()
  }
}

// Only ever used on the main queue; the async hops above come back to it before touching state.
extension SpeechBridge: @unchecked Sendable {}
