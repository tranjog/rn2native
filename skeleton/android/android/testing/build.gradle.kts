plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

// Test helpers for feature modules (testImplementation only): coroutines, a fixed clock, and
// host-side rendering and driving for `rn2native feature render` and `rn2native feature drive`.
android {
    namespace = "__namespace__.testing"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }
    defaultConfig { minSdk = 26 }
    buildFeatures { compose = true }
}

dependencies {
    api(project(":core"))
    api(libs.junit)
    api(libs.kotlinx.coroutines.test)
    api(libs.kotlinx.serialization.json)
    api(libs.robolectric)
    api(libs.roborazzi)
    api(libs.roborazzi.compose)
    api(platform(libs.compose.bom))
    api(libs.compose.ui.test.junit4)
}
