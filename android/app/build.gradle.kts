plugins {
    id("com.android.application")
}

android {
    namespace = "app.agentrun"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.agentrun.beta"
        minSdk = 29
        targetSdk = 36
        versionCode = 3
        versionName = "0.3.0-beta"
        // Live view ships native video code per chip type; beta targets modern 64-bit ARM phones only.
        ndk { abiFilters += "arm64-v8a" }
        manifestPlaceholders["cleartext"] = "false"
    }

    buildTypes {
        debug {
            // Lets debug builds reach a Dot backend on the local network over plain http.
            manifestPlaceholders["cleartext"] = "true"
        }
        release {
            isMinifyEnabled = false
            // Beta: signed with the debug key so testers can sideload it.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("ai.mobilerun:mobilerun-stream-android:0.1.0")
}
