import { lookup } from "node:dns/promises"
import { BlockList, isIP } from "node:net"

// Filter destinations, including IP literals normalized by URL, before each
// public preview request. This is not a replacement for network isolation.
const reserved = new BlockList()
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
]) {
  const [address, prefix] = cidr.split("/") as [string, string]
  reserved.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4")
}
const globalV6 = new BlockList()
globalV6.addSubnet("2000::", 3, "ipv6")

function routable(address: string) {
  switch (isIP(address)) {
    case 4:
      return !reserved.check(address)
    case 6:
      return globalV6.check(address, "ipv6") && !reserved.check(address, "ipv6")
    default:
      return false
  }
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$|\.$/g, "")
}

function candidate(url: URL) {
  const name = hostname(url)
  if (isIP(name)) return routable(name)
  return name.includes(".") && !/\.(localhost|local|internal|home\.arpa|lan)$/.test(name)
}

async function resolve(name: string) {
  const results = await lookup(name, { all: true })
  return results.map((r) => r.address)
}

export function publicPreview(origin: string) {
  return (input: string) => {
    const url = URL.parse(input)
    return (
      !!url &&
      !url.username &&
      !url.password &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.origin === origin || candidate(url))
    )
  }
}

// Pin the connection to a checked address. Only explicitly authorized origins
// (the start origin or the restricted allowlist) may use local destinations.
export async function destination(url: URL, publicOrigin?: string, addresses = resolve) {
  const name = hostname(url)
  if (!publicOrigin || url.origin === publicOrigin) return name
  if (!candidate(url)) return undefined
  if (isIP(name)) return name
  const answers = await addresses(name).catch(() => [])
  if (!answers.every(routable)) return undefined
  return answers.find((address) => isIP(address) === 4) ?? answers[0]
}
