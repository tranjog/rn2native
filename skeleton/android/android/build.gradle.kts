plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.kotlin.serialization) apply false
}

// Warnings fail the build, in every module, features included.
subprojects {
    tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompilationTask<*>>().configureEach {
        compilerOptions.allWarningsAsErrors.set(true)
    }
}

// Android Lint fails on any warning, with Slack's Compose rules. It's slow, so only
// `rn2native lint --slow` runs it, from each module's lintDebug.
subprojects {
    val strict: com.android.build.api.dsl.Lint.() -> Unit = {
        warningsAsErrors = true
        abortOnError = true
        xmlReport = true
        lintConfig = rootProject.file("lint.xml")
    }
    plugins.withId("com.android.application") {
        extensions.configure<com.android.build.api.dsl.ApplicationExtension> { lint(strict) }
        dependencies.add("lintChecks", rootProject.libs.compose.lint.checks)
    }
    plugins.withId("com.android.library") {
        extensions.configure<com.android.build.api.dsl.LibraryExtension> { lint(strict) }
        dependencies.add("lintChecks", rootProject.libs.compose.lint.checks)
    }
}

// `rn2native feature render` and `rn2native feature drive` pass their input and output in the
// environment; a change must rerun the tests.
subprojects {
    tasks.withType<Test>().configureEach {
        for (name in listOf("RN2NATIVE_RENDER_STATES", "RN2NATIVE_RENDER_DIR", "RN2NATIVE_DRIVE_ACTIONS", "RN2NATIVE_DRIVE_OUT")) {
            inputs.property(name, providers.environmentVariable(name).orElse(""))
        }
    }
}
