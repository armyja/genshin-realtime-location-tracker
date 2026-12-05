# Architecture

```text
Android overlay ── screen image ──> Local tracker ──> location result
       │                                   │
       └──── nearby/mark API ──────────────┴──> Point API ──> local SQLite

Browser userscript ───────────────────────────> Point API (loopback)
```

The tracker accepts a cropped screen image, matches it against a locally
available feature index, and returns map coordinates. The Android app uses those
coordinates to request nearby points and display a target direction. The tracker
forwards `/api/` calls to the point API, so the phone only needs the tracker port.

The point API stores map records and user marks in a local SQLite database. It
does not ship with a populated database. Data imports are explicit user actions;
nearby lookups do not start a background import by default. The browser userscript
provides map-page controls and synchronizes through the local API.

## Local ports

- `8787`: point API, bound to `127.0.0.1`.
- `8789`: tracker, bound to `0.0.0.0` for LAN access from the phone.
- `YSMAP_PORT`, `YSMAP_DB`, and `YSWB_TRACKER_PORT` can override defaults.

## Local-only data

The SQLite database, point marks, map tiles, matching indexes, image caches,
screenshots, and screenshots used for calibration stay on the user's device.
They are excluded from Git and release archives.
