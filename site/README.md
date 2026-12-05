# Documentation site

The documentation site follows the Hugo + OINK setup used by the local
LocalDictation project. The Markdown files in the repository root and module
directories remain canonical; `scripts/build_docs_site.py` mirrors them into
Hugo content and rewrites links for the site.

## Build locally

Requirements: Hugo Extended 0.169 or newer and Go 1.27.4 (see `go.mod`). From
the repository root:

```sh
go -C site mod download
python3 scripts/build_docs_site.py
cd site
hugo server
```

Edit the canonical documents under `docs/`, `apps/`, `services/`, or
`plugins/`. Generated pages under `site/content/docs/` and rendered files under
`site/public/` are ignored by Git.

GitHub Actions builds and deploys the site to GitHub Pages when documentation
sources change. The expected project site URL is
`https://armyja.github.io/genshin-realtime-location-tracker/`.
