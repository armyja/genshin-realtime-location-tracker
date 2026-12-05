# Android overlay

This module contains the Android screen-capture and floating-overlay app.
It sends cropped screen images to the local tracker and displays the returned
location, nearby points, and the selected target direction.

## Build

Requirements: JDK 17, Android SDK platform 33, Build Tools 33.0.2, and Gradle
7.5.1.

```sh
gradle --no-daemon assembleDebug
```

The debug APK is written to `app/build/outputs/apk/debug/`. For the server
address, enter the computer's LAN IP and tracker port, such as
`http://<computer-lan-ip>:8789`.

Release signing is intentionally not configured with the public debug key. See
the root [build and release notes](../../docs/build-and-release.md).

The app requests Android screen-capture and overlay permissions. It does not
read game-process memory or modify the game client.

The Android application ID remains `com.yswb.locate` so updates can retain the
existing installed app identity and local app data; the public repository and
Gradle project use the descriptive project name.
