plugins {
    alias(libs.plugins.library)
}

android {
    namespace = "dev.reinkit.platform"
    compileSdk =
        libs.versions.compileSdk
            .get()
            .toInt()
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        minSdk =
            libs.versions.minSdk
                .get()
                .toInt()
    }
    lint {
        warningsAsErrors = true
    }
}

dependencies {
    api(libs.gson)
    testImplementation("org.jetbrains.kotlin:kotlin-test-junit:${libs.versions.kotlin.get()}")
}
