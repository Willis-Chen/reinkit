import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export function fixture(pkg, permission) {
  const sdk = process.env.ANDROID_HOME
  assert(sdk, "Set ANDROID_HOME to the ReinKit SDK")
  const jar = join(sdk, "platforms/android-37.0/android.jar")
  const tools = join(sdk, "build-tools/36.0.0")
  const cwd = mkdtempSync(join(tmpdir(), "reinkit-fixture-"))
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, timeout: 30000 })
  try {
    writeFileSync(
      join(cwd, "AndroidManifest.xml"),
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${pkg}" android:versionCode="1" android:versionName="1">
  <uses-sdk android:minSdkVersion="26" android:targetSdkVersion="35"/>
  ${permission ? `<uses-permission android:name="${permission}"/>` : ""}
  <application android:debuggable="true" android:testOnly="true" android:label="ReinKit test">
    <activity android:name=".Demo" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
      <intent-filter>
        <action android:name="android.intent.action.VIEW"/>
        <category android:name="android.intent.category.DEFAULT"/>
        <category android:name="android.intent.category.BROWSABLE"/>
        <data android:scheme="reinkitfixture"/>
      </intent-filter>
      <intent-filter>
        <action android:name="android.intent.action.SEND"/>
        <category android:name="android.intent.category.DEFAULT"/>
        <data android:mimeType="*/*"/>
      </intent-filter>
    </activity>
  </application>
</manifest>`,
    )
    writeFileSync(
      join(cwd, "Demo.java"),
      `package ${pkg};
public class Demo extends android.app.Activity {
  @Override public void onCreate(android.os.Bundle state) {
    super.onCreate(state);
    android.content.Intent i = getIntent();
    String result = i.getStringExtra("test");
    if (i.ACTION_VIEW.equals(i.getAction())) result = i.getDataString();
    if (i.ACTION_SEND.equals(i.getAction())) result = i.getStringExtra(i.EXTRA_TEXT);
    if (result == null) result = "launch";
    try (java.io.FileOutputStream out = openFileOutput("result", MODE_PRIVATE)) {
       out.write(result.getBytes("UTF-8"));
    } catch (java.io.IOException e) { throw new RuntimeException(e); }
  }
}`,
    )
    run(
      join(tools, "aapt2"),
      "link",
      "-I",
      jar,
      "--manifest",
      "AndroidManifest.xml",
      "-o",
      "unsigned.apk",
    )
    run("javac", "--release", "11", "-classpath", jar, "Demo.java")
    run(join(tools, "d8"), "--min-api", "26", "--lib", jar, "--output", ".", "Demo.class")
    run("zip", "-q", "unsigned.apk", "classes.dex")
    run(
      "keytool",
      "-genkeypair",
      "-alias",
      "fixture",
      "-keystore",
      "fixture.jks",
      "-storepass",
      "android",
      "-keypass",
      "android",
      "-keyalg",
      "EC",
      "-dname",
      "CN=ReinKit Fixture",
      "-validity",
      "2",
    )
    run(
      join(tools, "apksigner"),
      "sign",
      "--ks",
      "fixture.jks",
      "--ks-pass",
      "pass:android",
      "--key-pass",
      "pass:android",
      "--out",
      "fixture.apk",
      "unsigned.apk",
    )
    return readFileSync(join(cwd, "fixture.apk"))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
