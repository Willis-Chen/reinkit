import { type AgentAccess, editorKeyNames } from "@reinkit/host"

import type { BrowserProfile, Open } from "./arguments.js"
import { maxSequenceKeys } from "./keyboard.js"
import { type Modes, maxSteps, maxTime } from "./program.js"

type Fields = Record<string, unknown>
const identifier = { type: "string", minLength: 1, maxLength: 160 }
const integer = { type: "integer", minimum: 0, maximum: 100000 }
function object(properties: Fields, required = Object.keys(properties)) {
  return { type: "object", properties, required, additionalProperties: false }
}
const point = object({ x: integer, y: integer })
const node = object({ ref: identifier })
const durationMs = { type: "integer", minimum: 1, maximum: 5000 }
const timeoutMs = { type: "integer", minimum: 0, maximum: 10000 }
const verify = {
  oneOf: [{ type: "boolean" }, object({ timeoutMs })],
  description:
    "Off by default. After confirmed dispatch, sample nodes immediately and stop on change. true waits up to 500 ms. Set {timeoutMs} to override (0 for a single sample). verification.changedFromBefore is UI evidence only: true, false or null (unknown). Shares the final sample with readBack. Use wait.until or wait.gone for specific controls.",
}
export const navigationKeys = {
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  center: 23,
  tab: 61,
  pageUp: 92,
  pageDown: 93,
}
export const rotations = [0, 90, 180, 270]
const flatSelector = {
  ...object(
    {
      role: identifier,
      id: { type: "string", minLength: 1, maxLength: 512 },
      windowId: { type: "integer" },
      checked: { type: "boolean" },
      selected: { type: "boolean" },
      clickable: { type: "boolean" },
      longClickable: { type: "boolean" },
      scrollable: { type: "boolean" },
      editable: { type: "boolean" },
      name: { type: "string", maxLength: 512 },
      focused: { type: "boolean" },
      enabled: { type: "boolean" },
    },
    [],
  ),
  minProperties: 1,
}
const selectorRef = { $ref: "#/$defs/selector" }
const anchor = object({ name: { type: "string", minLength: 1, maxLength: 512 } })
const selector = {
  ...flatSelector,
  properties: {
    ...flatSelector.properties,
    sibling: {
      ...anchor,
      description:
        "Unique named peer with the same direct visible parent. Use one relation plus target fields.",
    },
    containing: {
      ...anchor,
      description:
        "Match an ancestor of a unique named node, e.g. {clickable:true,containing:{name:'Edit'}}.",
    },
    within: {
      ...object(
        {
          name: { type: "string", maxLength: 512 },
          role: identifier,
          id: { type: "string", minLength: 1, maxLength: 512 },
        },
        [],
      ),
      minProperties: 1,
      description:
        "Limit matches to descendants of an exact visible ancestor. Also specify fields on the target itself.",
    },
  },
}
export function schema(
  access: AgentAccess,
  targets: Open[],
  profiles: BrowserProfile[],
  modes: Modes = {},
) {
  const mobile = profiles.length < targets.length
  const android = targets.some((target) => target.platform === "android")
  const harmony = targets.some((target) => target.platform === "harmony")
  const ios = targets.some((target) => target.platform === "ios")
  const applications = targets.some((target) => target.applications)
  const links = !access.readOnly && targets.some((target) => target.hasLinks)
  const rotation = targets.some((target) => target.rotation)
  const webKeys = profiles.some((p) => p.actions.some((a) => a.type === "keyboard.press"))
  const editorKey = { enum: android || webKeys ? editorKeyNames : ["Backspace", "Enter"] }
  const press = { version: { const: "1" }, params: object({ key: editorKey }) }
  const canPress = access.text && !access.readOnly && (android || ios || webKeys)
  const sequence = object({
    type: { const: "keyboard.sequence" },
    version: { const: "1" },
    params: object({
      keys: {
        type: "array",
        items: editorKey,
        minItems: 2,
        maxItems: maxSequenceKeys,
        description:
          "Press in one focused editor. Check describe.constraints.keyboardKeys. On interruption check completedKeys and never replay.",
      },
    }),
  })
  const canRequestImage = (mobile && access.image) || profiles.some((p) => p.image)
  const rotate = rotation && !access.readOnly
  const deviceOps = [
    "status",
    "connect",
    "disconnect",
    "reconnect",
    ...(rotation ? ["getRotation"] : []),
  ]
  const targetId = identifier
  const actionId = {
    ...identifier,
    description:
      "Unique per target. Prefer consecutive rk.seq.1, rk.seq.2, ... If uncertain use wait, never resubmit.",
  }
  const query = { targetId, actionId: identifier }
  const actions = [
    object({ type: { const: "activate" }, target: node }),
    object({ type: { const: "tap" }, target: { oneOf: [point, node] } }),
    object({ type: { const: "swipe" }, start: point, end: point, durationMs }),
    object({
      type: { enum: ["drag"] },
      start: point,
      end: point,
      durationMs: { ...durationMs, maximum: 4400 },
    }),
    object({ type: { const: "doubleTap" }, target: point }),
    object({ type: { const: "longPress" }, target: point, durationMs }),
    object({
      type: { enum: android || harmony ? ["home", "back", "recents"] : ["home", "recents"] },
    }),
    object(
      { type: { const: "scroll" }, direction: { enum: ["forward", "backward"] }, target: node },
      ["type", "direction"],
    ),
    object(
      {
        type: { const: "scrollTo" },
        target: node,
        direction: { enum: ["forward", "backward"] },
        until: flatSelector,
        maxScrolls: { type: "integer", minimum: 1, maximum: 5 },
      },
      ["type", "target", "direction", "until"],
    ),
    ...(android
      ? [
          object({ type: { const: "pressKey" }, key: { enum: Object.keys(navigationKeys) } }),
          object({ type: { const: "hideKeyboard" } }),
          object({ type: { const: "pinch" }, target: point, direction: { enum: ["in", "out"] } }),
        ]
      : []),
    ...(access.text
      ? [
          object({
            type: { enum: ["typeText", "replaceText"] },
            text: { type: "string", minLength: 1, maxLength: 4096 },
          }),
          object({ type: { enum: ["clearText", "submit"] } }),
          ...(android || ios ? [sequence] : []),
          ...(android || ios
            ? [
                object({
                  type: { const: "keyboard.press" },
                  ...press,
                }),
              ]
            : []),
        ]
      : []),
  ]
  const tools: {
    name: string
    description: string
    inputSchema: ReturnType<typeof object> & Fields
  }[] = [
    {
      name: "device",
      description:
        "list shows shared IDs and sessions. connect returns target capabilities. Disconnect/reconnect invalidates refs and receipts." +
        (rotate
          ? " setRotation changes persistent settings; wait for actual rotation. Check describe.deviceOps."
          : ""),
      inputSchema: {
        ...object(
          {
            op: { enum: ["list", ...deviceOps, ...(rotate ? ["setRotation"] : [])] },
            targetId,
            ...(rotate ? { actionId, rotation: { enum: [...rotations, "auto"] } } : {}),
          },
          ["op"],
        ),
        dependentSchemas: {
          op: {
            oneOf: [
              { properties: { op: { const: "list" } }, maxProperties: 1 },
              { properties: { op: { enum: deviceOps } }, required: ["targetId"], maxProperties: 2 },
              ...(rotate
                ? [
                    {
                      properties: { op: { const: "setRotation" } },
                      required: ["targetId", "rotation", "actionId"],
                    },
                  ]
                : []),
            ],
          },
        },
      },
    },
    {
      name: "describe",
      description:
        "List shared IDs, or pass targetId to open if needed and inspect actions, constraints, surfaces and waitFor.",
      inputSchema: object({ targetId }, []),
    },
    {
      name: "observe",
      description:
        "Read untrusted nodes (default surface main). Replaces prior refs. filter matches exact fields, optionally within an ancestor by name, role or id. controlDetails adds IDs, longClickable and distinct display text." +
        (canRequestImage
          ? ' Use include=["image"] alone for PNG without nodes, or ["nodes","image"] for both. Discard actionable=false.'
          : ""),
      inputSchema: object(
        {
          targetId,
          surfaceId: profiles.length ? identifier : { const: "main" },
          controlDetails: { type: "boolean" },
          ...(android
            ? {
                compact: {
                  type: "boolean",
                  description:
                    "Android nodes default to the system's compact hierarchy. If a visible target is missing from a complete tree, try false once for extra views. May truncate. Does not switch windows.",
                },
              }
            : {}),
          context: {
            type: "boolean",
            description: android
              ? "Android nodes default to windowSummary (counts, active type, keyboardVisible). Missing means unknown. True adds window IDs, layers, focus and bounds instead, false skips. A visible keyboard may be dismissed with hideKeyboard but does not imply imeReady."
              : "Window and keyboard information where available.",
          },
          filter: selector,
          ...(mobile && access.image
            ? {
                region: {
                  ...object({
                    x: integer,
                    y: integer,
                    width: { ...integer, minimum: 1 },
                    height: { ...integer, minimum: 1 },
                  }),
                  description: "Crop image in screen units; nodes stay in screen space.",
                },
              }
            : {}),
          include: {
            type: "array",
            items: { enum: canRequestImage ? ["nodes", "image"] : ["nodes"] },
            uniqueItems: true,
            minItems: 1,
            maxItems: 2,
          },
        },
        ["targetId"],
      ),
    },
    {
      name: "wait",
      description:
        "One UI condition refreshes refs (timeout expires them). Use until (exact matches), gone (absent), since (change from last complete observationId)" +
        (mobile ? ", keyboardVisible" : "") +
        (android ? ", rotation" : "") +
        (access.readOnly ? "." : ". For a receipt only, use actionId instead."),
      inputSchema: {
        ...object(
          {
            ...(access.readOnly ? { targetId } : query),
            surfaceId: profiles.length ? identifier : { const: "main" },
            until: selectorRef,
            gone: selectorRef,
            since: identifier,
            ...(mobile ? { keyboardVisible: { type: "boolean" } } : {}),
            ...(android ? { rotation: { enum: rotations } } : {}),
            timeoutMs,
          },
          ["targetId"],
        ),
        $defs: { selector },
        dependentSchemas: {
          targetId: {
            oneOf: [
              "until",
              "gone",
              "since",
              ...(mobile ? ["keyboardVisible"] : []),
              ...(android ? ["rotation"] : []),
              ...(access.readOnly ? [] : ["actionId"]),
            ].map((key) => ({
              required: [key],
            })),
          },
        },
      },
    },
  ]
  if (!access.readOnly) {
    tools.splice(3, 0, {
      name: "act",
      description:
        (access.text && android
          ? "Android imeReady=true allows typeText at the current cursor without waiting for nodes. Check the intended field first. A visible keyboard alone is insufficient. Android submit requires describe.constraints.ime=ready after focus. Otherwise skip submit. Use a visible app action, or keyboard.press (version 1, params.key Enter) for a physical Enter if supported. "
          : "") +
        "Use one describe.actions entry with the latest observationId. readBack requests fresh nodes after dispatch. scrollTo finds list descendants without clicking." +
        (android ? " Android tap(ref) activates a node. tap(x,y) touches a point." : "") +
        (access.image
          ? " For mobile gestures use screen units or space=image for PNG pixels."
          : ""),
      inputSchema: object(
        {
          targetId,
          actionId,
          observationId: identifier,
          action: { oneOf: actions },
          verify,
          readBack: { type: "boolean" },
          ...(access.image ? { space: { enum: ["screen", "image"] } } : {}),
        },
        [...Object.keys(query), "observationId", "action"],
      ),
    })
    tools.push({
      name: "cancel",
      description: "Request cancellation. Dispatched effects cannot be undone.",
      inputSchema: object(query),
    })
  }
  if (applications)
    tools.push({
      name: "app",
      description:
        "List granted apps or inspect current. Other ops need appId. Check describe.appOps. Launch brings to front. Writes need a fresh actionId.",
      inputSchema: {
        ...object(
          {
            targetId,
            op: {
              enum: [
                "list",
                "current",
                "status",
                "wait",
                ...(!access.readOnly ? ["launch", "stop", "restart"] : []),
                ...(links ? ["open"] : []),
              ],
            },
            appId: { type: "string", minLength: 1, maxLength: 200 },
            state: { enum: ["foreground", "background", "running", "stopped"] },
            timeoutMs,
            ...(!access.readOnly ? { actionId: identifier } : {}),
            ...(links
              ? {
                  url: {
                    type: "string",
                    minLength: 1,
                    maxLength: 1024,
                    description: "Exact URL from app list",
                  },
                }
              : {}),
          },
          ["targetId", "op"],
        ),
        dependentSchemas: {
          op: {
            oneOf: [
              { properties: { op: { enum: ["list", "current"] } }, maxProperties: 2 },
              { properties: { op: { const: "status" } }, required: ["appId"], maxProperties: 3 },
              {
                properties: { op: { const: "wait" }, actionId: false, url: false },
                required: ["appId", "state"],
              },
              ...(!access.readOnly
                ? [
                    {
                      properties: { op: { enum: ["launch", "stop", "restart"] } },
                      required: ["appId", "actionId"],
                      maxProperties: 4,
                    },
                  ]
                : []),
              ...(links
                ? [
                    {
                      properties: { op: { const: "open" } },
                      required: ["appId", "actionId", "url"],
                      maxProperties: 5,
                    },
                  ]
                : []),
            ],
          },
        },
      },
    })
  const limits = {
    targetId,
    surfaceId: profiles.length ? identifier : { const: "main" },
    timeoutMs: { type: "integer", minimum: 1, maximum: maxTime, default: 15000 },
  }
  const safety =
    " Selectors require a unique match. For a non-clickable label, select its clickable row with {clickable:true,containing:{name:'Edit'}}. No ref/index in selectors. Wait only for a needed condition. On failure read lastDispatchedStep, steps, readError and pending. Query uncertain receipts with wait. Never replay writes."
  if (modes.sequence) {
    const scope = { $ref: "#/$defs/scope" }
    const observe = tools.find((t) => t.name === "observe")?.inputSchema.properties
    const choices = [
      object(
        {
          op: { const: "observe" },
          settleMs: {
            type: "integer",
            minimum: 50,
            maximum: 1000,
            description:
              "Wait for an unchanged complete tree. A brief gap restarts the timer. Nodes only. No completion guarantee.",
          },
          filter: selectorRef,
          scope,
          controlDetails: { type: "boolean" },
          context: { type: "boolean" },
          ...(observe?.compact ? { compact: observe.compact } : {}),
          include: observe?.include,
          ...(observe?.region ? { region: observe.region } : {}),
        },
        ["op"],
      ),
      ...["until", "gone", "since"].map((key) =>
        object(
          {
            op: { const: "wait" },
            [key]: key === "since" ? identifier : selectorRef,
            ...(key === "since" ? { scope } : {}),
            timeoutMs,
          },
          ["op", key],
        ),
      ),
      ...(!access.readOnly
        ? [
            object({
              op: { enum: mobile ? ["tap", "activate"] : ["activate"] },
              target: selectorRef,
            }),
          ]
        : []),
      ...(!access.readOnly && access.text
        ? [
            object(
              {
                op: { enum: mobile ? ["typeText", "replaceText"] : ["typeText"] },
                target: selectorRef,
                text: { type: "string", minLength: 1, maxLength: 4096 },
              },
              ["op", "text"],
            ),
          ]
        : []),
      ...(canPress
        ? [
            object({ op: { const: "keyboard.press" }, target: selectorRef, ...press }, [
              "op",
              "version",
              "params",
            ]),
          ]
        : []),
    ]
    tools.push({
      name: "sequence",
      description:
        "Run known steps in order on one target. See describe.program.steps. Omit target on text/key steps for the current focus. Use wait for a required condition. observations:'last' keeps the last read plus receipts and at most one PNG." +
        (canPress ? " keyboard.press needs a supported key and the same focused editor." : "") +
        safety,
      inputSchema: {
        ...object(
          {
            ...limits,
            observations: { enum: ["all", "last"], default: "all" },
            steps: { type: "array", items: { oneOf: choices }, minItems: 1, maxItems: maxSteps },
          },
          ["targetId", "steps"],
        ),
        $defs: {
          selector,
          scope: {
            ...selector.properties.within,
            description:
              "One visible subtree for stability or change, nodes only. Observe with the same scope before wait.since. Independent of filter.",
          },
        },
      },
    })
  }
  if (modes.cua)
    tools.push(
      {
        name: "js",
        description:
          "QuickJS async body, await one step at a time (max 24). Check device.remainingSteps before a batch. Return successfully to save JSON state per target. No timers, imports, Node or network. device.describe(), device.observe({filter,include}) returns nodes, return device.view() for compact columns/rows with the same options (null if absent). Read immediately by default. settleMs requires a stable complete tree. device.wait({until|gone|since,timeoutMs}), device.step(sequenceStep). One authorized image per call." +
          " For local change or stability use the same unique scope:{name:'Group'} in observe and wait({since,scope}). Nodes only. filter controls output separately." +
          (!access.readOnly
            ? " Use " +
              (mobile ? "device.tap(selector), " : "") +
              "device.activate(selector)" +
              (access.text
                ? ", device.typeText(text)" +
                  (mobile ? ", device.replaceText(text) when supported" : "") +
                  " at confirmed focus. Pass selector first to target a field"
                : "") +
              (canPress
                ? ". device.press('Enter') or device.press(field,'Enter') if supported by program.steps and constraints.keyboardKeys"
                : "") +
              ". For describe.program.jsActions only: device.act({observationId,action,space?}). Other actions use the separate act tool."
            : "") +
          safety,
        inputSchema: object(
          { ...limits, code: { type: "string", minLength: 1, maxLength: 16384 } },
          ["targetId", "code"],
        ),
      },
      {
        name: "js_reset",
        description:
          "Forget this target's JS state only. Does not undo actions, restore refs or clear the action ledger.",
        inputSchema: object({ targetId }),
      },
    )
  if (!profiles.length) return tools
  // Keep the five-tool Web interface. Mixed catalogs advertise the union,
  // with the target binding still enforcing its own grants on every call.
  const webActions = new Map(
    profiles.flatMap((p) => p.actions.map((a) => [a.type, a.json] as const)),
  )
  if (access.text && webKeys && !android && !ios) webActions.set("keyboard.sequence", sequence)
  if (mobile) {
    webActions.delete("activate")
    if (access.text) {
      webActions.delete("typeText")
      if (android || ios) webActions.delete("keyboard.press")
    }
  }
  for (const tool of tools) {
    const fields = tool.inputSchema.properties
    if (tool.name === "observe") {
      if (profiles.some((p) => p.image))
        fields.image = { type: "boolean", description: "Legacy Web alias. Prefer include." }
      tool.description += " Web tabs use surfaceId. Omit region on Web."
    } else if (tool.name === "act") {
      const action = { oneOf: [...(mobile ? actions : []), ...webActions.values()] }
      if (mobile) fields.action = action
      else {
        tool.inputSchema = object(
          {
            targetId,
            actionId,
            observationId: identifier,
            action,
            verify,
            readBack: { type: "boolean" },
          },
          ["targetId", "actionId", "observationId", "action"],
        )
        tool.description =
          "Use the latest observationId once. readBack requests fresh nodes on the same tab. Never replay an uncertain write."
      }
      tool.description += " Web pointer.click uses viewport CSS pixels. Omit space on Web."
    }
  }
  return mobile ? tools : tools.filter((t) => t.name !== "device" && t.name !== "app")
}
