import AVFoundation
import UIKit

// The microphone for Talk & Draw, kept running while Inkling is in the foreground (once the user has
// allowed it), so a question's first words — said as the finger lands on the voice bulb — are heard:
// starting the mic on demand took up to ~0.8 s, and those words were lost. Between questions only the
// last `prerollSeconds` of audio are kept, in memory; nothing goes anywhere unless a session listens.
// (iPadOS shows its microphone-in-use indicator while Inkling is open.)

final class HotMic: @unchecked Sendable {
  /// Audio from just before listening starts that is put in front of the recording. It covers the time
  /// from the finger landing on the bulb to the wrapper hearing about it.
  static let prerollSeconds = 0.6

  private let engine = AVAudioEngine()
  private let lock = NSLock()
  private var ring: [AVAudioPCMBuffer] = []
  private var ringFrames: AVAudioFrameCount = 0
  private var sink: ((AVAudioPCMBuffer) -> Void)?
  private var tapInstalled = false
  private var wanted = false
  private var observers: [NSObjectProtocol] = []
  private let log: (String) -> Void
  /// The input's format while running (what attached sinks receive).
  private(set) var format: AVAudioFormat?

  init(log: @escaping (String) -> Void) {
    self.log = log
    let nc = NotificationCenter.default
    observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      self?.halt()
    })
    observers.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
      self?.resume("back in the foreground")
    })
    observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      if raw == AVAudioSession.InterruptionType.ended.rawValue { self?.resume("after an audio interruption") }
    })
    observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
      self?.halt()
      self?.resume("after an audio configuration change")
    })
  }

  deinit {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  /// Starts the mic (if it isn't running). Call only once the user has allowed the microphone.
  func start() throws {
    wanted = true
    if engine.isRunning && tapInstalled { return }
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
    try session.setActive(true)
    let input = engine.inputNode
    let fmt = input.outputFormat(forBus: 0)
    guard fmt.sampleRate > 0 else { throw NSError(domain: "HotMic", code: 1, userInfo: [NSLocalizedDescriptionKey: "no microphone input"]) }
    format = fmt
    if tapInstalled { input.removeTap(onBus: 0) }
    let keep = AVAudioFrameCount(HotMic.prerollSeconds * fmt.sampleRate)
    input.installTap(onBus: 0, bufferSize: 1024, format: fmt) { [weak self] buffer, _ in
      self?.receive(buffer, keep: keep)
    }
    tapInstalled = true
    engine.prepare()
    try engine.start()
  }

  private func receive(_ buffer: AVAudioPCMBuffer, keep: AVAudioFrameCount) {
    lock.lock()
    let sink = self.sink
    lock.unlock()
    if let sink {
      sink(buffer) // (outside the lock: the sink converts and does real work)
      return
    }
    guard let copy = HotMic.copy(buffer) else { return }
    lock.lock()
    defer { lock.unlock() }
    ring.append(copy)
    ringFrames += copy.frameLength
    while let first = ring.first, ringFrames - first.frameLength >= keep {
      ring.removeFirst()
      ringFrames -= first.frameLength
    }
  }

  /// Sends audio to `sink` from now on, starting with the pre-roll. Returns the pre-roll's length (s).
  func attach(_ sink: @escaping (AVAudioPCMBuffer) -> Void) -> Double {
    lock.lock()
    defer { lock.unlock() }
    let preroll = ring
    let frames = ringFrames
    ring = []
    ringFrames = 0
    for b in preroll { sink(b) }
    self.sink = sink
    guard let rate = format?.sampleRate, rate > 0 else { return 0 }
    return Double(frames) / rate
  }

  /// Stops sending audio to the sink (the mic keeps running).
  func detach() {
    lock.lock()
    sink = nil
    lock.unlock()
  }

  private func halt() {
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    if engine.isRunning { engine.stop() }
    lock.lock()
    ring = []
    ringFrames = 0
    lock.unlock()
  }

  private func resume(_ why: String) {
    // (Interruptions come and go — e.g. while speech plays — usually leaving the mic running.)
    guard wanted, !(engine.isRunning && tapInstalled) else { return }
    do {
      try start()
    } catch {
      log("couldn't restart the microphone \(why): \(error.localizedDescription)")
    }
  }

  private static func copy(_ b: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard let c = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: b.frameLength) else { return nil }
    c.frameLength = b.frameLength
    let src = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: b.audioBufferList))
    let dst = UnsafeMutableAudioBufferListPointer(c.mutableAudioBufferList)
    for (s, d) in zip(src, dst) {
      guard let sp = s.mData, let dp = d.mData else { continue }
      memcpy(dp, sp, Int(min(s.mDataByteSize, d.mDataByteSize)))
    }
    return c
  }
}
