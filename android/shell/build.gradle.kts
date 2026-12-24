plugins {
    alias(libs.plugins.application)
}

android {
    namespace = "dev.reinkit.shell"
    compileSdk =
        libs.versions.compileSdk
            .get()
            .toInt()
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        minSdk =
            libs.versions.minSdk
                .get()
                .toInt()
        targetSdk =
            libs.versions.targetSdk
                .get()
                .toInt()
        versionCode = 2
        versionName = "0.1.0-dev"
    }

    sourceSets["main"].res.directories.add("../app-res")

    lint {
        warningsAsErrors = true
    }
}

dependencies {
    testImplementation("org.jetbrains.kotlin:kotlin-test-junit:${libs.versions.kotlin.get()}")
    implementation(libs.websocket)
    implementation(libs.jcodec)
    runtimeOnly(libs.slf4jNop)
    implementation(project(":ipc"))
    implementation(project(":platform"))
    implementation(project(":core"))
}
