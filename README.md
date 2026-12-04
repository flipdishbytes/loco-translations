# Purpose

This custom GitHub Action integrates Loco Translations (`https://localise.biz`) into your CI/CD pipeline. It supports two modes:

- **Export mode**: Download translations from Loco and create/update a Pull Request with the changed files.
- **Import mode**: Upload a local JSON translation file (e.g. `en.json`) to Loco so that all keys from the file exist in your Loco project. Use this on push/merge to main to keep Loco in sync with your source of truth.

# Github Action: Loco Translations `flipdishbytes/loco-translations@v1.10`

## Modes

The action chooses the mode automatically:

- **Import mode** when `locoWriteKey` is set **and** `format` is `json`: check out the repo and import `translationsFolder/<lang>.json` into Loco (use a single language in `langs`; no GitHub App or PR involved). If `format` is not `json`, import is skipped and the action runs as export.
- **Export mode** otherwise: use `locoExportKey` and the GitHub App to download from Loco, apply files, push to a branch, and create/update a PR.

---

## Export mode (download from Loco, create PR)

### How it works

1. Checks if there is a Pull Request open with the title starting with `[LANG] Loco updates`.
   - If yes, reuses its base and head branches.
   - If no, creates a branch `loco_updates_{YYYY_MM_DD}` and will create a PR at the end.
2. Downloads translations from Loco using `langs` and `format`. Set the `LOCOEXPORTKEY` secret.
3. Applies the downloaded files into `translationsFolder`.
4. If there are changes, commits and pushes to the translations branch.
5. Creates a PR if there is none yet.

### Example (export, RESX)

❗ Enable **Automatically delete head branches** in the repo so the Loco branch is deleted after the PR is merged.

```yaml
name: flipdishbytes.serverless-app-template.translations-export

on:
  workflow_dispatch:
  schedule:
    - cron: "0 */8 * * *"

permissions:
  id-token: write
  contents: write
  pull-requests: write

jobs:
  loco-export:
    runs-on: ubuntu-latest
    steps:
      - name: Translations Loco
        uses: flipdishbytes/loco-translations@v1.10
        with:
          app-id: ${{ vars.LOCO_APP_ID }}
          private-key: ${{ secrets.LOCO_PRIVATE_KEY }}
          locoExportKey: ${{ secrets.LOCOEXPORTKEY }}
          # mainBranch: main
          langs: 'en,bg,de,es,fr,it,nl,pl,pt,fi'
          format: 'resx'
          # format: resx | json | lproj | xml
          translationsFolder: 'src/DotNET.Translations'
          # reviewer: 'flipdishbytes/delivery-enablement-team'
          # automerge: false
          # draft: false
```

### Example (export, JSON)

Use `format: json` and set **`convert: 'true'`** if you also run the **import** workflow: export will write the value format `{"key":{"value":"..."}}`, which matches what import expects. `convert` is supported only for JSON.

```yaml
name: flipdishbytes.serverless-app-template.translations-export

on:
  workflow_dispatch:
  schedule:
    - cron: "0 */8 * * *"

permissions:
  id-token: write
  contents: write
  pull-requests: write

jobs:
  loco-export:
    runs-on: ubuntu-latest
    steps:
      - name: Translations Loco
        uses: flipdishbytes/loco-translations@v1.10
        with:
          app-id: ${{ vars.LOCO_APP_ID }} # No need to change/set this in your repository. LOCO_APP_ID variable is set globally.
          private-key: ${{ secrets.LOCO_PRIVATE_KEY }} # No need to change/set this in your repository. LOCO_PRIVATE_KEY secret is set globally.
          locoExportKey: ${{ secrets.LOCOEXPORTKEY }} # https://localise.biz → Project → Developer Tools → Export the read-only key from your Loco project. Set LOCOEXPORTKEY in your GitHub repository secrets (/settings/secrets/actions).
          langs: 'en,en-US,de,es-MX,es,fr,it,nl,pt' # language tags should match Loco languages from the project
          format: json
          convert: 'true' # JSON only. Required for import workflow compatibility: exports as {"key":{"value":"..."}} so import can read the same files. Use 'false' to export flat JSON (not compatible with import).
          translationsFolder: localization
          mainBranch: main
          automerge: true
```

---

## Import mode (upload JSON to Loco)

**Only JSON format is supported for import.** Use the same structure in your JSON files as in the template below.

### Requirements

1. **JSON format only** — Import runs only when `format` is `json`.
2. **Use the value format in your JSON files** — Match the template format so export and import stay in sync. Example:
   ```json
   "About_Test": {
       "value": "About Test"
   },
   ```
   The JSON files in your repo **must** use this value format. The action can read both flat and value-wrapped when importing to Loco, but the canonical format in the repo must be `{"key": {"value": "..."}}` for compatibility with import-from-Loco when using `convert: 'true'`.
3. **Do not use `.value` in Loco strings** — In Loco, store the plain translation (e.g. `About Test`), not IDs or text that include `.value`. If you already have `.value` in Loco, you can run the **export** pipeline manually: it will add all strings from `en.json` and generate translations, which also helps repopulate or fix the Loco project.
4. **Filling a Loco project from JSON** — You can use the import workflow (or a one-off import) to seed a new or empty Loco project from your `en.json` file.

### How it works

1. Checks out the repository.
2. Reads the JSON file at `translationsFolder/<lang>.json` (e.g. `localization/en.json` when `translationsFolder` is `localization` and `langs` is `en`). **Import requires `format: 'json'** and **exactly one language in `langs`.**
3. Sends it to Loco’s import API with `ignore-existing=true`, so only **new** keys are added; existing assets are not updated.

Use this on push to `main` when your source translation file changes, so Loco gets new keys from your codebase. You can restrict the workflow to run only when that file changes using `paths`. If you also use **export** with JSON, set **`convert: 'true'`** in the export workflow so exported files use the same value format (`{"key":{"value":"..."}}`) that import supports.

Import uses the original case-insensitive JSON conversion by default. Set `caseSensetive: 'true'` only for catalogs that contain distinct keys differing only by casing, such as `Bank_Account` and `Bank_account`.

### Example (import when translation file changes)

Set `LOCOWRITEKEY` in your repository secrets (Loco → Project → Developer tools → full-access/write key).

```yaml
name: flipdishbytes.serverless-app-template.translations-import

on:
  workflow_dispatch:
  push:
    branches:
      - main
    # Run only when the translation file changes; update path(s) to match your repo
    paths:
      - 'localization/en.json'

permissions:
  id-token: write
  contents: write

concurrency:
  group: main_translations

jobs:
  loco-import:
    runs-on: ubuntu-latest
    steps:
      - name: Add tags to pipeline traces
        uses: flipdishbytes/datadog-ci@v1.2
        with:
          COMMAND: 'tag --level pipeline --tags service:serverless-app-template --tags team:platform-enablement-team --tags env:production'
      - name: Translations Loco
        uses: flipdishbytes/loco-translations@v1.10
        with:
          locoWriteKey: ${{ secrets.LOCOWRITEKEY }}
          format: 'json'
          langs: 'en'
          # Folder containing <lang>.json; update if your file is elsewhere (e.g. packages/frontend/src/localization)
          translationsFolder: 'localization'
          # Preserve distinct keys that differ only by casing; default is false
          # caseSensetive: 'true'
```

The JSON format in your repo must be the value format `{"key": {"value": "..."}}` (see **Requirements** above). The action supports reading both flat and value-wrapped when exporting to Loco, but the repo files must use the value format.

### Optional deletion synchronization

Set `deleteRemovedKeys: 'true'` to make the repository source catalog authoritative for asset removal:

```yaml
          deleteRemovedKeys: 'true'
```

On a push, the action compares the source JSON at the previous revision with the current file. Keys missing from the current catalog are permanently deleted from Loco, including all translations across every locale. Keys are compared case-sensitively, so changing only a key's casing adds the new key and removes the old one.

Deletion is skipped for manual runs because they do not contain a previous push revision. A run deletes at most 20 assets by default; `deleteMaxCount` can set a different limit. After deletion, run the normal Loco export/download workflow so the removed assets are also removed from translated repository files through its PR.

Loco deletes assets one at a time, so a failed run can be partially applied. Rerunning the push safely treats already-absent assets as deleted and retries transient API failures.

### Optional translation context (notes for translators)

Translators and translation bots only see the key and the source text, so short or ambiguous strings get the wrong meaning (for example "Sale" translated as a discount, not a transaction). Add a sidecar file next to the source file to give them context. The action writes each note to the `notes` field of the Loco asset.

`<translationsFolder>/<lang>.context.json` (for example `localization/en.context.json`) uses the same keys as the source file. Only keys that need context have an entry:

```json
{
  "Sale": { "note": "A completed customer transaction, not a discount" },
  "Order_status": { "note": "Order state, e.g. Accepted or Rejected", "retranslate": 2 }
}
```

There is nothing to enable. Import mode runs the context sync when the sidecar exists, **before** it imports the source file:

| Key state | What the action does |
|-----------|----------------------|
| New key (not in Loco yet) | Creates the asset with the source text and the note, so it is translated with context from the start. The import then finds the asset in place. |
| Existing key, same note | Nothing. |
| Existing key, note added or changed | Updates the note and sends the existing translations back for retranslation, once. |
| `retranslate` number is higher than the last applied one | Sends the existing translations back once, even if the note did not change. Use it to redo a bad translation. |

Loco holds the state, so there is no state file: the note is compared with the note on the asset, and the last applied `retranslate` number is stored on the asset as the tag `retranslate-<n>`. A second run with no change writes nothing. Removing an entry from the sidecar leaves the note in Loco as it is.

`contextRetranslate` sets how translations are sent back:

- `untranslate` (default): marks each existing translation as untranslated (history is kept). The bot task that translates new strings then translates it again, with the note. New strings and strings with a changed note go through the same single task.
- `flag`: sets the `contextFlag` flag (default `fuzzy`) on each existing translation. The text stays in Loco. Nothing translates it again unless a translator, or a second bot task set to that flag, processes it.
- `none`: only updates notes and tags.

In both `untranslate` and `flag` mode the translation is no longer in the `translated` state, so the export leaves the key out of the locale files until it is translated again.

Things to know:

- Add the sidecar path to the import workflow `paths`, so a change to the sidecar alone starts the workflow.
- Run with `contextDryRun: 'true'` first. The run summary lists what would change and nothing is written to Loco: the source file import and the removed-key deletion are skipped too.
- A note only helps when the translator can read it. See **How the notes reach the translation** below.
- A new key gets its text in the `langs` locale. When that is the source locale of the Loco project, the asset and its note are created in one request. When it is another locale, the key is added the way the import adds it and the note is set straight after. A translation that a bot or a translator made in between is sent back the same way as for a changed note.
- The text in the `langs` locale comes from your source file, so the sync never flags or clears it.
- Known limit: a bot run that already read a key before its note was saved can still write a translation made without the note, after the sync has finished with that key. The sync cannot see that. If you find such a translation, raise `retranslate` for the key to send it back once more.
- The sidecar ends in `.json`. If your code or scripts read every `*.json` file in the folder as a locale, exclude `*.context.json` or set `contextFile` to a path outside the folder.

```yaml
on:
  push:
    branches:
      - main
    paths:
      - 'localization/en.json'
      - 'localization/en.context.json'
```

#### How the notes reach the translation

Notes are shown to human translators in the Loco editor. For automatic translation it depends on who translates:

| Translator | Receives the note of each asset |
|------------|---------------------------------|
| DeepL bot in Loco | Only for single translations (the suggest button in the editor). Not in scheduled or bulk runs: Loco sends strings in batches and DeepL takes one context for a whole request. |
| AI model bots in Loco: Claude, Gemini, OpenAI / ChatGPT | Yes, also in scheduled runs. Loco sends the `context` and `notes` of each asset with its text. |
| Google Translate, Microsoft Translator bots in Loco | Not documented by Loco. Assume no. |
| DeepL, called by this action (`deeplApiKey`) | Yes. One key per request, with the note as the DeepL `context`. |

The action cannot start a bot or ask one for a single string: the Loco API has no endpoint for it, and Loco does not expose the bots of a project or the keys stored in them. There are two ways to get the notes used.

##### DeepL with context, from this action

Set `deeplApiKey`. It can be the same DeepL key the DeepL bot in Loco uses, saved as a secret in GitHub:

```yaml
- uses: flipdishbytes/loco-translations@v1.11
  with:
    locoWriteKey: ${{ secrets.LOCO_WRITE_KEY }}
    deeplApiKey: ${{ secrets.DEEPL_API_KEY }}
    # ... the import inputs as before
```

The context sync then also translates. For each key that has a note, and each locale where that key has no translation, it sends the source text to DeepL with the note as context and saves the result in Loco as the translation. That covers a new key, a key whose note changed (the default `contextRetranslate: 'untranslate'` clears its translations first) and a raised `retranslate` number. It happens in the same run, before the source file import, so the bots of the Loco project never see these keys as untranslated. Keys without a note are not touched and are translated by the Loco bots as before.

- A key that is fully translated costs no DeepL request. Characters in the context are not billed by DeepL.
- Placeholders such as `{name}`, `{{name}}` and `%s` are kept out of the translation and put back. A translation that comes back with different placeholders is not saved.
- A locale in the language of the source file (for example `en-US` for `en`) is skipped. A regional variant DeepL does not have is sent as the base language, as the Loco bot does.
- A failed DeepL request does not fail the run. It shows as a warning, the key stays untranslated in Loco, and the next run tries again. Until then a Loco bot may translate it without the note.
- A dry run (`contextDryRun: 'true'`) asks DeepL and lists the translations in the run summary, and writes nothing to Loco. Use it to check what a note does before the first real run.
- The tone and glossary settings of the Loco project are not applied to these translations.
- DeepL describes its context as surrounding text, not as an instruction. Write the note as a description of what the string means ("A completed customer transaction"), not as a rule ("Do not translate as discount").

##### An AI model bot in Loco

Without a DeepL key, translation stays with the scheduled bot task of the Loco project, so that task must belong to a bot that reads notes:

1. In Loco, give an AI model bot (Claude, Gemini or OpenAI) one scheduled task: from the source locale to all locales, status `Untranslated`.
2. Remove or pause the scheduled tasks of every other bot that takes `Untranslated` strings (DeepL for example). Two tasks on the same strings race, and the first one to run wins.
3. Keep `contextRetranslate` at its default, `untranslate`.

A new key is untranslated, and a key whose note changed is made untranslated. The one task translates both, with the note.

If the scheduled bot of a project is DeepL and `deeplApiKey` is not set, the notes are saved but do not change the translations.

#### Pull request check

`contextCheckOnly: 'true'` validates the sidecar and does nothing else. It needs no Loco key. It fails when a sidecar key is missing from the source file (a renamed or removed key) or an entry is malformed. It uses the checkout of the calling job when there is one.

```yaml
      - name: Translation context check
        uses: flipdishbytes/loco-translations@v1.11
        with:
          contextCheckOnly: 'true'
          langs: en
          translationsFolder: localization
```

The script also runs on its own: `sourceFile=localization/en.json node scripts/TranslationsContext.mjs check`.

---

## Inputs reference

| Input | Export | Import | Description |
|-------|--------|--------|-------------|
| `locoExportKey` | ✅ Required | — | Loco export key. |
| `locoWriteKey` | — | ✅ Required | Loco write key (import mode). |
| `langs` | ✅ Required | ✅ Required (exactly one) | Comma-separated for export; single language for import (e.g. `en`). |
| `format` | ✅ Required | ✅ Required (`json` only) | Export: `resx` \| `json` \| `lproj` \| `xml`. Import runs only when `json`. |
| `translationsFolder` | ✅ Required | ✅ Required | Folder for translation files (export: write here; import: read `<lang>.json` from here). |
| `app-id` | ✅ Required | — | GitHub App ID (export only). |
| `private-key` | ✅ Required | — | GitHub App private key (export only). |
| `mainBranch` | Optional | — | Default `main`. |
| `nofolding` | Optional | — | JSON only, default `false`. |
| `convert` | Optional | — | **JSON only.** Set to `true` for import workflow compatibility (exports `{"key":{"value":"..."}}`; import expects this format). Default `false`. |
| `caseSensetive` | — | Optional | Preserve distinct JSON keys that differ only by casing. Default `false` keeps the original conversion behaviour. |
| `deleteRemovedKeys` | — | Optional | Delete Loco assets removed from the source JSON by the triggering push. Default `false`. |
| `deleteMaxCount` | — | Optional | Maximum automatically removed assets processed in one run. Default `20`. |
| `contextFile` | — | Optional | Translation context sidecar, relative to the repository root. Default `<translationsFolder>/<lang>.context.json`. The context sync runs only when the file exists. |
| `contextRetranslate` | — | Optional | `untranslate` (default), `flag` or `none`. See **Optional translation context**. |
| `deeplApiKey` | — | Optional | DeepL API key. Translates keys that have a note with DeepL, with the note as context. See **How the notes reach the translation**. |
| `contextFlag` | — | Optional | Flag set on translations when `contextRetranslate` is `flag`. Default `fuzzy`. |
| `contextDryRun` | — | Optional | Report what the context sync would change and write nothing to Loco. The import and the removed-key deletion are skipped too. Default `false`. |
| `contextCheckOnly` | — | — | Only validate the context sidecar (pull request check). Needs `langs` and `translationsFolder` only. Default `false`. |
| `filesExtension` | Optional | — | JSON only. |
| `languagePostfixInNames` | Optional | — | JSON only, default `false`. |
| `reviewer` | Optional | — | PR reviewer. |
| `skip_pr_create` | Optional | — | Default `false` (monorepo). |
| `use_current_loco_branch` | Optional | — | Default `false`. |
| `draft` | Optional | — | Create PR as draft. |
| `automerge` | Optional | — | Automerge PR. |
