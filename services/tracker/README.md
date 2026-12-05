# Local screenshot tracker

The tracker matches a cropped game screenshot against a locally built image
index, converts the match to map coordinates, and serves nearby-point API calls
through the local point API.

## Requirements and local data

Use Python 3.9 or newer with OpenCV contrib, NumPy, FAISS CPU, and Pillow. FAISS
may need a platform-specific installation method. No Python environment, map
tiles, feature arrays, or FAISS index is included in this repository.

The default tracker uses the self-built cache in the ignored `_mhycache/`
directory. To fetch the map reference data and build the index, run this
explicitly from this directory:

```sh
python3 mhycache.py all
```

This performs network requests to the configured upstream map service; review
the root [data policy](../../docs/PROJECT-AND-DATA-POLICY.md) and the applicable
service rules before running it. Requests run one at a time, use a minimum
500 ms interval, and stop on HTTP 403 or 429. The cache can be rebuilt locally
with `python3 mhycache.py build` after the map tiles have been downloaded.

## Start

Start the point API first in another terminal. Then start the tracker:

```sh
python3 tracker_server.py 8789 0.0.0.0
```

The tracker listens on port `8789` for the phone and forwards `/api/` calls to
the point API at `127.0.0.1:8787`. `YSWB_TRACKER_PORT` changes the default port,
and `YSMAP_BASE` changes the API address.

The feature index and downloaded tile cache stay on the user's device. They are
ignored by Git and are not included in release assets.
