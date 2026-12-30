pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
    // Here and not in a root build file: the core then needs nothing of Android's.
    plugins {
        kotlin("jvm") version "2.2.21"
        kotlin("android") version "2.2.21"
        kotlin("plugin.compose") version "2.2.21"
        id("com.android.application") version "8.13.0"
    }
}
dependencyResolutionManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
    }
}
rootProject.name = "aftermath-android"
include(":core")
// The app needs the Android SDK; the core and its tests do not (`-PcoreOnly`).
if (!providers.gradleProperty("coreOnly").isPresent) include(":app")
