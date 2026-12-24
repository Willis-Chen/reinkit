@main
enum PCMQueueTests {
  static func main() {
    var queue = PCMQueue()
    let size = PCMQueue.packet

    func append(_ index: Int) {
      let packet = (0..<size).map { Float(index * size + $0 + 1) }
      packet.withUnsafeBufferPointer { queue.append($0) }
    }

    func render(_ frames: Int, from first: Int?, expected: Int? = nil) {
      var output = [Float](repeating: -1, count: frames)
      let copied = output.withUnsafeMutableBufferPointer { queue.render(into: $0) }
      precondition(copied == (expected ?? (first == nil ? 0 : frames)))
      for (i, value) in output.enumerated() {
        precondition(value == (i < copied ? Float(first! + i + 1) : 0))
      }
    }

    // Socket bursts of three packets. Device output can lag by 150 ms or more
    // without sending a single playback completion callback to the UI.
    for i in 0..<3 { append(i) }
    render(2880, from: nil)
    for i in 3..<6 { append(i) }
    render(2880, from: nil)
    for i in 6..<9 { append(i) }
    var cursor = 0
    for batch in 3..<120 {
      for n in [512, 512, 512, 512, 512, 320] {
        render(n, from: cursor)
        cursor += n
      }
      for offset in 0..<3 { append(batch * 3 + offset) }
    }
    precondition(queue.starts == 1 && queue.droppedFrames == 0)
    render(10 * size, from: cursor, expected: 9 * size)
    precondition(queue.renderedFrames == 360 * size && queue.count == 0)

    // A short clip after starvation must eventually play even if no further packet arrives.
    append(360)
    render(8 * size, from: nil)
    render(2 * size, from: 360 * size, expected: size)
    precondition(queue.starts == 2)

    // A late burst keeps its newest samples, including across a partial read and wrap.
    queue = PCMQueue()
    for i in 0..<16 { append(i) }
    render(512, from: 0)
    append(16)
    precondition(queue.droppedFrames == size - 512)
    render(16 * size, from: size)
    precondition(queue.count == 0 && queue.starts == 1)
    print("PASS PCM burst playout, arbitrary render sizes, short clips and bounded backlog")
  }
}
