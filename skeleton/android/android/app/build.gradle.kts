plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "__app_package__"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        // The RN app's application id, so the native app ships as its update.
        applicationId = "__application_id__"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0"
    }
    buildFeatures { compose = true }
    testOptions { unitTests.isIncludeAndroidResources = true }
}

dependencies {
    implementation(project(":core"))
    implementation(project(":designsystem"))
    implementation(project("__data_module__"))
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    // The shell shows every feature (shell/FeatureRegistry.kt), so a new feature needs no change here.
    rootDir
        .resolve("feature")
        .listFiles { dir -> dir.resolve("build.gradle.kts").isFile }
        .orEmpty()
        .sortedBy { it.name }
        .forEach { implementation(project(":feature:${it.name}")) }
    testImplementation(libs.junit)
    // Architecture rules for every feature module (ArchitectureTest).
    testImplementation(libs.konsist)
}

// ArchitectureTest reads every feature's sources from disk, so they're inputs of the unit tests.
tasks.withType<Test>().configureEach {
    inputs
        .files(fileTree(rootDir.resolve("feature")) { include("*/src/**/*.kt", "*/build.gradle.kts") })
        .withPathSensitivity(PathSensitivity.RELATIVE)
        .withPropertyName("featureSources")
}
