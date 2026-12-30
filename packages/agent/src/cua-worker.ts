// One disposable isolate per call. Only JSON data persists. No Node objects,
// module loader, host timers, or device implementations enter the guest.
import { parentPort, workerData } from "node:worker_threads"
import { getQuickJS, type QuickJSDeferredPromise } from "quickjs-emscripten"

const port = parentPort
if (!port) throw new Error("Missing worker channel")
const vm = (await getQuickJS()).newContext()
vm.runtime.setMemoryLimit(16 * 1024 * 1024)
vm.runtime.setMaxStackSize(512 * 1024)
vm.runtime.setInterruptHandler(() => Date.now() >= workerData.deadline)

let queued: { json: string; promise: QuickJSDeferredPromise } | undefined
let failure: string | undefined
const bridge = vm.newFunction("request", (arg) => {
  if (queued || !arg || vm.typeof(arg) !== "string") {
    failure = "AWAIT_ONE_STEP"
    return vm.undefined
  }
  const json = vm.getString(arg)
  if (Buffer.byteLength(json) > 32768) {
    failure = "STEP_TOO_LARGE"
    return vm.undefined
  }
  const promise = vm.newPromise()
  queued = { json, promise }
  return promise.handle
})
vm.setProp(vm.global, "request", bridge)
bridge.dispose()

// Only completed host steps consume this advisory count. Program still enforces the limit.
let remaining = workerData.maxSteps
let nodeBytes = 0
const budget = vm.newFunction("remainingSteps", () => vm.newNumber(remaining))
vm.setProp(vm.global, "remainingSteps", budget)
budget.dispose()

const program = vm.evalCode(
  `(async () => {
  "use strict"
  const stepsLeft = remainingSteps
  delete globalThis.remainingSteps
  const state = JSON.parse(${JSON.stringify(workerData.state)})
  const step = async args => JSON.parse(await request(JSON.stringify(args)))
  const observe = args => step({...args,op:"observe"})
  const textStep = op => (target,text) => typeof target === "string" && text === undefined
    ? step({op,text:target}) : step({op,target,text})
  const device = Object.freeze({
    get remainingSteps() { return stepsLeft() },
    step, describe: () => step({op:"describe"}),
    observe,
    view: async args => {
      const {nodes, ...frame} = await observe(args)
      if (!nodes) return frame
      const columns = [...new Set(nodes.flatMap(n => Object.keys(n)))]
      const rows = nodes.map(n => columns.map(k => Object.hasOwn(n,k) ? n[k] : null))
      return {...frame, columns, rows}
    },
    wait: args => step({...args,op:"wait"}),
    tap: target => step({op:"tap",target}),
    activate: target => step({op:"activate",target}),
    typeText: textStep("typeText"),
    replaceText: textStep("replaceText"),
    press: (target,key) => typeof target === "string" && key === undefined
      ? step({op:"keyboard.press",version:"1",params:{key:target}})
      : step({op:"keyboard.press",target,version:"1",params:{key}}),
    act: args => step({...args,op:"act"})
  })
  const value = await (async () => {
    ${workerData.code}
  })()
  return JSON.stringify({state,value})
})()`,
  "cua.js",
  { type: "global" },
)

function pump() {
  if (program.error) return port?.postMessage({ error: "SCRIPT_ERROR" })
  const jobs = vm.runtime.executePendingJobs(4096)
  if (jobs.error || vm.runtime.hasPendingJob()) return port?.postMessage({ error: "SCRIPT_LIMIT" })
  if (failure) return port?.postMessage({ error: failure })
  const status = vm.getPromiseState(program.value)
  // Quiesce the guest before each hand-off. Neither a completed script nor
  // a rejected script can schedule a trailing, unawaited write.
  if (status.type === "rejected") return port?.postMessage({ error: "SCRIPT_ERROR" })
  if (status.type === "fulfilled") {
    if (queued) return port?.postMessage({ error: "AWAIT_ONE_STEP" })
    if (vm.typeof(status.value) !== "string") return port?.postMessage({ error: "INVALID_OUTPUT" })
    const result = vm.getString(status.value)
    return port?.postMessage(
      Buffer.byteLength(result) <= 65536 + nodeBytes ? { result } : { error: "OUTPUT_LIMIT" },
    )
  }
  if (!queued) return port?.postMessage({ error: "UNRESOLVED_PROMISE" })
  const { json, promise } = queued
  port?.once("message", (reply: { json: string; nodeBytes: number }) => {
    nodeBytes = reply.nodeBytes
    queued = undefined
    remaining--
    const handle = vm.newString(reply.json)
    promise.resolve(handle)
    handle.dispose()
    pump()
  })
  port?.postMessage({ step: json })
}
pump()
