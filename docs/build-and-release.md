# Build and release

## Source layout

- `apps/android/`: Android Studio/Gradle project.
- `services/tracker/`: Python tracker and local on-demand map renderer.
- `services/point-api/`: Node point API, SQLite schema, and manual import tools.
- `plugins/userscript/`: modular userscript source; build output goes to `dist/`.

## Planned release assets

1. `genshin-realtime-location-tracker-<version>-android.apk`: signed APK for
   direct installation.
2. `genshin-realtime-location-tracker-<version>.user.js`: the built single-file
   userscript.
3. `SHA256SUMS.txt` and release notes.

GitHub's source archive provides the source code. A separate server installer
will be added only after its setup is reproducible on supported operating
systems. It must contain code and setup instructions only, never local data or
third-party map resources.

## Signing

Never commit a signing key or password. Release signing must use a private
keystore kept outside the repository or GitHub Actions secrets. The project
currently has no release key configured; until one is configured, a generated
release APK must not be published as an installable release.

## Excluded from releases

Do not attach APK debug builds, SQLite files, user marks, screenshots, map
tiles, icons, GIFs, FAISS/NumPy indexes, Python virtual environments, Node
dependencies, or downloaded game resources.
