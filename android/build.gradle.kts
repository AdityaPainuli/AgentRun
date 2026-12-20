buildscript {
    dependencies {
        // The live-view SDK is built with Kotlin 2.4; raise the Kotlin that AGP brings in.
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
}

plugins {
    id("com.android.application") version "9.5.3" apply false
}
