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
        versionCode = 2
        versionName = "0.2.0-beta"
    }

    buildTypes {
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
