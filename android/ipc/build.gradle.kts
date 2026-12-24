plugins {
    alias(libs.plugins.library)
}

android {
    namespace = "dev.reinkit.ipc"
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
    buildFeatures { aidl = true }
    lint {
        warningsAsErrors = true
    }
}
