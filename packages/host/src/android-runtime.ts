import { readFile } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { services, shell, streamPackage } from "./adb/services.js"
import type { AdbTransport } from "./android-adb.js"

const home = "/data/local/tmp/reinkit"
const identity = "id -u; getprop ro.serialno; getprop ro.build.version.sdk; am get-current-user"

type DeviceOptions = { hardwareSerial?: string; signal?: AbortSignal }

function verify(output: string, expected?: string) {
  const [uid, serial, sdk, user, ...rest] = output.split(/\r?\n/)
  if (uid !== "2000") throw new Error("Non-root shell required")
  if (expected !== undefined && (!expected || serial !== expected))
    throw new Error("TARGET_MISMATCH")
  if (!Number.isInteger(Number(sdk)) || Number(sdk) < 26) throw new Error("UNSUPPORTED_ANDROID")
  if (user !== "0") throw new Error("UNSUPPORTED_USER")
  return rest
}

// Shell owns display and coordinate input. Its readiness never depends on
// PackageInstaller, the optional app, or a successful Binder registration.
export async function startAndroidShell(
  adb: AdbTransport,
  options: DeviceOptions & {
    shellApk?: URL
    recover?: boolean
    progress?: (stage: "upload" | "start") => void
  } = {},
) {
  const { hardwareSerial, signal, shellApk, recover, progress } = options
  const target = hardwareSerial ?? adb.serial
  if (!/^[a-zA-Z0-9_.:[\]-]{1,256}$/.test(target)) throw new Error("TARGET_MISMATCH")
  const read = (command: string) => {
    signal?.throwIfAborted()
    return adb.shell(command)
  }
  const [pid] = verify(await read(`${identity}; pidof reinkit.shell || true`), hardwareSerial)
  signal?.throwIfAborted()
  if (pid) return
  if (shellApk) {
    progress?.("upload")
    let bytes: Buffer
    try {
      bytes = await readFile(shellApk)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("RUNTIME_APK_MISSING")
      throw error
    }
    await read(`mkdir -p ${home} && chmod 700 ${home}`)
    signal?.throwIfAborted()
    await adb.push(`${home}/entry.apk`, bytes)
    const size = await read(
      `cd ${home} && chmod 444 entry.apk && mv -f entry.apk shell.apk && stat -c %s shell.apk`,
    )
    if (Number(size) !== bytes.length) throw new Error("SHELL_DEPLOY_FAILED")
  } else if ((await read(`test -r ${home}/shell.apk && echo ready || true`)) !== "ready") {
    throw new Error("Runtime needs deployment")
  }
  progress?.("start")
  // Legacy adbd can hang up the PTY before the child has reached setsid.
  await read(`cd ${home} || exit 1
umask 077
export CLASSPATH=${home}/shell.apk
trap '' HUP
setsid nohup app_process /system/bin --nice-name=reinkit.shell dev.reinkit.shell.Main ${recover ? "--recover" : "--serve"} '${target}' >out.log 2>&1 </dev/null &
i=0
while [ "$i" -lt 50 ] && ! pidof reinkit.shell >/dev/null; do
 sleep 0.1
 i=$((i+1))
done`)
  for (let i = 0; i < 50; i++) {
    if (
      (await read(
        `p=$(pidof reinkit.shell) && test "$p" = "$(head -1 ${home}/state)" && echo ready || true`,
      )) === "ready"
    )
      return
    await sleep(180, undefined, { signal })
  }
  throw new Error("SHELL_START_FAILED")
}

/** Stop only the instance identified by both the live process and its state file. */
export async function stopAndroidShell(adb: AdbTransport) {
  const state = `${home}/state`
  const [pid] = verify(await adb.shell(`${identity}; pidof reinkit.shell || true`))
  if (!pid) return
  if (!/^[1-9]\d*$/.test(pid)) throw new Error("INVALID_RUNTIME_PID")
  const [saved, name, token] = (await adb.shell(`cat ${state}`)).split(/\r?\n/)
  if (saved !== pid || !name || !/^dev\.reinkit\.[a-f0-9-]+$/.test(name) || !token)
    throw new Error("STALE_RUNTIME_STATE")
  const result = await adb.shell(
    `test "$(id -u)" = 2000 && test "$(pidof reinkit.shell)" = "${pid}" && test "$(head -1 ${state})" = "${pid}" && test "$(sed -n 2p ${state})" = '${name}' && kill -TERM ${pid} && echo stopped || true`,
  )
  if (result !== "stopped") throw new Error("RUNTIME_STOP_FAILED")
  for (let i = 0; i < 50; i++) {
    if (!(await adb.shell("pidof reinkit.shell || true"))) {
      await adb.shell(`if [ "$(head -1 ${state})" = "${pid}" ]; then rm ${state}; fi`)
      return
    }
    await sleep(200)
  }
  throw new Error("RUNTIME_STOP_TIMEOUT")
}

// Separate, opt-in installation. Never replace an existing app automatically.
// Stream into PackageInstaller so a cancelled upload leaves no APK in /data/local/tmp.
export async function installAndroidCompanion(
  adb: AdbTransport,
  apk: URL,
  options: DeviceOptions & { replace?: boolean } = {},
) {
  const { signal, hardwareSerial, replace = false } = options
  signal?.throwIfAborted()
  const link = await services(adb.source, adb.serial, { optional: true })
  try {
    signal?.throwIfAborted()
    const packages = verify(
      await shell(link, `${identity}; pm path --user 0 dev.reinkit.companion || true`),
      hardwareSerial,
    )
    if (!replace && packages.some((row) => row.startsWith("package:"))) return "present"
    signal?.throwIfAborted()
    const data = await readFile(apk)
    signal?.throwIfAborted()
    await streamPackage(link, data, replace, signal)
    return "installed"
  } finally {
    link.release()
  }
}
