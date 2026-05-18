# QMD Search UI

Search an Obsidian vault with the local [`qmd`](https://github.com/tobi/qmd) CLI from a native modal.

QMD Search UI is a desktop-only Obsidian plugin. It builds and updates a qmd index inside the current vault's plugin data directory, then shows keyword, hybrid, and semantic search results with scores, document ids, file paths, snippets, and optional raw qmd output.

## Requirements

- Obsidian desktop
- Node.js and npm if you want to install `qmd` from the setup panel
- `qmd` installed on the computer, or an absolute `qmd` executable path configured in plugin settings

The plugin never bundles your vault content and does not require a project-specific path. Each vault gets its own qmd config and cache under:

```text
<vault>/.obsidian/plugins/qmd-search-ui/
```

## Setup

1. Enable **QMD Search UI** in Obsidian.
2. Run **QMD Search UI: Open search** from the command palette.
3. If qmd is not found, use the setup panel to check qmd, set an absolute path, open the qmd docs, or explicitly run `npm install -g @tobilu/qmd`.
4. Run a search. The plugin updates the qmd index before searching when needed.

On macOS, Obsidian may not inherit your terminal `PATH`. The plugin checks common locations such as `/opt/homebrew/bin/qmd` and `/usr/local/bin/qmd`. If needed, set **qmd path** in plugin settings to the output of:

```bash
command -v qmd
```

## Commands

- `QMD Search UI: Open search`
- `QMD Search UI: Search selected text`
- `QMD Search UI: Update qmd index`
- `QMD Search UI: Embed qmd index`

Inside the search modal, the input also accepts terminal-style prefixes:

```text
qmd search sparse retrieval
qmd query hybrid retrieval
qmd vsearch semantic retrieval
```

## Development

```bash
npm install
npm run dev
```

For a production build:

```bash
npm run build
```

For local testing in this repository's vault without touching any existing `qmd-search` plugin install:

```bash
npm run install-local
```

That installs this publishable plugin id as `qmd-search-ui`.

## Release

This repository is configured for source-only releases with GitHub Actions. To publish a release:

1. Update `manifest.json` and `versions.json` to the new version.
2. Commit the source changes.
3. Push a semver tag that exactly matches `manifest.json`, for example `0.1.0`.
4. The release workflow builds and uploads `main.js`, `manifest.json`, and `styles.css`.

Community plugin submission should use:

```json
{
  "id": "qmd-search-ui",
  "name": "QMD Search UI",
  "author": "Saksham Bhutani",
  "description": "Search your vault with the local qmd CLI from a clean native Obsidian interface.",
  "repo": "OWNER/REPO"
}
```
