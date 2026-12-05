# Browser userscript

This is the modular source for the map-page enhancement script. Vite and
`vite-plugin-monkey` compile the modules into one installable `.user.js` file.
The generated artifact is written to the ignored root `dist/userscript/` folder
and is published through GitHub Releases, not committed to this source tree.

## Build

Requires Node.js 20 or newer.

```sh
npm ci
npm run build
```

Install the generated `dist/userscript/yswb.user.js` with Tampermonkey. The
script talks to the local Point API on `127.0.0.1:8787` and the local tracker on
`127.0.0.1:8789`. It does not bundle map data or game assets.

The repository license applies to this source code. The script's `@license`
metadata is kept aligned with the root MIT license.
