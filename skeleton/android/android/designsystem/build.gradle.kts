import javax.inject.Inject

plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

/** Copies shared/assets into a generated res dir (drawable-nodpi, font, raw): `rn2native gen assets android`. */
abstract class SyncSharedAssets : DefaultTask() {
    @get:InputFile abstract val manifest: RegularFileProperty

    @get:Input abstract val rn2native: Property<String>

    @get:OutputDirectory abstract val outputDir: DirectoryProperty

    @get:Inject abstract val exec: ExecOperations

    @TaskAction fun sync() {
        exec.exec { commandLine(rn2native.get(), "gen", "assets", "android", outputDir.get().asFile.path) }
    }
}

val syncSharedAssets =
    tasks.register<SyncSharedAssets>("syncSharedAssets") {
        manifest = rootProject.layout.projectDirectory.file("../shared/assets/manifest.json")
        // rn2native sets RN2NATIVE to itself for the builds it runs; else it must be on PATH.
        rn2native = providers.environmentVariable("RN2NATIVE").orElse("rn2native")
    }

android {
    namespace = "__namespace__.designsystem"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }
    defaultConfig { minSdk = 26 }
    buildFeatures { compose = true }
}

androidComponents {
    onVariants { variant ->
        variant.sources.res?.addGeneratedSourceDirectory(syncSharedAssets, SyncSharedAssets::outputDir)
    }
}

dependencies {
    api(project(":core"))
    api(platform(libs.compose.bom))
    api(libs.compose.ui)
    implementation(libs.compose.foundation)
}
