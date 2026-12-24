plugins {
    alias(libs.plugins.application) apply false
    alias(libs.plugins.library) apply false
    alias(libs.plugins.kotlinJvm) apply false
}

val ktlint =
    configurations.create("ktlint") {
        attributes.attribute(Bundling.BUNDLING_ATTRIBUTE, objects.named(Bundling.SHADOWED))
    }

dependencies {
    ktlint(libs.ktlint)
}

for (mode in listOf("ktlintCheck", "ktlintFormat")) {
    tasks.register<JavaExec>(mode) {
        classpath = ktlint
        mainClass.set("com.pinterest.ktlint.Main")
        if (mode == "ktlintFormat") args("--format")
        args("*.gradle.kts", "*/build.gradle.kts", "*/src/**/*.kt")
    }
}

val allowedProjects =
    mapOf(
        ":core" to emptySet(),
        ":ipc" to emptySet(),
        ":platform" to emptySet(),
        ":shell" to setOf(":core", ":ipc", ":platform"),
        ":companion" to setOf(":ipc", ":platform"),
    )

tasks.register("checkArchitecture") {
    doLast {
        check(subprojects.map { it.path }.toSet() == allowedProjects.keys) {
            "Declare dependency boundaries for every Android module"
        }
        subprojects.forEach { module ->
            val allowed = allowedProjects.getValue(module.path)
            module.configurations.forEach { config ->
                config.dependencies.withType<ProjectDependency>().forEach { dependency ->
                    val target = dependency.path
                    check(target == module.path || target in allowed) {
                        "Forbidden project dependency: ${module.path} -> $target (${config.name})"
                    }
                }
            }
        }
    }
}
