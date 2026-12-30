plugins {
    id("com.android.application")
    kotlin("android")
    kotlin("plugin.compose")
}

android {
    namespace = "co.getaftermath.app"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = "co.getaftermath.android"
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    // The release is signed with the owner's key, given by the environment; without one it stays unsigned.
    val keyFile = providers.environmentVariable("AFTERMATH_ANDROID_KEYSTORE").orNull
    if (keyFile != null) signingConfigs.create("release") {
        storeFile = file(keyFile)
        storePassword = providers.environmentVariable("AFTERMATH_ANDROID_KEYSTORE_PASSWORD").get()
        keyAlias = providers.environmentVariable("AFTERMATH_ANDROID_KEY_ALIAS").get()
        keyPassword = providers.environmentVariable("AFTERMATH_ANDROID_KEY_PASSWORD").get()
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    packaging { resources.excludes += listOf("META-INF/versions/**", "META-INF/*.kotlin_module", "org/bouncycastle/**/*.properties", "org/bouncycastle/pqc/**") }
    testOptions {
        unitTests.isIncludeAndroidResources = true
        // The end-to-end test's computer, and where its pictures go (e2e/android-app.spec.ts).
        unitTests.all { test ->
            for (name in listOf("AFTERMATH_TEST_LINK", "AFTERMATH_TEST_SHOTS")) providers.environmentVariable(name).orNull?.let { test.environment(name, it) }
            test.maxHeapSize = "2g"
            test.testLogging { exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
        }
    }
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

dependencies {
    implementation(project(":core"))
    implementation(platform("androidx.compose:compose-bom:2025.10.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.browser:browser:1.9.0")
    // Reading the QR: the camera's frames, and a reader that needs no Google services.
    implementation("androidx.camera:camera-camera2:1.5.1")
    implementation("androidx.camera:camera-lifecycle:1.5.1")
    implementation("androidx.camera:camera-view:1.5.1")
    implementation("com.google.zxing:core:3.5.3")
    // Screens drawn on the build machine, without a device.
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.16")
    testImplementation("androidx.compose.ui:ui-test-junit4")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
