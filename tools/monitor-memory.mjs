// Only loaded by the timed macOS smoke build. Never inspect objects or force GC.
import { constants, PerformanceObserver } from "node:perf_hooks"

const heap = process.execArgv.find((arg) => arg.startsWith("--max-semi-space-size="))
console.error("Service start", process.pid, heap ?? "default")

let major = 0
let minor = 0
let afterMajor
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    if (entry.detail.kind === constants.NODE_PERFORMANCE_GC_MINOR) minor++
    if (entry.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR) {
      major++
      afterMajor = process.memoryUsage().heapUsed
    }
  }
})
observer.observe({ entryTypes: ["gc"] })
setInterval(() => {
  console.error(
    "Service memory",
    JSON.stringify({ ...process.memoryUsage(), major, minor, afterMajor }),
  )
}, 30000).unref()
