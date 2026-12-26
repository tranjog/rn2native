pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "__Scheme__"
include(":app", ":core", ":designsystem", "__data_module__", ":testing")

// One module per feature: every feature/<name> with a build script is :feature:<name>.
file("feature")
    .listFiles { dir -> dir.resolve("build.gradle.kts").isFile }
    .orEmpty()
    .sortedBy { it.name }
    .forEach { include(":feature:${it.name}") }
