import UIKit

// This transparent view captures various input events and forwards them to the JS context.
// It's the frontmost view, so that it will receive all events before the web view does,
// preventing the web view's gesture recognizers from interfering with our touches.
// (From Ivy's PlayBook wrapper. Changes for Inkling: pencilSqueeze fix, and passthrough rects.)

// To debug the wrapper's event handling, enable this and then customize the draw() function below.
let enableDebugging = false

class InputCaptureView: UIView, UIPencilInteractionDelegate {
  let sendJS: (String) -> Void // Closure for sending messages to the JS context in the web view
  let hoverRecognizer = UIHoverGestureRecognizer(target: nil, action: nil) // Receives pencil hover events
  let pencilInteraction = UIPencilInteraction() // Detect pencil squeeze and double-tap
  lazy var displayLink = CADisplayLink(target: self, selector: #selector(tick)) // Gives us a tick function, which we use to fix "stuck" touches
  var activeTouches: [Int: UITouch] = [:] // Used to detect and fix stuck touches
  var debugObjects: [Int: DebugData] = [:] // Track active touches and hovers, for debug rendering
  var passthroughRects: [CGRect] = [] // Areas covered by HTML UI (reported by the page): touches there go to the web view

  init(sendJS: @escaping (String) -> Void) {
    self.sendJS = sendJS
    
    super.init(frame: .zero)
    
    backgroundColor = .clear // Without this, the view doesn't erase itself between draws
    isMultipleTouchEnabled = true
    
    hoverRecognizer.addTarget(self, action: #selector(handleHover))
    addGestureRecognizer(hoverRecognizer)

    pencilInteraction.delegate = self
    addInteraction(pencilInteraction)

    displayLink.add(to: .main, forMode: .common)
  }

  // This is required by UIView so it can be instantiated from storyboards (etc), which we don't use
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
  
  // DisplayLink has a strong reference to this class, which we need to release on teardown
  func teardown() { displayLink.invalidate() }

  // Touches over the page's own HTML UI (Talk & Draw's buttons and drawer) skip this view and reach
  // the web view as ordinary DOM touches, so buttons, selects and text fields work there.
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    if passthroughRects.contains(where: { $0.contains(point) }) { return false }
    return super.point(inside: point, with: event)
  }
  
  // MARK: - FIX STUCK TOUCHES
  // UIKit sometimes fails to call touchesEnded / touchesCancelled, but does update the phase of the UITouch object.
  // So, every frame, we look for touches that ended but were not seen by our event handler, and handle them manually.
  @objc func tick() {
    let stuckTouches = activeTouches.filter { $0.value.phase == .ended || $0.value.phase == .cancelled }
    for (id, touch) in stuckTouches {
      if (enableDebugging) { print("Fixing stuck touch!") }
      activeTouches.removeValue(forKey: id)
      sendJS("if ('tadTouchCancelled' in window) tadTouchCancelled([\(id)], 'stuck')")
      sendInputDataToJS([makeTouchData(id: id, phase: .ended, predicted: false, touch: touch)])
      updateDebugTouch(id: id, type: touchType(touch), phase: .ended, position: .zero)
    }
  }
  
  // MARK: - INPUT STRUCTS
  
  enum InputType: String, Codable {
    case pencil
    case finger
  }
  
  enum InputPhase: String, Codable {
    case began
    case moved
    case ended
    case hover
    case risen
  }
  
  struct InputData: Codable {
    let id: Int
    let type: InputType
    let phase: InputPhase
    let predicted: Bool
    let position: Position
    let pressure: Double
    let altitude: Double
    let azimuth: Double
    let rollAngle: Double
    let z: Double
    let radius: Double
    let timestamp: Double
    
    struct Position: Codable {
      let x: Double
      let y: Double
    }
  }
  
  struct DebugData {
    let id: Int
    let type: InputType
    let phase: InputPhase
    let position: CGPoint
  }
  
  // MARK: - INPUT HANDLING
  
  // UIView will tell us about all the touches that pass a hit test within our view
  override func touchesBegan    (_ touches: Set<UITouch>, with event: UIEvent?) { handleTouch(.began, touches, event) }
  override func touchesMoved    (_ touches: Set<UITouch>, with event: UIEvent?) { handleTouch(.moved, touches, event) }
  override func touchesEnded    (_ touches: Set<UITouch>, with event: UIEvent?) { handleTouch(.ended, touches, event) }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    // The web app treats cancelled like ended, but Talk & Draw logs it (a cancelled hold on the voice bulb sends early).
    let ids = touches.map { String(touchId($0)) }.joined(separator: ",")
    // Where they were, and how many touches were down in all (to tell a system edge swipe from a
    // multi-finger system gesture).
    let at = touches.map { t -> String in let p = t.location(in: self); return "[\(Int(p.x)),\(Int(p.y))]" }.joined(separator: ",")
    sendJS("if ('tadTouchCancelled' in window) tadTouchCancelled([\(ids)], 'cancelled', { down: \(activeTouches.count), at: [\(at)] })")
    handleTouch(.ended, touches, event)
  }

  // We want the pencil to have the same id for hovers and touchs, and normally they don't.
  let pencilId = 0
  
  private func touchId  (_ touch: UITouch) -> Int       { touch.type == .pencil ? pencilId : touch.hashValue }
  private func touchType(_ touch: UITouch) -> InputType { touch.type == .pencil ? .pencil  : .finger }
  
  private func makeHoverData(recognizer: UIHoverGestureRecognizer) -> InputData {
    let location = recognizer.location(in: self)
    return InputData(
      id: pencilId,
      type: .pencil,
      phase: [.began, .changed].contains(recognizer.state) ? .hover : .risen,
      predicted: false,
      position: InputData.Position(x: location.x, y: location.y),
      pressure: 0,
      altitude: recognizer.altitudeAngle,
      azimuth: recognizer.azimuthAngle(in: self),
      rollAngle: recognizer.rollAngle,
      z: recognizer.zOffset,
      radius: 0,
      timestamp: ProcessInfo.processInfo.systemUptime
    )
  }
  
  private func makeTouchData(id: Int, phase: InputPhase, predicted: Bool, touch: UITouch) -> InputData {
    let location = touch.preciseLocation(in: self)
    return InputData(
      id: id,
      type: touchType(touch),
      phase: phase,
      predicted: predicted,
      position: InputData.Position(x: location.x, y: location.y),
      pressure: touch.force,
      altitude: touch.altitudeAngle,
      azimuth: touch.azimuthAngle(in: self),
      rollAngle: touch.rollAngle,
      z: 0,
      radius: touch.majorRadius,
      timestamp: touch.timestamp
    )
  }
  
  @objc func handleHover(_ recognizer: UIHoverGestureRecognizer) {
    if activeTouches[pencilId] != nil { return } // Ignore hovers while pencil is touching (fixes various race conditions and other issues)
    let hoverData = makeHoverData(recognizer: recognizer)
    sendInputDataToJS([hoverData])
    updateDebugTouch(id: pencilId, type: .pencil, phase: hoverData.phase, position: recognizer.location(in: self))
  }

  private func handleTouch(_ phase: InputPhase, _ touches: Set<UITouch>, _ event: UIEvent?) {
    guard let event = event else { return }

    for touch in touches {
      let id = touchId(touch)

      // Track active touches so we can fix them when they get stuck
      if phase != .ended {
        activeTouches[id] = touch
      } else {
        activeTouches.removeValue(forKey: id)
      }

      // NB — we need to pass in the id, and not just call touchId(touch) inside makeTouchData, because these touch objects hash to different values!
      sendInputDataToJS((event.coalescedTouches(for: touch) ?? [touch]).map({ makeTouchData(id: id, phase: phase, predicted: false, touch: $0) }) +
                        (event.predictedTouches(for: touch) ?? [     ]).map({ makeTouchData(id: id, phase: phase, predicted: true,  touch: $0) }))
      updateDebugTouch(id: id, type: touchType(touch), phase: phase, position: touch.preciseLocation(in: self))
    }
  }

  func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveTap tap: UIPencilInteraction.Tap) {
    sendJS("if ('pencilTap' in window) pencilTap()")
  }
  
  func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveSqueeze squeeze: UIPencilInteraction.Squeeze) {
    guard squeeze.phase == .began || squeeze.phase == .ended || squeeze.phase == .cancelled else { return }
    let phase = squeeze.phase == .began ? "began" : "ended"
    if let json = try? JSONSerialization.data(withJSONObject: ["phase": phase, "timestamp": squeeze.timestamp]),
       let jsonString = String(data: json, encoding: .utf8) {
      sendJS("if ('pencilSqueeze' in window) pencilSqueeze(\(jsonString))")
    }
  }

  private func sendInputDataToJS(_ touchDataArray: [InputData]) {
    guard let jsonData = try? JSONEncoder().encode(touchDataArray),
          let jsonString = String(data: jsonData, encoding: .utf8) else {
      return
    }
    sendJS("if ('wrapperEvents' in window) wrapperEvents(\(jsonString))")
  }

  // MARK: - DEBUGGING
  
  private func updateDebugTouch(id: Int, type: InputType, phase: InputPhase, position: CGPoint) {
    guard enableDebugging else { return }
    if phase == .ended {
      debugObjects.removeValue(forKey: id)
    } else {
      debugObjects[id] = DebugData(id: id, type: type, phase: phase, position: position)
    }
    setNeedsDisplay()
  }

  override func draw(_ rect: CGRect) {
    guard enableDebugging, let context = UIGraphicsGetCurrentContext() else { return }

    for (_, touch) in debugObjects {
      let radius: CGFloat = touch.type == .pencil ? 5 : 30
      let color: UIColor = touch.type == .pencil ? .systemTeal : .systemOrange
      
      let circleRect = CGRect(
        x: touch.position.x - radius,
        y: touch.position.y - radius,
        width: radius * 2,
        height: radius * 2
      )
      context.setFillColor(color.withAlphaComponent(0.5).cgColor)
      context.fillEllipse(in: circleRect)

      let labelAttrs: [NSAttributedString.Key: Any] = [
        .font: UIFont.monospacedSystemFont(ofSize: 16, weight: .medium),
        .backgroundColor: color
      ]
      let label = NSAttributedString(string: String(touch.id), attributes: labelAttrs)
      let pos = CGPoint(x: touch.position.x + radius * 2, y: touch.position.y)
      label.draw(at: pos)
    }
  }
}
