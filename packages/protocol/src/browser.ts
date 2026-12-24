import { z } from "zod"
import type { Observation } from "./control.js"
import { keyboardKeys } from "./keyboard.js"

const ref = z.string().min(1).max(160)
const point = z.int().min(0).max(100000)
const delta = z.int().min(-10000).max(10000)
const url = z.string().min(1).max(4096)
const value = z.string().max(4096)
const surfaceId = ref
export type BrowserOption = {
  ref: string
  label: string
  group?: string
  selected: boolean
  enabled: boolean
}
export type BrowserObservation = Omit<Observation, "nodes"> & {
  nodes?: (NonNullable<Observation["nodes"]>[number] & {
    options?: BrowserOption[]
    optionsTruncated?: boolean
  })[]
}

function extension<T extends string, S extends z.ZodRawShape>(type: T, params: S) {
  return z.strictObject({
    type: z.literal(type),
    version: z.literal("1"),
    params: z.strictObject(params),
  })
}

// These are an opt-in profile of Intent.action. Other providers keep their own action sets.
const actions = [
  z.strictObject({ type: z.literal("activate"), target: z.strictObject({ ref }) }),
  z.strictObject({ type: z.literal("typeText"), text: value.min(1) }),
  extension("browser.navigate", { url }),
  extension("browser.newTab", { url }),
  extension("browser.selectTab", { surfaceId }),
  extension("browser.closeTab", {}),
  extension("browser.back", {}),
  extension("browser.forward", {}),
  extension("browser.reload", {}),
  extension("browser.fill", { ref, value }),
  z.strictObject({
    type: z.literal("browser.selectOption"),
    version: z.literal("1"),
    params: z.union([
      z.strictObject({
        ref,
        optionRef: ref.describe("Use options[].ref from this control in the latest observation."),
      }),
      z.strictObject({ ref, value: value.describe("Exact HTML value if already known.") }),
    ]),
  }),
  extension("pointer.hover", { ref }),
  extension("pointer.doubleClick", { ref }),
  extension("pointer.click", { x: point, y: point }),
  extension("pointer.scroll", { deltaX: delta, deltaY: delta, ref: ref.optional() }),
  extension("keyboard.press", {
    key: z.enum(keyboardKeys),
  }),
] as const
const schema = z.discriminatedUnion("type", actions)
export type BrowserAction = z.infer<typeof schema>
export function parseBrowserAction(input: unknown): BrowserAction | undefined {
  return schema.safeParse(input).data
}

export function browserActionSchemas(
  text: boolean,
  tabs: boolean,
  owned: boolean,
): { type: string; json: Record<string, unknown> }[] {
  return actions.flatMap((action) => {
    const type = action.shape.type.value
    if (
      !text &&
      ["typeText", "browser.fill", "browser.selectOption", "keyboard.press"].includes(type)
    )
      return []
    if (!owned && type === "browser.closeTab") return []
    if (!tabs && ["browser.newTab", "browser.selectTab", "browser.closeTab"].includes(type))
      return []
    const { $schema, ...json } = z.toJSONSchema(action)
    return [{ type, json }]
  })
}
