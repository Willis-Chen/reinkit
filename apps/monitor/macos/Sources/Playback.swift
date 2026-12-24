import AVFoundation
import AppKit
import os

enum PlaybackError: Error {
  case invalidVideo, invalidAudio
}

@MainActor
final class Screen: TouchSurface {
  private(set) var display = AVSampleBufferDisplayLayer()
  private let outline = CALayer()
  var highlight: CGRect? {
    didSet {
      outline.isHidden = highlight == nil
      needsLayout = true
    }
  }
  private var format: CMVideoFormatDescription?
  #if SMOKE
    private(set) var samples = 0
    private var lastSample = 0.0
    var longestGap = 0
    var stalls = 0
    var testFrame: CVPixelBuffer?
  #endif

  func reset() {
    clearTree()
    interactive = false
    stream = nil
    videoSize = .zero
    format = nil
    #if SMOKE
      testFrame = nil
      lastSample = 0
    #endif
    display.removeFromSuperlayer()
    display = AVSampleBufferDisplayLayer()
    display.videoGravity = .resizeAspect
    wantsLayer = true
    layer?.addSublayer(display)
    highlight = nil
    outline.removeFromSuperlayer()
    outline.borderWidth = 2
    outline.cornerRadius = 3
    outline.borderColor = NSColor.systemCyan.cgColor
    outline.backgroundColor = NSColor.systemCyan.withAlphaComponent(0.22).cgColor
    layer?.addSublayer(outline)
    needsLayout = true
  }

  override func layout() {
    super.layout()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    display.frame = bounds
    if let highlight { outline.frame = pictureRect(highlight) }
    CATransaction.commit()
  }

  func enqueue(_ event: Event, bytes: Data, hevc: Bool) throws {
    let renderer = display.sampleBufferRenderer
    if renderer.status == .failed { throw PlaybackError.invalidVideo }
    if event.gap == true || renderer.requiresFlushToResumeDecoding {
      renderer.flush()
      format = nil
    }
    if !renderer.isReadyForMoreMediaData {
      // Decode dependencies are broken after dropping any compressed sample.
      format = nil
      return
    }
    if let sets = event.parameters {
      format =
        try hevc
        ? CMVideoFormatDescription(hevcParameterSets: sets)
        : CMVideoFormatDescription(h264ParameterSets: sets)
    }
    guard let format, let pts = event.pts else { return }
    let block = try CMBlockBuffer(length: bytes.count)
    try bytes.withUnsafeBytes { try block.replaceDataBytes(with: $0) }
    let timing = CMSampleTimingInfo(
      duration: .invalid,
      presentationTimeStamp: CMTime(value: pts, timescale: 1_000_000), decodeTimeStamp: .invalid)
    let sample = try CMSampleBuffer(
      dataBuffer: block, formatDescription: format, numSamples: 1,
      sampleTimings: [timing], sampleSizes: [bytes.count])
    sample.sampleAttachments[0][.displayImmediately] = true
    renderer.enqueue(sample)
    #if SMOKE
      samples += 1
      let now = ProcessInfo.processInfo.systemUptime
      if lastSample > 0 {
        let gap = (now - lastSample) * 1000
        longestGap = max(longestGap, Int(gap))
        if gap > 250 { stalls += 1 }
      }
      lastSample = now
      if testFrame == nil, event.parameters != nil {
        testFrame = try decodeTestFrame(sample, format)
      }
    #endif
  }
}

@MainActor
final class Speaker {
  private let engine = AVAudioEngine()
  private let queue = OSAllocatedUnfairLock(initialState: PCMQueue())
  private var samples = [Float](repeating: 0, count: PCMQueue.packet)
  private(set) var peak: Float = 0
  var rendered: Int { queue.withLock { $0.renderedFrames / PCMQueue.packet } }

  init() {
    let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!
    let source = AVAudioSourceNode(format: format) { [queue] silent, _, frames, list in
      guard let data = list.pointee.mBuffers.mData else { return kAudio_ParamError }
      let output = UnsafeMutableBufferPointer(
        start: data.assumingMemoryBound(to: Float.self), count: Int(frames))
      // Never block Core Audio on the app. Conversion is outside the lock.
      if let copied = queue.withLockIfAvailable({ $0.render(into: output) }) {
        silent.pointee = ObjCBool(copied == 0)
      } else {
        output.update(repeating: 0)
        silent.pointee = true
      }
      return noErr
    }
    engine.attach(source)
    engine.connect(source, to: engine.mainMixerNode, format: format)
  }

  func stop() {
    engine.stop()
    queue.withLock { $0 = PCMQueue() }
    peak = 0
  }

  func enqueue(_ bytes: Data) throws {
    guard bytes.count == PCMQueue.packet * 2 else { throw PlaybackError.invalidAudio }
    if !engine.isRunning { try engine.start() }
    peak = 0
    bytes.withUnsafeBytes { raw in
      for i in samples.indices {
        let value = raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
        samples[i] = Float(Int16(littleEndian: value)) / 32768
        peak = max(peak, abs(samples[i]))
      }
    }
    queue.withLock { [samples] state in
      samples.withUnsafeBufferPointer { state.append($0) }
    }
  }
}
