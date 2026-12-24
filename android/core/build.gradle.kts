plugins {
    alias(libs.plugins.kotlinJvm)
}

kotlin {
    jvmToolchain(17)
}

sourceSets.test {
    resources.srcDir("../../protocol/fixtures")
}

dependencies {
    api(libs.gson)
    testImplementation(kotlin("test-junit"))
    testImplementation(libs.json)
}

// Only the cross-stack target needs Node. JVM and Android checks remain standalone.
tasks.register<Exec>("interopTest") {
    dependsOn(tasks.testClasses)
    workingDir(rootDir.parentFile)
    commandLine("node", "--test", "tools/interop.test.mjs")
    doFirst {
        environment(
            "REINKIT_TEST_CLASSPATH",
            sourceSets.test
                .get()
                .runtimeClasspath.asPath,
        )
        environment(
            "REINKIT_TEST_JAVA",
            javaToolchains
                .launcherFor {
                    languageVersion.set(JavaLanguageVersion.of(17))
                }.get()
                .executablePath.asFile,
        )
    }
}
