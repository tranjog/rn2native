import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.serialization)
}

// Injected config values (shared/config/production.json "injected") become BuildConfig fields. Each
// comes from the Gradle property __secrets_gradle__.<key> or the environment variable __SECRETS___<KEY>;
// never commit them.
@Suppress("UNCHECKED_CAST")
val injected =
    rootProject
        .file("../shared/config/production.json")
        .takeIf { it.isFile }
        ?.let { (JsonSlurper().parse(it) as Map<String, Any>)["injected"] as List<String>? }
        .orEmpty()

android {
    namespace = "__namespace__.core"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }
    defaultConfig {
        minSdk = 26
        for (key in injected) {
            val name = "__SECRETS___${key.uppercase()}"
            val value = providers.gradleProperty("__secrets_gradle__.$key").orElse(providers.environmentVariable(name)).getOrElse("")
            buildConfigField("String", name, "\"${value.replace("\\", "\\\\").replace("\"", "\\\"")}\"")
        }
    }
    buildFeatures { buildConfig = true }
}

dependencies {
    api(libs.kotlinx.coroutines.core)
    api(libs.kotlinx.serialization.json)
    testImplementation(libs.junit)
}
