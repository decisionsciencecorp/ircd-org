import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Standard notification delivery (Google push) bundles the embedded FCM
// distributor; on by default. -Ptoight.fcm=false builds without it: only
// Private (UnifiedPush) delivery then (see README.md).
val withFcm = providers.gradleProperty("toight.fcm").map { it != "false" }.getOrElse(true)
val appId = providers.gradleProperty("toight.applicationId").getOrElse("com.decisionsciencecorp.toight")

android {
    namespace = "com.decisionsciencecorp.toight"
    compileSdk = 36

    defaultConfig {
        applicationId = appId
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        // No origin, account, or key is compiled in: the operator writes the
        // runtime config on the device (README.md).
        buildConfigField("boolean", "FCM", withFcm.toString())
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            // Release signing is the operator's; no keystore lives in this repo.
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = false
    }

    // Reproducible output: no build timestamps or VCS info in the APK.
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
    packaging {
        resources.excludes += setOf("META-INF/*.version", "META-INF/LICENSE*", "META-INF/NOTICE*")
    }
}

// Any JDK 17 or later runs the build; the bytecode targets 17.
kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("org.unifiedpush.android:connector:3.3.6")
    if (withFcm) {
        implementation("org.unifiedpush.android:embedded-fcm-distributor:3.1.0")
    }

    testImplementation("junit:junit:4.13.2")
    // The real org.json for JVM tests (android.jar only has stubs).
    testImplementation("org.json:json:20251224")
}
