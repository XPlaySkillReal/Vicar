import java.util.Properties

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "io.github.xplayskillreal.vicar"
    // permission_handler_android builds against API 37.
    compileSdk = 37

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = "io.github.xplayskillreal.vicar"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    // A build for some ABIs only (scripts/build-android.sh: arm64) leaves out
    // the plugins' libraries for the others. They would make the app look
    // installable on phones Flutter's engine was not built for, and crash there.
    val abiOf = mapOf("android-arm" to "armeabi-v7a", "android-arm64" to "arm64-v8a", "android-x64" to "x86_64")
    val targetAbis = (project.findProperty("target-platform") as String?)?.split(",")?.mapNotNull { abiOf[it] }.orEmpty()
    if (targetAbis.isNotEmpty()) {
        packaging { jniLibs { excludes += (abiOf.values - targetAbis.toSet()).map { "lib/$it/**" } } }
    }

    // Release builds are signed with the key named in android/key.properties
    // (kept out of git). Without it the build stops: one with the debug key
    // looks the same, but anyone could sign an update for it. To try something
    // out: VICAR_DEBUG_SIGNED=1.
    val keyProps = Properties().apply {
        val f = rootProject.file("key.properties")
        if (f.exists()) f.inputStream().use { load(it) }
    }
    signingConfigs {
        if (keyProps.containsKey("storeFile")) {
            create("release") {
                storeFile = rootProject.file(keyProps.getProperty("storeFile"))
                storePassword = keyProps.getProperty("storePassword")
                keyAlias = keyProps.getProperty("keyAlias")
                keyPassword = keyProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
            val debugSigned = System.getenv("VICAR_DEBUG_SIGNED") == "1"
            if (signingConfigs.findByName("release") == null && !debugSigned) {
                tasks.matching { it.name == "validateSigningRelease" }.configureEach {
                    doFirst { throw GradleException("No android/key.properties: this release would be signed with the debug key. Set VICAR_DEBUG_SIGNED=1 if that is what you want.") }
                }
            }
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
