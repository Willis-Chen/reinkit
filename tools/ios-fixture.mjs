import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { requireBootedSimulator, simctl } from "./ios-simulator.mjs"

export const fixtureId = "dev.reinkit.inputfixture"
export async function installFixture(udid) {
  requireBootedSimulator(udid)
  const app = "ios/build/ReinKitFixture.app"
  mkdirSync(app, { recursive: true })
  const sdk = execFileSync("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"], {
    encoding: "utf8",
  }).trim()
  execFileSync(
    "xcrun",
    [
      "--sdk",
      "iphonesimulator",
      "swiftc",
      "-parse-as-library",
      "-sdk",
      sdk,
      "-target",
      "arm64-apple-ios17.0-simulator",
      "-warnings-as-errors",
      "tools/ios-fixture.swift",
      "-o",
      `${app}/Fixture`,
    ],
    { stdio: "inherit" },
  )
  writeFileSync(
    `${app}/Info.plist`,
    JSON.stringify({
      CFBundleIdentifier: fixtureId,
      CFBundleExecutable: "Fixture",
      CFBundleName: "ReinKit Fixture",
      CFBundleVersion: "1",
      CFBundlePackageType: "APPL",
      CFBundleShortVersionString: "1.0",
      UILaunchScreen: {},
      UIApplicationSceneManifest: {
        UISceneConfigurations: {
          UIWindowSceneSessionRoleApplication: [{ UISceneDelegateClassName: "FixtureScene" }],
        },
      },
      MinimumOSVersion: "17.0",
    }),
  )
  execFileSync("plutil", ["-convert", "xml1", `${app}/Info.plist`])
  execFileSync("codesign", ["--force", "--sign", "-", app])
  simctl("install", udid, app)
  simctl("launch", "--terminate-running-process", udid, fixtureId)
}
