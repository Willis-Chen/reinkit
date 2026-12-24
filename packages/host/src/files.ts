import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { link, lstat, mkdir, open, readdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export type FileInvoke = (
  operation: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>
export type FileProgress = { transferId: string; offset: number; size: number }
export type FileOptions = {
  signal?: AbortSignal
  onProgress?: (progress: FileProgress) => void
  resumeId?: string
  replace?: boolean
}

const CHUNK = 128 * 1024
const LIMIT = 8 * 1024 ** 3
const MEMORY = 32 * 1024 ** 2
function count(n: unknown) {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > LIMIT)
    throw new Error("Invalid file size or offset")
  return n
}
function progress(entry: Record<string, unknown>): FileProgress {
  const { transferId } = entry
  if (typeof transferId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(transferId))
    throw new Error("Invalid transfer ID")
  const size = count(entry.size),
    offset = count(entry.offset)
  if (offset > size) throw new Error("Invalid transfer progress")
  return { transferId, size, offset }
}
async function hashFile(file: string, signal?: AbortSignal) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  return hash.digest("hex")
}

async function cancel(invoke: FileInvoke, transferId: string) {
  // A lost connection may leave a resumable transfer until its session expires.
  await invoke("files.cancel", { transferId }).catch(() => {})
}

async function commit(invoke: FileInvoke, transferId: string, size: number, sha256: string) {
  const result = await invoke("files.push.commit", { transferId })
  if (result.state !== "committed" || result.sha256 !== sha256 || result.size !== size)
    throw new Error("Upload integrity check failed")
  return { transferId, size, sha256 }
}

/** Strings are local filesystem paths. This helper is for the trusted Host only. */
export async function pushFile(
  invoke: FileInvoke,
  path: string,
  source: Uint8Array | string,
  options: FileOptions = {},
) {
  const { signal, onProgress, resumeId } = options
  signal?.throwIfAborted()
  const info = typeof source === "string" ? await lstat(source) : undefined
  if (info && !info.isFile()) throw new Error("Expected a regular file")
  const size = count(typeof source === "string" ? info?.size : source.length)
  const sha256 =
    typeof source === "string"
      ? await hashFile(source, signal)
      : createHash("sha256").update(source).digest("hex")
  signal?.throwIfAborted()
  const entry = resumeId
    ? await invoke("files.status", { transferId: resumeId })
    : await invoke("files.push.open", { path, size, sha256, replace: options.replace ?? false })
  const initial = progress(entry)
  const { transferId } = initial
  if (
    initial.size !== size ||
    (resumeId &&
      (transferId !== resumeId ||
        entry.path !== path ||
        entry.expected !== sha256 ||
        entry.kind !== "push"))
  )
    throw new Error("Upload resume mismatch")
  let offset = initial.offset
  const file = typeof source === "string" ? await open(source, "r") : null
  try {
    onProgress?.(initial)
    const buf = Buffer.allocUnsafe(CHUNK)
    while (offset < size) {
      signal?.throwIfAborted()
      const n = Math.min(CHUNK, size - offset)
      let data: string
      if (typeof source === "string") {
        if (!file || (await file.read(buf, 0, n, offset)).bytesRead !== n)
          throw new Error("Source changed")
        data = buf.toString("base64", 0, n)
      } else data = Buffer.from(source.subarray(offset, offset + n)).toString("base64")
      const result = progress(await invoke("files.push.chunk", { transferId, offset, data }))
      if (result.offset !== offset + n || result.size !== size || result.transferId !== transferId)
        throw new Error("Chunk acknowledgement mismatch")
      offset = result.offset
      onProgress?.(result)
    }
    signal?.throwIfAborted()
    return await commit(invoke, transferId, size, sha256)
  } catch (error) {
    await cancel(invoke, transferId)
    throw error
  } finally {
    await file?.close()
  }
}

/** Download to bounded memory, or stream into a new Host file without overwriting it. */
export function pullFile(
  invoke: FileInvoke,
  path: string,
  options: FileOptions & { to: string },
): Promise<{ size: number; sha256: string }>
export function pullFile(invoke: FileInvoke, path: string, options?: FileOptions): Promise<Buffer>
export async function pullFile(
  invoke: FileInvoke,
  path: string,
  options: FileOptions & { to?: string } = {},
): Promise<Buffer | { size: number; sha256: string }> {
  const { signal, onProgress, resumeId, to } = options
  signal?.throwIfAborted()
  const entry = resumeId
    ? await invoke("files.status", { transferId: resumeId })
    : await invoke("files.pull.open", { path })
  const initial = progress(entry)
  const { transferId, size } = initial
  if (resumeId && (transferId !== resumeId || entry.path !== path || entry.kind !== "pull"))
    throw new Error("Download resume mismatch")
  const temp = to ? `${to}.reinkit-${transferId}.part` : undefined
  const hash = createHash("sha256")
  let file: Awaited<ReturnType<typeof open>> | undefined
  let keep = false
  try {
    if (!temp && size > MEMORY) throw new Error("Set a local destination for files over 32 MiB")
    const output = temp ? undefined : Buffer.allocUnsafe(size)
    let offset = 0
    if (temp) {
      if (resumeId) {
        const info = await lstat(temp)
        if (!info.isFile() || info.size > size) throw new Error("Invalid partial file")
        offset = info.size
        for await (const chunk of createReadStream(temp, { signal })) hash.update(chunk)
      }
      file = await open(temp, resumeId ? "a" : "wx", 0o600)
    }
    onProgress?.({ transferId, size, offset })
    while (offset < size) {
      signal?.throwIfAborted()
      const result = await invoke("files.pull.chunk", {
        transferId,
        offset,
        length: Math.min(CHUNK, size - offset),
      })
      if (typeof result.data !== "string" || result.data.length > 4 * Math.ceil(CHUNK / 3))
        throw new Error("Invalid download data")
      const data = Buffer.from(result.data, "base64")
      if (
        data.length !== Math.min(CHUNK, size - offset) ||
        result.offset !== offset + data.length ||
        result.transferId !== transferId ||
        result.size !== size
      )
        throw new Error("Invalid download offset or length")
      if (file) await file.writeFile(data)
      else output?.set(data, offset)
      hash.update(data)
      offset += data.length
      onProgress?.({ transferId, size, offset })
    }
    signal?.throwIfAborted()
    const expected = await invoke("files.hash", { path })
    const sha256 = hash.digest("hex")
    if (expected.sha256 !== sha256 || expected.size !== size)
      throw new Error("Download integrity check failed")
    await invoke("files.pull.close", { transferId })
    if (output) return output
    if (!to || !temp) throw new Error("Missing local path")
    await link(temp, to)
    return { size, sha256 }
  } catch (error) {
    try {
      await invoke("files.cancel", { transferId })
    } catch {
      keep = !signal?.aborted
    }
    throw error
  } finally {
    await file?.close()
    if (file && temp && !keep) await unlink(temp)
  }
}

/** The device fetches the URL. The Host never forwards bearer headers or follows redirects. */
export async function pushUrl(
  invoke: FileInvoke,
  path: string,
  url: string,
  expected: { size: number; sha256: string },
  options: FileOptions = {},
) {
  const { signal, onProgress } = options
  signal?.throwIfAborted()
  const { size, sha256 } = expected
  count(size)
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("SHA-256 required")
  let result = await invoke("files.push.url", {
    path,
    url,
    size,
    sha256,
    replace: options.replace ?? false,
  })
  const { transferId } = progress(result)
  try {
    while (true) {
      signal?.throwIfAborted()
      const current = progress(result)
      if (current.transferId !== transferId || current.size !== size)
        throw new Error("Download metadata mismatch")
      onProgress?.(current)
      if (result.state === "ready") break
      if (result.state !== "active") throw new Error("Device URL download failed")
      await delay(100, undefined, { signal })
      result = await invoke("files.status", { transferId })
    }
    signal?.throwIfAborted()
    return await commit(invoke, transferId, size, sha256)
  } catch (error) {
    await cancel(invoke, transferId)
    throw error
  }
}

type DirectoryOptions = Omit<FileOptions, "resumeId">
function segment(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[\p{L}\p{N}_. -]+$/u.test(value) ||
    /^\.{1,2}$/.test(value) ||
    value.trim() === "" ||
    Buffer.byteLength(value) > 240
  )
    throw new Error("Unsafe directory entry")
  return value
}

export async function pushDirectory(
  invoke: FileInvoke,
  path: string,
  local: string,
  options: DirectoryOptions = {},
) {
  options.signal?.throwIfAborted()
  if (!(await lstat(local)).isDirectory()) throw new Error("Expected a directory")
  await invoke("files.mkdir", { path })
  for (const entry of await readdir(local, { withFileTypes: true })) {
    const target = `${path}/${segment(entry.name)}`
    const child = join(local, entry.name)
    if (entry.isDirectory()) await pushDirectory(invoke, target, child, options)
    else if (entry.isFile()) await pushFile(invoke, target, child, options)
    else throw new Error("Non-regular source entry")
  }
}

export async function pullDirectory(
  invoke: FileInvoke,
  path: string,
  local: string,
  options: DirectoryOptions = {},
) {
  options.signal?.throwIfAborted()
  await mkdir(local, { mode: 0o700 })
  let offset = 0
  while (true) {
    const page = await invoke("files.list", { path, offset })
    if (!Array.isArray(page.entries) || page.entries.length > 256)
      throw new Error("Invalid directory page")
    for (const entry of page.entries) {
      const name = segment(entry.name)
      const remote = `${path}/${name}`,
        target = join(local, name)
      if (remote.split("/").length > 32) throw new Error("Directory too deep")
      if (entry.directory === true) await pullDirectory(invoke, remote, target, options)
      else if (entry.directory === false) await pullFile(invoke, remote, { ...options, to: target })
      else throw new Error("Invalid directory entry")
    }
    if (page.nextOffset === undefined) break
    if (
      !page.entries.length ||
      page.nextOffset !== offset + page.entries.length ||
      page.nextOffset > 100000
    )
      throw new Error("Invalid directory offset")
    offset = page.nextOffset
  }
}
