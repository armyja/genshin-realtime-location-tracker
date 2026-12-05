# Documentation site

The documentation site follows the Hugo + OINK setup used by the local
LocalDictation project. Chinese is the default language at the site root;
English is available under `/en/`, with the theme's language selector linking
matching pages.

The original English Markdown in the repository root and module directories is
the source for English pages. Chinese translations are maintained under
`site/translations/zh/`; the Chinese point-filter design note remains canonical
under `apps/android/docs/`. The English translation of that Chinese-only note
is under `site/translations/en/`. `scripts/build_docs_site.py` generates the
language-specific Hugo pages and rewrites links for each version.

## Build locally

Requirements: Hugo Extended 0.169 or newer and Go 1.27.4 (see `go.mod`). From
the repository root:

```sh
go -C site mod download
python3 scripts/build_docs_site.py
cd site
hugo server
```

Edit English source documents under `docs/`, `apps/`, `services/`, or
`plugins/`, and Chinese translations under `site/translations/zh/`. Generated
pages under `site/content/docs/` and rendered files under `site/public/` are
ignored by Git.

GitHub Actions builds and deploys the site to GitHub Pages when documentation
sources change. The expected project site URL is
`https://armyja.github.io/genshin-realtime-location-tracker/`.
