import { AndroidDeviceSettings, type AndroidRotation } from "./device.js"
import type { DeviceSession } from "./index.js"
import { AndroidSession } from "./session.js"

const degrees = [0, 90, 180, 270] as const

function rotationState(state: AndroidRotation) {
  const main = state.displays.find((d) => d.id === "main")
  if (!main || degrees[main.rotation] === undefined || typeof state.auto !== "boolean")
    throw new Error("Display unavailable")
  return {
    rotation: degrees[main.rotation],
    auto: state.auto,
    ...(state.userRotation != null ? { userRotation: degrees[state.userRotation] } : {}),
    width: main.width,
    height: main.height,
  }
}

// The operator opts a specific target into this narrow API. Never hand settings to the model.
export function agentRotation(session: DeviceSession, readOnly: boolean) {
  if (!(session instanceof AndroidSession)) throw new Error("Unsupported rotation target")
  const settings = new AndroidDeviceSettings(session.client, session.binding)
  return {
    read: async () => rotationState(await settings.rotation()),
    ...(!readOnly
      ? {
          set: async (value: number | "auto") => {
            const epoch = session.controlEpoch
            if (epoch === undefined) throw new Error("Control required")
            const index = value === "auto" ? 0 : value / 90
            if (value !== "auto" && degrees[index] !== value) throw new Error("Invalid rotation")
            const writer = new AndroidDeviceSettings(session.client, session.binding, epoch)
            return rotationState(
              await writer.setRotation(value === "auto" ? "auto" : (index as 0 | 1 | 2 | 3)),
            )
          },
        }
      : {}),
  }
}

type WindowInfo = {
  windowId: number
  type: number
  layer: number
  active: boolean
  focused: boolean
  ime: boolean
  bounds: number[]
}

// Separate metadata sample. Never return system window titles or app identifiers here.
export async function agentWindows(session: DeviceSession) {
  if (!(session instanceof AndroidSession)) throw new Error("Unsupported window target")
  const raw = await session.invoke("ui.windows")
  if (
    raw.ok !== true ||
    !Array.isArray(raw.windows) ||
    !raw.windows.length ||
    raw.windows.length > 64
  )
    return undefined
  const windows = raw.windows.map(
    ({ windowId, type, layer, active, focused, ime, bounds }: WindowInfo) => {
      if (
        ![windowId, type, layer].every(Number.isSafeInteger) ||
        ![active, focused, ime].every((v) => typeof v === "boolean") ||
        !Array.isArray(bounds) ||
        bounds.length !== 4 ||
        !bounds.every(Number.isSafeInteger)
      )
        throw new Error("Invalid window metadata")
      return { windowId, type, layer, active, focused, ime, bounds }
    },
  )
  return { windows, complete: raw.truncated === false }
}
