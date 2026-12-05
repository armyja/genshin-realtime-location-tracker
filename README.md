# Genshin Real-time Location Tracker

An unofficial local assistant that estimates the player's in-game location
from screen images and shows nearby points and direction in an Android overlay.
The project includes the Android app, a local tracker and point API, and a
browser userscript for map pages.

The tracker uses image features and coordinate transforms. It does not modify
the game client, inject into the game process, read game memory, or intercept
or alter game network traffic.

## Components

| Component | Location | Purpose |
|---|---|---|
| Android overlay | `apps/android/` | Screen capture, location requests, nearby point and target display |
| Screenshot tracker | `services/tracker/` | Image matching, coordinate conversion, on-demand terrain preview |
| Point API | `services/point-api/` | Local SQLite data, nearby search, mark sync, manually started imports |
| Map userscript | `plugins/userscript/` | Browser-side map controls and synchronization; built as one `.user.js` file |

See [architecture](docs/architecture.md), [data and use policy](docs/PROJECT-AND-DATA-POLICY.md),
and [build and release notes](docs/build-and-release.md).

The [Chinese project documentation site](https://armyja.github.io/genshin-realtime-location-tracker/)
is the default. [English documentation](https://armyja.github.io/genshin-realtime-location-tracker/en/)
is published separately. Both versions are built from source Markdown with
Hugo and deployed through GitHub Pages.

## Local setup

The point API listens on `127.0.0.1:8787`. The tracker listens on port `8789`
and proxies its `/api/` requests to that local API. Configure the Android app
with the computer's LAN address, for example `http://<computer-lan-ip>:8789`.

The tracker requires Python 3, OpenCV contrib, NumPy, and FAISS. Its matching
index and map cache are local prerequisites; they are not included here. The
point API uses Node's built-in SQLite module and needs Node.js 22.5 or newer.
No database is included. The API creates its local database on first start.

Run the services from the repository root:

```sh
cd services/point-api && node server.mjs
```

In a second terminal:

```sh
cd services/tracker && python3 tracker_server.py 8789 0.0.0.0
```

Android build instructions are in [`apps/android/README.md`](apps/android/README.md).
Build the userscript with `cd plugins/userscript && npm ci && npm run build`;
the generated file is written to the ignored root `dist/` directory.

Data imports run only when the user explicitly starts the corresponding command
or API action. Missing tiles are fetched on demand and kept in a local cache.
See the policy document before enabling any import feature.

## Releases

Releases are intended to contain a signed Android APK, the single-file userscript,
and `SHA256SUMS.txt`. Server source is available in the repository and GitHub's
source archive. Release packages do not contain maps, databases, matching caches,
screenshots, or other third-party game resources.

## License and third-party material

Project-owned code is licensed under MIT. Game assets, map data, names, and marks
remain the property of their respective rights holders; the MIT license does not
cover them. See [NOTICE.md](NOTICE.md).
