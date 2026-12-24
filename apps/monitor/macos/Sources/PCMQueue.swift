// 48 kHz mono PCM. The device writes 20 ms packets, Core Audio pulls arbitrary
// render slices. Only unrendered samples count toward the playback backlog.
struct PCMQueue {
  static let packet = 960
  private static let prebuffer = 8 * packet
  private var storage = [Float](repeating: 0, count: 2 * prebuffer)
  private var head = 0
  private var waiting = 0
  private var playing = false
  private(set) var count = 0
  private(set) var renderedFrames = 0
  private(set) var droppedFrames = 0
  private(set) var starts = 0

  mutating func append(_ packet: UnsafeBufferPointer<Float>) {
    precondition(packet.count == Self.packet)
    let excess = max(0, count + packet.count - storage.count)
    // Retire only the oldest excess, keeping the rest of a burst playable.
    if excess > 0 {
      advance(excess)
      droppedFrames += excess
    }
    let tail = (head + count) % storage.count
    let first = min(storage.count - tail, packet.count)
    storage.withUnsafeMutableBufferPointer { buffer in
      (buffer.baseAddress! + tail).update(from: packet.baseAddress!, count: first)
      if first < packet.count {
        buffer.baseAddress!.update(from: packet.baseAddress! + first, count: packet.count - first)
      }
    }
    count += packet.count
  }

  private mutating func advance(_ frames: Int) {
    head = (head + frames) % storage.count
    count -= frames
  }

  // The render thread never allocates, waits for a packet, or calls the UI.
  mutating func render(into output: UnsafeMutableBufferPointer<Float>) -> Int {
    if !playing && count > 0 {
      // Short clips must also start if the device stops sending packets.
      if count >= Self.prebuffer || waiting >= Self.prebuffer {
        playing = true
        starts += 1
        waiting = 0
      } else {
        waiting += output.count
      }
    }
    let frames = playing ? min(output.count, count) : 0
    if frames > 0 {
      let first = min(storage.count - head, frames)
      storage.withUnsafeBufferPointer { buffer in
        output.baseAddress!.update(from: buffer.baseAddress! + head, count: first)
        if first < frames {
          (output.baseAddress! + first).update(from: buffer.baseAddress!, count: frames - first)
        }
      }
      advance(frames)
      renderedFrames += frames
    }
    if frames < output.count {
      (output.baseAddress! + frames).update(repeating: 0, count: output.count - frames)
      playing = false
    }
    return frames
  }
}
