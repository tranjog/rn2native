plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// __feature__ in docs/parity-manifest.yaml. Depends on the core modules only (AND-ARCH-001).
android {
    namespace = "__namespace__.feature.__package__"
    compileSdk = 37
    defaultConfig { minSdk = 26 }
    buildFeatures { compose = true }
    testOptions { unitTests.isIncludeAndroidResources = true }
}

dependencies {
    implementation(project(":core"))
    implementation(project(":designsystem"))
    implementation(project("__data_module__"))
    implementation(platform(libs.compose.bom))
    // BackHandler, for the hardware back a screen consumes (assess-guide, auth-register,
    // assess-grading-scale).
    implementation(libs.activity.compose)
    implementation(libs.compose.foundation)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.kotlinx.serialization.json)
    testImplementation(project(":testing"))
    debugImplementation(libs.compose.ui.test.manifest)
}
