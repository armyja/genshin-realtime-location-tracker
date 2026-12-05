# Local point API

This service stores point metadata and user marks in a local SQLite database. It
provides nearby-point queries to the Android overlay, tracker, and map userscript.
It does not ship a populated database.

## Requirements and start

Use Node.js 22.5 or newer for the built-in `node:sqlite` module. From this
directory:

```sh
node server.mjs
```

By default the API binds to `127.0.0.1:8787` and creates `data/ysmap.db` when it
starts. Override these defaults with `YSMAP_PORT` and `YSMAP_DB`. The database
directory is ignored by Git.

The tracker proxies `/api/` requests to this loopback service. A phone normally
connects to the tracker on port `8789`; it does not connect to this API directly.

## Data acquisition

Point imports are user initiated. The command line supports explicit imports
and maintenance operations:

```sh
node crawl.mjs stats
node crawl.mjs mhy
node crawl.mjs v3
node crawl.mjs all
```

Requests are serialized and use a minimum 500 ms interval. A source denial or
rate-limit response (HTTP 401, 403, 429, or the recognized source-level denial)
stops the current acquisition instead of retrying through another route. The
interval can be increased with `YSWB_REQUEST_INTERVAL_MS`; it cannot be reduced
below the minimum. No proxy rotation or background schedule is provided.

The nearby lookup does not automatically fetch point descriptions. The optional
description queue is off by default. To enable it for the running local service,
send an explicit request:

```sh
curl -X POST http://127.0.0.1:8787/api/desc/auto \
  -H 'content-type: application/json' \
  -d '{"on":true}'
```

When enabled, it only queues missing descriptions returned by subsequent nearby
lookups. Turn it off with `{"on":false}`. It also stops and clears its queue when
the source denies or rate-limits a request.

Some optional official-map imports may use a cookie supplied through the
`MHY_COOKIE` environment variable. Keep it out of command arguments, shell
history, logs, screenshots, and Git. Never commit credentials.

## Useful endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | Service and database status |
| `GET /api/stats` | Local database row counts |
| `GET /api/nearby` | Nearby points and mark state |
| `GET /api/points/mhy` | Search locally stored official-map point records |
| `GET /api/points/v3` | Search locally stored V3 point records |
| `GET /api/marks` | Read local user marks |
| `GET /api/desc/auto` | Description queue status |
| `POST /api/desc/auto` | Explicitly enable, disable, or reset the queue |

The service only binds to loopback. Do not expose this API directly to an
untrusted network. For route details, see `server.mjs`.

## Local data and license

The SQLite database, imported point data, user marks, and backups are local user
data and are excluded from this repository and its release packages. The
project license applies to project-owned source code, not third-party datasets,
game assets, or map services. See the root [data policy](../../docs/PROJECT-AND-DATA-POLICY.md).
