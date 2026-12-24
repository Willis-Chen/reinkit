export const supportedVersions = ["0.1"] as const

export function negotiateVersion(offered: readonly string[]): string | undefined {
  return supportedVersions.find((version) => offered.includes(version))
}
