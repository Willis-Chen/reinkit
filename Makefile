.DEFAULT_GOAL := help
-include local.mk

GRADLE := ./android/gradlew -p android --console=plain
ANDROID_LINT := checkArchitecture ktlintCheck lintDebug
ANDROID_TEST := :core:test testDebugUnitTest
ANDROID_TOOLS = $(ANDROID_HOME)/build-tools/36.0.0
VERIFY_APKS = node tools/verify-apk-signatures.mjs

.PHONY: help init fmt lint test build check ci clean architecture test-interop \
        fmt-ts lint-ts test-ts build-ts check-ts \
        build-macos check-macos run-macos verify-macos verify-mixed verify-wall verify-mcp verify-mcp-matrix \
        fmt-android lint-android test-android build-android check-android

help:
	@echo 'make pack-npm | check-npm  Build the local npm archive or verify an isolated install'
	@echo 'make verify-mcp TARGET=...           MCP on a dedicated emulator or ios:<UDID>'
	@echo 'make check-web            Offline Web contracts, build and architecture'
	@echo 'make install-web          Install Playwright Chromium headless shell'
	@echo 'make verify-web           Exercise SDK and MCP on local Chromium fixtures'
	@echo 'make verify-web-monitor   Test browser sharing and control handoff'
	@echo 'make verify-web-wall      Verify two Web targets in a native macOS window'
	@echo 'make demo-web-wall [VIEWPORT=1920x1080]   Open a two-tab demo in Monitor'
	@echo 'make check-harmony        Offline HDC, driver and session checks'
	@echo 'make harmony-list [SOURCE=...]       Enumerate a trusted HDC Server'
	@echo 'make harmony-doctor TARGET=...       Probe Harmony device capabilities'
	@echo 'make verify-harmony TARGET=...       Verify a read-only device session'
	@echo 'make init                 Install lockfile-pinned Node dependencies'
	@echo 'make fmt                  Apply Biome and ktlint fixes'
	@echo 'make architecture         Check TS and Android dependency boundaries'
	@echo 'make lint | test | build  Run a stage on both stacks'
	@echo 'make check                Run all checks and build debug artifacts'
	@echo 'make test-interop         Exercise TS and JVM codecs across processes'
	@echo 'make runtime-start SERIAL=...  Deploy or reuse Shell without installing an app'
	@echo 'make runtime-companion SERIAL=...  Install the optional Companion APK'
	@echo 'make runtime-recover SERIAL=...  Recover from the installed artifacts without reinstalling'
	@echo 'make runtime-regression SERIAL=...  Reset and test a dedicated ReinKit emulator'
	@echo 'make check-ios            Check Simulator and unsigned iPhone targets offline'
	@echo 'make ios-start UDID=...   Start the iOS Simulator runtime'
	@echo 'make ios-doctor           Check local iPhone USB and signing prerequisites'
	@echo 'make run-iphone           Open Monitor and connect the USB iPhone in one step'
	@echo 'make ios-device           Sign and start on a USB iPhone (optional UDID=... TEAM=...)'
	@echo 'make verify-ios UDID=...  Verify a dedicated iOS simulator and Monitor'
	@echo 'make verify-ios-auto UDID=...  Verify Monitor auto-start on a booted dedicated simulator'
	@echo 'make run-macos            Build and open ReinKit Monitor on macOS'
	@echo 'make check-macos          Test and package the macOS viewer without devices'
	@echo 'make verify-macos SERIAL=... SECOND=...  Check two dedicated emulators'
	@echo 'make verify-mixed SERIAL=... UDID=...    Check Android and iOS together'
	@echo 'make verify-wall SERIALS="..."  Exercise group input on listed dedicated emulators'
	@echo 'make ci                   Clean checkout entry: init, then check'
	@echo 'Use -ts or -android for one stack, e.g. make check-ts'

init:
	npm ci --ignore-scripts --no-audit --no-fund

fmt: fmt-ts fmt-android
lint: lint-ts lint-android
test: test-ts test-android test-interop test-harmony test-ios test-web
build: build-ts build-android build-harmony build-web
check: check-ts check-android test-interop check-harmony test-ios check-web check-npm
ifeq ($(shell uname -s),Darwin)
check: build-macos build-ios check-ios-device
build: build-ios
endif

test-interop: build-ts
	$(GRADLE) :core:interopTest

ci: init
	$(MAKE) check

architecture:
	npm run architecture
	$(GRADLE) checkArchitecture

fmt-ts:
	npm run fmt
lint-ts:
	npm run lint
test-ts:
	npm test
build-ts:
	npm run build
check-ts:
	npm run check

.PHONY: pack-npm check-npm
pack-npm: build-ts build-android
	node tools/pack-npm.mjs
check-npm: pack-npm
	node --test tools/npm-install.test.mjs tools/release-ci.test.mjs

build-macos: build-ts
	node apps/monitor/macos/build.mjs
check-macos: lint-ts build-macos
	xcrun swiftc -warnings-as-errors apps/monitor/macos/Sources/WallLayout.swift apps/monitor/macos/Tests/WallLayoutTests.swift -o apps/monitor/macos/build/WallLayoutTests
	apps/monitor/macos/build/WallLayoutTests
	xcrun swiftc -warnings-as-errors apps/monitor/macos/Sources/MonitorSettings.swift apps/monitor/macos/Tests/MonitorSettingsTests.swift -o apps/monitor/macos/build/MonitorSettingsTests
	apps/monitor/macos/build/MonitorSettingsTests
	xcrun swiftc -warnings-as-errors apps/monitor/macos/Sources/PCMQueue.swift apps/monitor/macos/Tests/PCMQueueTests.swift -o apps/monitor/macos/build/PCMQueueTests
	apps/monitor/macos/build/PCMQueueTests
	node --test apps/monitor/service/test/*.test.mjs packages/host/test/adb-list.test.mjs packages/agent/test/*.test.mjs
run-macos: build-macos
	open "apps/monitor/macos/build/ReinKit Monitor.app"
verify-mcp-matrix: build-ts
	node tools/mcp-matrix.mjs "$(TARGET)"
verify-mcp: build-ts
	node tools/mcp-verify.mjs "$(TARGET)"
verify-mixed: build-ts
	node apps/monitor/macos/build.mjs --smoke
	node tools/macos-verify.mjs --mixed "$(strip $(SERIAL) $(SECOND))" "$(UDID)" $(if $(filter 1,$(IOS_INPUT)),--ios-input)
verify-wall: build-ts
	node apps/monitor/macos/build.mjs --smoke
	node tools/macos-verify.mjs --wall "$(SERIALS)" $(if $(filter 1,$(MCP)),--mcp) $(if $(filter 1,$(LAYOUT_ONLY)),--layout-only)
verify-macos: build-ts
	node apps/monitor/macos/build.mjs --smoke
	node tools/macos-verify.mjs "$(SERIAL)" "$(SECOND)" $(if $(filter 1,$(HEVC)),--hevc) $(if $(filter 1,$(AUDIO)),--audio) $(if $(filter 1,$(INPUT)),--input) $(if $(filter 1,$(AX)),--ax) $(if $(filter 1,$(MCP)),--mcp)

fmt-android:
	$(GRADLE) ktlintFormat
lint-android:
	$(GRADLE) $(ANDROID_LINT)
test-android:
	$(GRADLE) $(ANDROID_TEST)
build-android:
	$(GRADLE) assembleDebug
	$(VERIFY_APKS) debug "$(ANDROID_TOOLS)/apksigner"
check-android:
	$(GRADLE) $(ANDROID_LINT) $(ANDROID_TEST) assembleDebug
	$(VERIFY_APKS) debug "$(ANDROID_TOOLS)/apksigner"

clean:
	npm run clean
	rm -rf apps/monitor/macos/build ios/build
	rm -f dist/reinkit-*.tgz
	$(GRADLE) clean

.PHONY: runtime-start runtime-restart runtime-status runtime-stop runtime-verify runtime-recover runtime-companion avd
.PHONY: build-android-shell build-android-companion
build-android-shell:
	$(GRADLE) :shell:assembleDebug
build-android-companion:
	$(GRADLE) :companion:assembleDebug
runtime-start runtime-restart: build-android-shell
runtime-companion: build-android-companion
runtime-start runtime-restart runtime-status runtime-stop runtime-verify runtime-recover runtime-companion: build-ts
	node tools/android-runtime.mjs $(@:runtime-%=%) "$(SERIAL)"

avd: AVD_NAME = ReinKit_$(API)_ARM64
avd:
	@name="$(AVD_NAME)"; \
	if [ ! -f ".cache/avd/$$name.ini" ] && [ -f ".cache/avd/Reach_$(API)_ARM64.ini" ]; then name="Reach_$(API)_ARM64"; fi; \
	ANDROID_AVD_HOME="$(CURDIR)/.cache/avd" "$(ANDROID_HOME)/emulator/emulator" -avd "$$name" -no-metrics -no-boot-anim

.PHONY: runtime-regression
runtime-regression: build-ts build-android
	node tools/android-regression.mjs "$(SERIAL)"


.PHONY: build-harmony test-harmony check-harmony harmony-list harmony-doctor harmony-driver-import harmony-prepare verify-harmony
build-harmony: build-ts
	node --check harmony/cli.mjs

test-harmony: build-harmony
	node --test harmony/test/*.test.mjs

check-harmony: test-harmony
	node --test tools/architecture.test.mjs

harmony-list harmony-doctor harmony-driver-import harmony-prepare: build-harmony
	node harmony/cli.mjs $(@:harmony-%=%)

verify-harmony: build-harmony
	node harmony/cli.mjs verify

.PHONY: build-ios test-ios check-ios check-ios-device ios-start verify-ios verify-ios-auto ios-doctor ios-device run-iphone
build-ios: build-ts
	node ios/src/build.mjs
	node --check ios/src/main.mjs

test-ios: build-ts
	node --test ios/test/*.test.mjs

check-ios: lint-ts build-ios check-ios-device test-ios

check-ios-device:
	node --test ios/test/usb-macos.mjs
	xcodebuild -quiet -project ios/ReinKit.xcodeproj -scheme ReinKit -destination 'generic/platform=iOS' \
		-derivedDataPath ios/build/DeviceCheck ARCHS=arm64 CODE_SIGNING_ALLOWED=NO build-for-testing

ios-doctor:
	node tools/ios-doctor.mjs "$(UDID)" "$(TEAM)"

ios-device: build-ts
	node ios/src/main.mjs --usb "$(UDID)" "$(TEAM)"

# Pin the selected phone and team before the Monitor build. Swapping the USB
# device during the build must never install a Runner on a different phone.
run-iphone:
	@target=$$(node tools/ios-doctor.mjs "$(UDID)" "$(TEAM)" --resolve) && \
		{ test -e node_modules || make init; } && \
		make build-macos && \
		open "apps/monitor/macos/build/ReinKit Monitor.app" && \
		exec node ios/src/main.mjs --usb "$${target%:*}" "$${target#*:}"

ios-start: build-ios
	node ios/src/main.mjs "$(UDID)"

verify-ios-auto: build-ts
	node apps/monitor/macos/build.mjs --smoke
	node tools/ios-auto.mjs "$(UDID)"

verify-ios: build-ts
	node apps/monitor/macos/build.mjs --smoke
	node tools/ios-verify.mjs "$(UDID)"

.PHONY: build-web test-web check-web install-web verify-web
build-web: build-ts
	node --check web/mcp.mjs
	node --check web/demo.mjs

test-web: build-web
	node --test web/test/*.test.mjs

check-web: test-web
	node --test tools/architecture.test.mjs

install-web:
	PLAYWRIGHT_SKIP_BROWSER_GC=1 node node_modules/playwright-core/cli.js install chromium --only-shell

verify-web: check-web
	node --test web/test/*.verify.mjs

.PHONY: install-web-engines verify-web-engines
install-web-engines:
	PLAYWRIGHT_BROWSERS_PATH="$(CURDIR)/.cache/web-browsers" node node_modules/playwright-core/cli.js install firefox webkit

verify-web-engines: verify-web
	PLAYWRIGHT_BROWSERS_PATH="$(CURDIR)/.cache/web-browsers" node --test web/test/engines.mjs

.PHONY: verify-web-wall
verify-web-wall: build-ts
	node apps/monitor/macos/build.mjs --smoke
	node --test web/test/wall.mjs

.PHONY: verify-web-monitor
verify-web-monitor: build-web
	node --test web/test/monitor.mjs

.PHONY: demo-web-wall
demo-web-wall: build-macos
	node web/demo.mjs $(if $(strip $(VIEWPORT)),--viewport "$$VIEWPORT")

.PHONY: release-android
release-android:
	@test -n "$(REINKIT_PACK_DIR)" && test -n "$(REINKIT_VERSION)" && test -n "$(REINKIT_ANDROID_CODE)"
	$(GRADLE) :shell:assembleRelease :companion:assembleRelease -PreinkitVersion="$(REINKIT_VERSION)" -PreinkitCode="$(REINKIT_ANDROID_CODE)"
	@set -e; tools="$(ANDROID_TOOLS)"; for module in shell companion; do \
	  file="$(REINKIT_PACK_DIR)/$$module"; \
	  "$$tools/zipalign" -f -p 4 "android/$$module/build/outputs/apk/release/$$module-release-unsigned.apk" "$$file-aligned.apk"; \
	  "$$tools/apksigner" sign --ks "$$REINKIT_KEYSTORE" --ks-key-alias "$$REINKIT_KEY_ALIAS" \
	    --ks-pass env:REINKIT_STORE_PASSWORD --key-pass env:REINKIT_KEY_PASSWORD \
	    --out "$$file.apk" "$$file-aligned.apk"; \
	done
	$(VERIFY_APKS) release "$(ANDROID_TOOLS)/apksigner"
