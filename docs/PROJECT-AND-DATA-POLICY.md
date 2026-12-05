# Project purpose and data policy

## 1. Project purpose

This project is an unofficial, independently developed local real-time location
tracking assistant for Genshin Impact. It uses computer vision, image matching,
and coordinate conversion to estimate the player's in-game location and show
nearby points and their directions.

Map data is used only as reference data for location recognition, coordinate
matching, and spatial calculations. The project is not intended to reproduce or
replace an official interactive map service or to operate a third-party map
resource platform.

## 2. Data acquisition

- Acquire only data needed for location tracking.
- Imports and bulk downloads require an explicit user action; there is no
  scheduled or default background bulk collection.
- Use a single request at a time for import jobs, persistent local caching, and
  incremental updates where available.
- Do not download data that is already cached and valid.
- Do not bypass authentication, anti-bot protections, rate limits, or other
  technical controls.
- Stop the affected acquisition task when a source returns HTTP 403 or 429.

On-demand map tiles may be fetched when the user opens a terrain preview. They
are cached locally and are not mirrored by this project.

## 3. Storage and copyright

The source repository and release packages contain project code and necessary
project-authored documentation only. They do not contain, host, or distribute
third-party official map tiles, icons, point databases, or other protected game
materials.

Map data is stored locally by each user. The project does not provide a public
data mirror, centralized resource host, or data relay service. The MIT license
applies only to project-owned code and documentation; it does not license
third-party data or material.

Genshin Impact and related maps, images, marks, and names belong to their
respective rights holders.

## 4. Non-invasive tracking

Location tracking is based on screen images and computer vision. The project
does not modify the game client, inject into the game process, read game memory,
or intercept or modify game network traffic.

## 5. Use boundaries

This project is not affiliated with, authorized by, or endorsed by miHoYo,
HoYoverse, or their affiliates. Publicly reachable endpoints are not necessarily
authorized for automated access. Users are responsible for checking applicable
service terms and permissions before acquiring or using data.

The project does not encourage high-frequency collection, unauthorized
redistribution, commercial exploitation of third-party data, or activity that
harms source services or rights holders. If an access policy changes or a rights
holder asks that an acquisition method stop, that method will be adjusted or
disabled.

## 6. Engineering controls

- Import commands are manually started; the nearby-point API does not enqueue
  missing descriptions unless the user explicitly enables that feature.
- Import workers use serial requests and local persistence.
- HTTP 403 and 429 stop the current acquisition task without retrying it.
- No proxy rotation is implemented.
- Local maps, caches, indexes, database files, screenshots, and media are ignored
  by Git and excluded from release packages.

These controls describe project behavior; they are not a statement that any
particular request rate is approved by a data source.
