import { setTimeout as sleep } from "node:timers/promises"
import { AndroidApplications, type AndroidSession, type Device } from "@reinkit/host"
import type { Send } from "./video.js"

export class Notice extends Error {}

async function resolveSource(session: AndroidSession, requested: string) {
  const target = requested.trim()
  if (!target) return { capability: "audio.playback", sourceId: "all" } as const
  const uid = /^[0-9]+$/.test(target)
    ? Number(target)
    : (await new AndroidApplications(session.client, session.binding).info(target)).uid
  if (!Number.isInteger(uid) || uid < 0 || uid > 0x7fffffff)
    throw new Notice("无法识别应用 UID，请检查包名或 UID。")
  return { capability: "audio.playback", sourceId: `uid:${uid}` } as const
}

type Source = Awaited<ReturnType<typeof resolveSource>>
type Status = { state: string; reason?: string; constraints?: { sourceId?: string } }

export function companionIssue(reason?: string) {
  switch (reason) {
    case "app_missing":
      return "未安装 Companion，请在设备上确认安装。"
    case "app_stopped":
      return "Companion 已被强停，请手动重新启动。"
    case "signer_unavailable":
      return "设备无法验证 Shell 或 Companion 的签名，已停止接入。"
    case "signer_mismatch":
      return "Shell 与 Companion 签名不一致，请使用同一构建的安装包。"
    case "version_mismatch":
      return "Companion 与 Shell 版本不匹配，请更新 Runtime。"
    case "retry_exhausted":
      return "Companion 已安装，但多次连接失败，请重启 Runtime。"
    case "bootstrap_unavailable":
      return "设备系统不支持当前的 Companion 启动方式。"
    case "heartbeat_timeout":
      return "Companion 暂时无响应，请稍后重试。"
    case "connecting":
    case "app_died":
    case "bootstrap_failed":
    case "registration_timeout":
      return "正在连接 Companion，请稍后重试。"
    default:
      return "Companion 暂未连接，请检查设备上的安装状态。"
  }
}

async function authorize(session: AndroidSession, source: Source, signal: AbortSignal, send: Send) {
  const { capability } = source
  const status = async () => {
    const result = (await session.invoke("audio.status")) as Record<string, Status>
    const state = result[capability]
    if (!state || state.state === "unavailable") {
      const app = (await session.describe()).capabilities["android.companion"]
      throw new Notice(
        app?.state === "ready"
          ? "Companion 已连接，应用声音服务未就绪，请稍后重试。"
          : companionIssue(app?.reason),
      )
    }
    if (state.state === "unsupported")
      throw new Notice("设备不支持此音源。应用内音需要 Android 10 及以上。")
    return state
  }
  const initial = await status()
  if (initial.state !== "needsConsent" || initial.reason === "pending")
    throw new Notice("该音源已被占用或正在等待其他授权。")
  signal.throwIfAborted()
  await session.acquireControl()
  let pending = false
  try {
    signal.throwIfAborted()
    const consent = await session.invoke("audio.consent", source)
    if (consent.accepted !== true) throw new Notice("设备未受理音频授权。")
    pending = true
    // The operator may need to interact with the device while the prompt is visible.
    await session.releaseControl()
    await send({ type: "consent", label: source.sourceId === "all" ? "全部应用" : source.sourceId })
    const end = Date.now() + 120000
    while (Date.now() < end) {
      await sleep(350, undefined, { signal })
      const state = await status()
      signal.throwIfAborted()
      if (state.state === "ready") {
        if (state.constraints?.sourceId !== source.sourceId) {
          pending = false
          throw new Notice("音源已变化，请重新开启。")
        }
        const track = await session.openMedia(
          {
            ...source,
            options: { codec: "pcm_s16le", sampleRate: 48000, channels: 1 },
          },
          { livePlayback: true },
        )
        pending = false
        return track
      }
      if (state.reason !== "pending") {
        pending = false
        if (state.reason === "consent_timeout") throw new Notice("等待设备授权超时。")
        throw new Notice(state.reason === "denied" ? "设备已拒绝音频授权。" : "音频授权已结束。")
      }
    }
    throw new Notice("等待设备授权超时。")
  } finally {
    // Only cancel our own unconsumed request. Closing a live subscription releases its reader.
    try {
      if (pending) {
        await session.acquireControl()
        const current = await status()
        if (
          current.reason === "pending" ||
          (current.state === "ready" && current.constraints?.sourceId === source.sourceId)
        )
          await session.invoke("audio.stop", { capability })
      }
    } finally {
      if (session.controlEpoch !== undefined) await session.releaseControl()
    }
  }
}

async function playbackEnded(session: AndroidSession) {
  if (session.connected === false) return "音频连接已断开，请重新开启应用声音。"
  const status = await session.invoke("audio.status").catch(() => undefined)
  const state = status?.["audio.playback"] as Status | undefined
  switch (state?.reason) {
    case "projection_revoked":
      return "Android 已撤销应用声音授权。"
    case "user_stopped":
      return "设备端已停止应用声音。"
    case "read_timeout":
    case "read_error":
      return "设备端音频读取中断，请检查播放状态后重新开启。"
    case "slow_reader":
      return "设备端音频持续积压，采集已停止。"
    case "companion_unavailable":
    case "runtime_died":
      return "音频服务已断开，请检查 Companion 连接。"
    default:
      return "应用声音传输已结束，请重新开启。"
  }
}

export type OpenSession = (
  serial: string,
  options: Parameters<Device["openSession"]>[0],
) => Promise<AndroidSession>

// A separate, short-lived session isolates audio grants and playback failures.
export async function monitorAudio(
  open: OpenSession,
  serial: string,
  runtimeId: string,
  target: string,
  signal: AbortSignal,
  send: Send,
) {
  const permissions: Parameters<OpenSession>[1]["permissions"] = ["control", "audio.playback"]
  if (target.trim() && !/^[0-9]+$/.test(target.trim())) permissions.push("app.manage")
  const session = await open(serial, { permissions, required: [] })
  try {
    if (session.binding.runtimeId !== runtimeId) throw new Notice("设备已重启，请先重新连接。")
    signal.throwIfAborted()
    const source = await resolveSource(session, target)
    const track = await authorize(session, source, signal, send)
    const stop = () => {
      void track.close().catch(() => {
        /* observed by the awaited close below */
      })
    }
    signal.addEventListener("abort", stop, { once: true })
    try {
      signal.throwIfAborted()
      const f = track.format
      if (
        f.kind !== "audio" ||
        f.codec !== "pcm_s16le" ||
        f.channels !== 1 ||
        f.sampleRate !== 48000
      )
        throw new Notice("设备返回了不支持的音频格式。")
      await send({ type: "audioReady" })
      try {
        for await (const frame of track.frames) {
          if (signal.aborted) break
          await send({ type: "pcm", gap: frame.discontinuity }, frame.data)
        }
      } catch (error) {
        if (error instanceof Error && error.message === "Invalid or overloaded media stream")
          throw new Notice("音频数据异常或持续积压，播放已停止。")
        throw new Notice("音频传输中断，请检查设备连接后重新开启。")
      }
      if (!signal.aborted) throw new Notice(await playbackEnded(session))
    } finally {
      signal.removeEventListener("abort", stop)
      await track.close()
    }
  } finally {
    await session.close()
  }
}
