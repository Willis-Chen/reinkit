import { z } from "zod"
import { mediaHeader } from "./media.js"

export const MAX_CONTROL_BYTES = 1024 * 1024
export const uiReads = new Set(["ui.tree", "ui.windows", "ui.find", "ui.wait", "ui.stable"])

/** Ordered actions opt in to bounded receipt retention without ID reuse. */
export function actionSequence(id: string) {
  if (!id.startsWith("rk.seq.") || id.length > 23) return undefined
  const n = Number(id.slice(7))
  return Number.isSafeInteger(n) && n > 0 && id === `rk.seq.${n}` ? n : undefined
}

export function orderedActionId(sequence: number) {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new RangeError("Invalid sequence")
  return `rk.seq.${sequence}`
}
export const paths = { control: "/v1/control", media: "/v1/media", blobs: "/v1/blobs/" } as const
const id = z.string().min(1)
const nat = z.int().nonnegative()
const positive = z.int().positive()
const strings = z.array(id)
const binding = { runtimeId: id, sessionId: id }
const epoch = { controlEpoch: positive }
const surface = z.object({
  surfaceId: id,
  geometryVersion: nat,
  width: positive.optional(),
  height: positive.optional(),
  rotation: z.int().min(0).max(3).optional(),
})
const capability = z.object({
  state: z.enum(["ready", "needsConsent", "unavailable", "unsupported"]),
  reason: id.optional(),
  version: id.optional(),
  actions: strings.optional(),
  constraints: z.record(id, z.unknown()).optional(),
})
const description = z.object({
  ...binding,
  targetId: id,
  controlEpoch: positive.optional(),
  surfaces: z.array(surface),
  capabilities: z.record(id, capability),
})
const frame = z.object({ streamId: id, frameSeq: positive.max(0xffffffff) })
const observation = surface.extend({
  observationId: id,
  editorId: id.optional(),
  imeConnectionId: id.optional(),
  compact: z.boolean().optional(),
  truncated: z.boolean().optional(),
  width: positive,
  height: positive,
  nodes: z
    .array(z.looseObject({ ref: id, name: z.string(), role: id, focused: z.boolean().optional() }))
    .optional(),
  image: z.object({ blobId: id, mimeType: id }).optional(),
  frame: frame.optional(),
  samples: z
    .array(z.object({ source: id, timeUs: z.string().regex(/^\d+$/), clockDomain: id }))
    .optional(),
})
const ref = z.strictObject({ ref: id })
const point = z.strictObject({ x: nat, y: nat })
const action = z.union([
  z.strictObject({ type: z.literal("tap"), target: z.union([ref, point]) }),
  z.strictObject({ type: z.literal("activate"), target: ref }),
  z.strictObject({ type: z.literal("typeText"), text: z.string() }),
  z.strictObject({ type: z.literal("swipe"), start: point, end: point, durationMs: positive }),
  z.strictObject({
    type: z.templateLiteral([id, ".", id]),
    version: id,
    params: z.record(id, z.unknown()),
  }),
])
const intent = z.strictObject({
  actionId: id,
  observationId: id,
  action,
  expect: z.strictObject({ type: z.literal("focused"), role: id }).optional(),
})
const receipt = z.object({
  actionId: id,
  status: z.enum(["accepted", "dispatched", "matched", "rejected", "cancelled", "unknown"]),
  code: id.optional(),
  observation: observation.optional(),
  injected: z.boolean().optional(),
  elapsedMs: nat.optional(),
})
const permissions = z.enum([
  "display.snapshot",
  "display.stream",
  "ui.observe",
  "control",
  "input.text",
  "audio.playback",
  "audio.microphone",
  "audio.output",
  "clipboard",
  "app.manage",
  "device.read",
  "device.manage",
  "network",
  "files",
  "diagnostics",
  "ime.manage",
])
const options = z.strictObject({ permissions: z.array(permissions), required: strings })
const mediaOptions = z.record(id, z.unknown()).optional()
const display = { options: mediaOptions, capability: z.literal("display.stream"), surfaceId: id }
const playback = { options: mediaOptions, capability: z.literal("audio.playback"), sourceId: id }
const microphone = { options: mediaOptions, capability: z.literal("audio.microphone") }
const eventBase = { ...binding, seq: positive }
const events = z.discriminatedUnion("type", [
  z.object({ ...eventBase, type: z.literal("ui.changed"), data: z.record(id, z.unknown()) }),
  z.object({ ...eventBase, type: z.literal("app.changed"), data: z.record(id, z.unknown()) }),
  z.object({ ...eventBase, type: z.literal("transfer.changed"), data: z.record(id, z.unknown()) }),
  z.object({
    ...eventBase,
    type: z.literal("diagnostics.changed"),
    data: z.record(id, z.unknown()),
  }),
  z.object({ ...eventBase, type: z.literal("device.changed"), data: z.record(id, z.unknown()) }),
  z.object({ ...eventBase, type: z.literal("action.changed"), data: receipt }),
  z.object({
    ...eventBase,
    type: z.literal("observation.available"),
    data: observation.extend({ frame }),
  }),
  z.object({ ...eventBase, type: z.literal("control.revoked"), data: z.object(epoch) }),
  z.object({ ...eventBase, type: z.literal("surface.changed"), data: surface }),
  z.object({
    ...eventBase,
    type: z.literal("capabilities.changed"),
    data: z.object({ version: nat }),
  }),
  z.object({
    ...eventBase,
    type: z.literal("media.ended"),
    data: z.object({ streamId: id, reason: id }),
  }),
])
const bound = z.strictObject(binding)
const track = bound.extend({ streamId: id })
const ack = z.object({ ok: z.literal(true) })
const lease = description.extend({ leaseMs: positive, resumeToken: id })
const ticket = { token: id, expiresInMs: positive }
const appId = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/)
const methods = {
  "ios.app": [
    z.union([
      bound.extend({ op: z.literal("current") }),
      bound.extend({ op: z.literal("status"), appId }),
      bound.extend({ ...epoch, op: z.enum(["launch", "stop", "restart"]), appId }),
    ]),
    z.union([
      z.strictObject({ appId }),
      z.strictObject({ state: z.enum(["unknown", "stopped", "foreground", "background"]) }),
      z.strictObject({ dispatched: z.literal(true) }),
    ]),
  ],
  hello: [
    z.strictObject({ targetId: id, versions: strings, mediaFormats: strings }),
    z.object({
      targetId: id,
      runtimeId: id,
      version: id,
      mediaFormats: strings,
      maxMessageBytes: positive.max(MAX_CONTROL_BYTES),
      uiChunks: z.literal(true).optional(),
    }),
  ],
  "session.open": [options.extend({ runtimeId: id }), lease],
  "session.describe": [bound, description],
  "session.renew": [bound, z.object({ leaseMs: positive })],
  "session.resume": [bound.extend({ resumeToken: id }), lease],
  "session.close": [bound, ack],
  "control.acquire": [bound, z.object(epoch)],
  "control.release": [bound.extend(epoch), ack],
  observe: [
    bound.extend({
      surfaceId: id,
      include: z.array(z.enum(["image", "nodes", "editor", "ime"])).optional(),
      compact: z.boolean().optional(),
      streamId: id.optional(),
      maxImageBytes: positive.optional(),
      uiChunks: z.literal(true).optional(),
    }),
    observation,
  ],
  act: [bound.extend({ ...epoch, ...intent.shape }), receipt],
  wait: [bound.extend({ actionId: id, timeoutMs: nat }), receipt],
  cancel: [bound.extend({ actionId: id }), receipt],
  "events.subscribe": [
    bound.extend({
      types: z.array(
        z.enum([
          "action.changed",
          "observation.available",
          "control.revoked",
          "surface.changed",
          "capabilities.changed",
          "media.ended",
          "ui.changed",
          "app.changed",
          "transfer.changed",
          "device.changed",
          "diagnostics.changed",
        ]),
      ),
      afterSeq: nat.optional(),
    }),
    z.object({ snapshot: description, seq: nat, window: positive }),
  ],
  "events.ack": [bound.extend({ seq: nat }), ack],
  "media.open": [
    z.discriminatedUnion("capability", [
      bound.extend(display),
      bound.extend(playback),
      bound.extend(microphone),
    ]),
    mediaHeader.extend(ticket),
  ],
  "android.invoke": [
    bound
      .extend({
        operation: id,
        params: z.record(id, z.unknown()),
        controlEpoch: positive.optional(),
        uiChunks: z.literal(true).optional(),
      })
      .refine((v) => !v.uiChunks || uiReads.has(v.operation)),
    z.record(id, z.unknown()),
  ],
  "media.configure": [track.extend({ options: z.record(id, z.unknown()) }), ack],
  "media.close": [track, ack],
  "media.requestKeyframe": [track, ack],
  "blob.open": [
    bound.extend({ blobId: id }),
    z.object({
      blobId: id,
      mimeType: id,
      length: nat,
      transport: z.literal("ws").optional(),
      ...ticket,
    }),
  ],
} as const
export type Method = keyof typeof methods
export type WireParams = { [M in Method]: z.infer<(typeof methods)[M][0]> }
export type WireResults = { [M in Method]: z.infer<(typeof methods)[M][1]> }
export type Binding = z.infer<typeof bound>
export type Capability = z.infer<typeof capability>
export type CapabilityState = Capability["state"]
export type Description = z.infer<typeof description>
export type Surface = z.infer<typeof surface>
export type Observation = z.infer<typeof observation>
export type Intent = z.infer<typeof intent>
export type Action = Intent["action"]
export type Point = z.infer<typeof point>
export type ElementRef = z.infer<typeof ref>
export type Receipt = z.infer<typeof receipt>
export type Permission = z.infer<typeof permissions>
export type SessionOptions = z.infer<typeof options>
export type SessionEvent = z.infer<typeof events>
type Unbound<T> = T extends Binding ? Omit<T, keyof Binding> : never
export type MediaRequest = Unbound<WireParams["media.open"]>
export type Request = {
  [M in Method]: { jsonrpc: "2.0"; id: string; method: M; params: WireParams[M] }
}[Method]
export type Notification = { jsonrpc: "2.0"; method: "event"; params: SessionEvent }
const rpc = z.literal("2.0")
const notification = z.strictObject({ jsonrpc: rpc, method: z.literal("event"), params: events })
const failure = z.strictObject({
  jsonrpc: rpc,
  id: id.nullable(),
  error: z.object({ code: z.int(), message: id, data: z.object({ code: id }).optional() }),
})
export type Failure = z.infer<typeof failure>
export type Response<M extends Method = Method> =
  | Failure
  | { jsonrpc: "2.0"; id: string; result: WireResults[M] }
export class ProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

export function parseText(text: string): unknown {
  // The protocol package has no TextEncoder/Node dependency. Count UTF-8 octets.
  let bytes = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number
    bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4
    if (bytes > MAX_CONTROL_BYTES) throw new ProtocolError(-32600, "Message too large")
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new ProtocolError(-32700, "Parse error")
  }
}
function validate<T extends z.ZodType>(schema: T, value: unknown, code = -32600): z.output<T> {
  const result = schema.safeParse(value)
  if (!result.success)
    throw new ProtocolError(code, code === -32602 ? "Invalid params" : "Invalid message")
  return result.data
}
const request = z.strictObject({ jsonrpc: rpc, id, method: id, params: z.unknown().optional() })
export function decodeRequest(text: string): Request {
  const envelope = validate(request, parseText(text))
  if (!Object.hasOwn(methods, envelope.method)) throw new ProtocolError(-32601, "Method not found")
  const method = envelope.method as Method
  return {
    ...envelope,
    method,
    params: validate(methods[method][0], envelope.params, -32602),
  } as Request
}
export function encodeRequest(input: Request): string {
  const text = JSON.stringify(input)
  decodeRequest(text)
  return text
}
const success = z.strictObject({ jsonrpc: rpc, id, result: z.unknown() })
const chunk = z.strictObject({
  jsonrpc: rpc,
  method: z.literal("ui.chunk"),
  params: z.strictObject({ id, index: nat, data: z.string().min(1) }),
})
const end = z.strictObject({ uiChunks: positive })

// Only an opted-in, outstanding UI request owns a parts array. No partial result
// reaches callers, even when notifications and other responses are interleaved.
export function decodeServerFrame(
  text: string,
  lookup: (id: string) => Method | undefined,
  parts: (id: string) => string[] | undefined,
): Response | Notification | undefined {
  const raw = parseText(text)
  if (raw && typeof raw === "object") {
    if ("method" in raw && raw.method === "ui.chunk") {
      const { params } = validate(chunk, raw)
      const list = parts(params.id)
      if (!list || list.length !== params.index) throw new ProtocolError(-32600, "Invalid UI chunk")
      list.push(params.data)
      return
    }
    if ("id" in raw && typeof raw.id === "string" && !("error" in raw)) {
      const list = parts(raw.id)
      if (list?.length) {
        const marker = validate(success, raw)
        if (validate(end, marker.result).uiChunks !== list.length)
          throw new ProtocolError(-32600, "Incomplete UI response")
        const reply = validate(success, JSON.parse(list.join("")))
        if (reply.id !== marker.id) throw new ProtocolError(-32600, "UI response mismatch")
        return decodeReply(reply, lookup)
      }
      if (list && "result" in raw && end.safeParse(raw.result).success)
        throw new ProtocolError(-32600, "Missing UI chunks")
    }
  }
  return decodeReply(raw, lookup)
}

export function decodeServerMessage(
  text: string,
  lookup: (id: string) => Method | undefined,
): Response | Notification {
  return decodeReply(parseText(text), lookup)
}

function decodeReply(
  raw: unknown,
  lookup: (id: string) => Method | undefined,
): Response | Notification {
  if (raw && typeof raw === "object") {
    if ("method" in raw) return validate(notification, raw)
    if ("error" in raw) return validate(failure, raw)
  }
  const reply = validate(success, raw)
  const method = lookup(reply.id)
  if (!method || !Object.hasOwn(methods, method))
    throw new ProtocolError(-32600, "Unknown response id")
  return { ...reply, result: validate(methods[method][1], reply.result) }
}
export function encodeServerMessage(message: Response | Notification, method?: Method): string {
  const text = JSON.stringify(message)
  decodeServerMessage(text, () => method)
  return text
}
