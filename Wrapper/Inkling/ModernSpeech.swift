import AVFoundation
import Speech

// Apple's newer on-device speech model (SpeechAnalyzer + SpeechTranscriber, iPadOS 26+): much
// better than SFSpeechRecognizer, fast, and with per-word audio times. SpeechBridge uses it when
// it's available and its model is installed (prepare() downloads it at launch, once), and falls back
// to SFSpeechRecognizer otherwise.

@available(iOS 26.0, *)
final class ModernSpeech {
  /// Set once the transcriber's model is installed and the analyzer's audio format is known.
  private(set) static var ready = false
  private static var locale = Locale(identifier: "en-US")
  private static var analyzerFormat: AVAudioFormat?
  private static var preparing = false

  private static func makeTranscriber() -> SpeechTranscriber {
    SpeechTranscriber(
      locale: locale,
      transcriptionOptions: [],
      // Volatile results (the running guess) for the live line, as fast as the model can give them.
      reportingOptions: [.volatileResults, .fastResults],
      attributeOptions: [.audioTimeRange]
    )
  }

  /// Makes sure the model is on the device (downloading it if needed) and works out the audio
  /// format the analyzer wants. Safe to call repeatedly.
  static func prepare(log: @escaping (String) -> Void) async {
    if ready { return log("SpeechAnalyzer ready (\(locale.identifier))") }
    if preparing { return }
    preparing = true
    defer { preparing = false }
    guard SpeechTranscriber.isAvailable else { return log("SpeechTranscriber isn't available on this device") }
    if let l = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) { locale = l }
    let transcriber = makeTranscriber()
    do {
      let status = await AssetInventory.status(forModules: [transcriber])
      if status != .installed {
        log("downloading Apple's speech model (status: \(status))")
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
          try await request.downloadAndInstall()
        }
      }
      analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
      ready = analyzerFormat != nil
      log(ready ? "SpeechAnalyzer ready (\(locale.identifier))" : "SpeechAnalyzer has no audio format")
    } catch {
      log("SpeechAnalyzer setup failed: \(error.localizedDescription)")
    }
  }

  private let transcriber: SpeechTranscriber
  private let analyzer: SpeechAnalyzer
  private let input: AsyncStream<AnalyzerInput>
  private let continuation: AsyncStream<AnalyzerInput>.Continuation
  private let converter: AVAudioConverter?
  private let outFormat: AVAudioFormat
  private var collector: Task<(String, [[String: Any]]), Never>?
  private var runner: Task<Void, Never>?

  /// `onPartial` gets the running transcript — the words it's sure of, and its current guess at
  /// what follows — on any thread.
  init?(inputFormat: AVAudioFormat, onPartial: @escaping (_ final: String, _ volatile: String) -> Void) {
    guard ModernSpeech.ready, let fmt = ModernSpeech.analyzerFormat else { return nil }
    outFormat = fmt
    converter = AVAudioConverter(from: inputFormat, to: fmt)
    transcriber = ModernSpeech.makeTranscriber()
    analyzer = SpeechAnalyzer(modules: [transcriber])
    (input, continuation) = AsyncStream<AnalyzerInput>.makeStream()

    let transcriber = self.transcriber
    collector = Task {
      var finalText = ""
      var words: [[String: Any]] = []
      do {
        for try await result in transcriber.results {
          if result.isFinal {
            finalText += String(result.text.characters)
            for run in result.text.runs {
              let word = String(result.text[run.range].characters).trimmingCharacters(in: .whitespacesAndNewlines)
              guard !word.isEmpty, let t = run.audioTimeRange else { continue }
              words.append(["word": word, "start": t.start.seconds, "end": t.end.seconds])
            }
            onPartial(finalText, "")
          } else {
            onPartial(finalText, String(result.text.characters))
          }
        }
      } catch {}
      return (finalText.trimmingCharacters(in: .whitespacesAndNewlines), words)
    }
    let analyzer = self.analyzer
    let input = self.input
    runner = Task {
      do {
        try await analyzer.prepareToAnalyze(in: fmt)
        try await analyzer.start(inputSequence: input)
      } catch {}
    }
  }

  /// From the audio tap: converts to the analyzer's format (a copy, since the tap reuses its buffer).
  func append(_ buffer: AVAudioPCMBuffer) {
    guard let converter else { return }
    let ratio = outFormat.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
    guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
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
    if error == nil, out.frameLength > 0 { continuation.yield(AnalyzerInput(buffer: out)) }
  }

  /// No more audio: finishes the last words and returns the transcript and its word times
  /// (seconds from the start of the audio).
  func finish() async -> (text: String, words: [[String: Any]]) {
    continuation.finish()
    _ = await runner?.value
    try? await analyzer.finalizeAndFinishThroughEndOfInput()
    let (text, words) = await collector?.value ?? ("", [])
    return (text, words)
  }

  func cancel() {
    continuation.finish()
    let analyzer = self.analyzer
    Task { await analyzer.cancelAndFinishNow() }
    collector?.cancel()
    runner?.cancel()
  }
}
