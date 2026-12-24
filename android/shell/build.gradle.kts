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

    // A public test fixture shared by both debug APKs. Release signing stays external.
    signingConfigs.getByName("debug") {
        storeFile = rootProject.file("signing/reinkit-debug.keystore")
        storeType = "PKCS12"
        storePassword = "android"
        keyAlias = "androiddebugkey"
        keyPassword = "android"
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
        versionCode = providers.gradleProperty("reinkitCode").orNull?.toInt() ?: 2
        versionName = providers.gradleProperty("reinkitVersion").getOrElse("0.1.0-dev")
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
