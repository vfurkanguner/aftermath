plugins { kotlin("jvm") }

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

dependencies {
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    // X25519, Ed25519, ChaCha20-Poly1305 and BLAKE2s, the same on every Android version.
    implementation("org.bouncycastle:bcprov-jdk18on:1.82")
    implementation("com.squareup.okhttp3:okhttp:5.2.1")
    testImplementation(kotlin("test-junit5"))
}

tasks.test {
    useJUnitPlatform()
    testLogging { showStandardStreams = true; exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}

// What `e2e/android-core.spec.ts` runs with plain `java`: the class path of the core and its test program.
tasks.register("phoneClasspath") {
    dependsOn("testClasses")
    val path = sourceSets.test.get().runtimeClasspath
    val out = layout.buildDirectory.file("phone-classpath.txt")
    inputs.files(path)
    outputs.file(out)
    doLast { out.get().asFile.writeText(path.asPath) }
}
