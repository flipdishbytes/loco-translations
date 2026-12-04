#!/usr/bin/env node
// Syncs translator context from a sidecar file to Loco (localise.biz) asset notes.
//
// The sidecar sits next to the source translation file and uses the same keys. Only keys that need
// context have an entry:
//
//   {
//     "Sale": { "note": "A completed customer transaction, not a discount" },
//     "Order_status": { "note": "Order state, e.g. Accepted or Rejected", "retranslate": 2 }
//   }
//
// Commands:
//   check  Validates the sidecar against the source file. Needs no Loco key. Use it in pull request checks.
//   sync   Validates, then writes the notes to Loco. Run it BEFORE the source file import, so a new key is
//          created with its note already set and is translated with context from the start.
//
// Sync rules, for each sidecar key:
//   - Asset not in Loco: create it with the source text and the note.
//   - Asset in Loco, note equal: do nothing.
//   - Asset in Loco, note different: update the note and send its translations back for retranslation once.
//   - "retranslate": N forces a redo. The last applied number is stored on the asset as the tag
//     "retranslate-N", and translations are redone only when the sidecar number is higher.
// Loco holds the state (notes and tags), so there is no state file.
//
// Environment variables:
//   sourceFile          Path to the source translation JSON (e.g. localization/en.json). Required.
//   contextFile         Path to the sidecar. Default: sourceFile with ".json" replaced by ".context.json".
//   lang                Locale of the source file (e.g. en), the same value the import uses. When it is not
//                       the source locale of the Loco project, a new key gets its text in this locale.
//   locoWriteKey        Loco full-access key. Required for sync.
//   contextRetranslate  How to send translations back: "untranslate" (default), "flag" or "none".
//                         flag         Sets contextFlag on each existing translation. The text stays in Loco.
//                         untranslate  Marks each existing translation as untranslated, so a bot that
//                                      translates untranslated items picks it up. History is kept.
//                         none         Only updates notes and tags.
//   contextFlag         Flag used by "flag" mode. Default: fuzzy.
//   contextTagPrefix    Prefix of the version tag. Default: "retranslate-".
//   contextDryRun       "true" reads from Loco and reports what would change, without writing.
//   locoApiUrl          Default: https://localise.biz/api

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_API_URL = 'https://localise.biz/api';
const RETRANSLATE_MODES = ['flag', 'untranslate', 'none'];
const ENTRY_FIELDS = ['note', 'retranslate'];
const MAX_ATTEMPTS = 4;

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const normalizeNote = (note) => (note ?? '').replace(/\r\n?/g, '\n').trim();
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sameLocale = (a, b) => a.toLowerCase().replaceAll('_', '-') === b.toLowerCase().replaceAll('_', '-');

// Finds the project locale that Loco uses for a locale parameter such as the import's `locale`. Loco matches
// loosely (https://localise.biz/help/developers/locales): "fr" finds "fr-FR" when that is the only French
// locale of the project, and "en-GB" finds "en". Two equal candidates are no match.
export const resolveProjectLocale = (requested, projectLocales) => {
  const normalize = (code) => code.toLowerCase().replaceAll('_', '-');
  const wanted = normalize(requested);
  const exact = projectLocales.find(({ code }) => normalize(code) === wanted);
  if (exact) return exact;
  const narrower = projectLocales.filter(({ code }) => normalize(code).startsWith(`${wanted}-`));
  if (narrower.length) return narrower.length === 1 ? narrower[0] : undefined;
  for (let parts = wanted.split('-').slice(0, -1); parts.length; parts = parts.slice(0, -1)) {
    const broader = projectLocales.find(({ code }) => normalize(code) === parts.join('-'));
    if (broader) return broader;
  }
  return undefined;
};

// Reads the source text of a key. Supports the value format {"key": {"value": "..."}} and flat {"key": "..."}.
export const sourceText = (value) => {
  if (isPlainObject(value) && 'value' in value) return String(value.value);
  return typeof value === 'string' ? value : String(value);
};

// Returns a list of problems. An empty list means the sidecar is valid.
export const validateContext = (source, context) => {
  if (!isPlainObject(source)) return ['The source file must contain a JSON object.'];
  if (!isPlainObject(context)) return ['The context file must contain a JSON object.'];

  const errors = [];
  for (const [key, entry] of Object.entries(context)) {
    if (!Object.hasOwn(source, key)) {
      errors.push(`"${key}" is not a key in the source file. Rename or remove it.`);
    }
    if (!isPlainObject(entry)) {
      errors.push(`"${key}" must be an object like { "note": "..." }.`);
      continue;
    }
    const unknown = Object.keys(entry).filter((field) => !ENTRY_FIELDS.includes(field));
    if (unknown.length) {
      errors.push(`"${key}" has unknown field(s): ${unknown.join(', ')}. Allowed: ${ENTRY_FIELDS.join(', ')}.`);
    }
    if (entry.note === undefined && entry.retranslate === undefined) {
      errors.push(`"${key}" needs a "note", a "retranslate" number, or both.`);
    }
    if (entry.note !== undefined && (typeof entry.note !== 'string' || !normalizeNote(entry.note))) {
      errors.push(`"${key}": "note" must be a non-empty string.`);
    }
    if (entry.retranslate !== undefined && !(Number.isInteger(entry.retranslate) && entry.retranslate > 0)) {
      errors.push(`"${key}": "retranslate" must be a whole number above 0.`);
    }
  }
  return errors;
};

export class LocoError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'LocoError';
    this.status = status;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Minimal Loco REST client. Endpoints and parameters follow https://localise.biz/api/docs (API v1.0.29).
export const createLocoClient = ({ apiUrl = DEFAULT_API_URL, key, fetchImpl = fetch, sleep = defaultSleep }) => {
  const request = async (method, path, { form, json, text, retryServerErrors = true } = {}) => {
    const headers = { Authorization: `Loco ${key}`, Accept: 'application/json' };
    let body;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    } else if (json) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (text !== undefined) {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      body = text;
    }

    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(`${apiUrl}${path}`, { method, headers, body });
      } catch (error) {
        if (!retryServerErrors || attempt >= MAX_ATTEMPTS) {
          throw new LocoError(`${method} ${path} failed: ${error.message}`);
        }
        await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }

      if (response.ok) {
        const raw = await response.text();
        return raw ? JSON.parse(raw) : null;
      }

      // 429 means the request was not processed, so it is always safe to send again.
      const retryable = response.status === 429 || (retryServerErrors && response.status >= 500);
      if (retryable && attempt < MAX_ATTEMPTS) {
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** (attempt - 1));
        continue;
      }

      let detail = '';
      try {
        const parsed = JSON.parse(await response.text());
        detail = parsed.error ?? parsed.message ?? '';
      } catch {
        // The body is not JSON. The status code alone is reported.
      }
      throw new LocoError(`${method} ${path} returned ${response.status}${detail ? `: ${detail}` : ''}`, response.status);
    }
  };

  const assetPath = (id) => `/assets/${encodeURIComponent(id)}`;
  const translationPath = (id, locale) => `/translations/${encodeURIComponent(id)}/${encodeURIComponent(locale)}`;

  return {
    listAssets: () => request('GET', '/assets'),
    listLocales: () => request('GET', '/locales'),
    // The same request as the source file import: adds new keys in the given locale and skips existing ones.
    importNew: (locale, entries) =>
      request('POST', `/import/json?index=id&locale=${encodeURIComponent(locale)}&ignore-existing=true`, { json: entries }),
    // Not sent again after a server error, because a repeat could fail on the asset the first attempt created.
    createAsset: ({ id, text, notes }) =>
      request('POST', '/assets', { form: { id, text, ...(notes ? { notes } : {}) }, retryServerErrors: false }),
    setNotes: (id, notes) => request('PATCH', `${assetPath(id)}.json`, { json: { notes } }),
    tagAsset: (id, name) => request('POST', `${assetPath(id)}/tags`, { form: { name } }),
    untagAsset: (id, tag) => request('DELETE', `${assetPath(id)}/tags/${encodeURIComponent(tag)}.json`),
    getTranslations: (id) => request('GET', `/translations/${encodeURIComponent(id)}.json`),
    flagTranslation: (id, locale, flag) => request('POST', `${translationPath(id, locale)}/flag`, { form: { flag } }),
    // An empty body marks the translation as untranslated and keeps its revision history.
    untranslate: (id, locale) => request('POST', translationPath(id, locale), { text: '' }),
  };
};

// Decides which translations of an asset go back for retranslation. The source locale is never touched.
const translationsToRedo = (translations, mode, fileLocale) =>
  translations.filter((translation) => {
    const locale = translation.locale ?? {};
    if (locale.source || locale.native) return false;
    // The text in the locale of the source file is written by hand, so it is never sent back.
    if (fileLocale && locale.code && sameLocale(locale.code, fileLocale)) return false;
    if (!translation.translated) return false;
    // In flag mode a translation that already has a flag is already out of the "translated" state.
    return mode === 'untranslate' || !translation.flagged;
  });

export const syncContext = async ({
  source,
  context,
  client,
  locale,
  retranslate = 'untranslate',
  flag = 'fuzzy',
  tagPrefix = 'retranslate-',
  dryRun = false,
  log = console.log,
}) => {
  if (!RETRANSLATE_MODES.includes(retranslate)) {
    throw new Error(`contextRetranslate must be one of: ${RETRANSLATE_MODES.join(', ')}. Got "${retranslate}".`);
  }

  const versionTag = new RegExp(`^${escapeRegExp(tagPrefix)}(\\d+)$`);
  const pendingTag = `${tagPrefix}pending`;
  const assets = new Map((await client.listAssets()).map((asset) => [asset.id, asset]));
  const results = [];

  // POST /assets writes the text to the source locale of the Loco project. That is only correct when the
  // source file is in that locale. The locales are read at most once, and only when a key must be created.
  let projectLocales;
  const getProjectLocales = async () => {
    projectLocales ??= await client.listLocales();
    return projectLocales;
  };
  // The code of the project locale that holds the text of the source file. `lang` can be less specific
  // than the code in Loco ("fr" for "fr-FR"), so it is resolved the way Loco resolves it, once.
  let fileLocaleCode;
  const getFileLocaleCode = async () => {
    if (!locale) return undefined;
    fileLocaleCode ??= resolveProjectLocale(locale, await getProjectLocales())?.code ?? locale;
    return fileLocaleCode;
  };
  const fileIsInSourceLocale = async () => {
    if (!locale) return true;
    const sourceLocale = (await getProjectLocales()).find((projectLocale) => projectLocale.source || projectLocale.native);
    return !sourceLocale || sameLocale(sourceLocale.code, await getFileLocaleCode());
  };

  for (const [key, entry] of Object.entries(context)) {
    let asset = assets.get(key);
    let created = false;
    const note = entry.note === undefined ? undefined : normalizeNote(entry.note);

    if (!asset) {
      // New key: create it with the note before the import, so it is never translated without context.
      if (dryRun || (await fileIsInSourceLocale())) {
        if (!dryRun) {
          // One request: the asset never exists without its note.
          await client.createAsset({ id: key, text: sourceText(source[key]), notes: note });
          // There are no translations to redo yet, so the requested version counts as applied.
          if (entry.retranslate) await client.tagAsset(key, `${tagPrefix}${entry.retranslate}`);
        }
        results.push({ key, action: 'created', locales: [] });
        log(`${key}: ${dryRun ? 'would create' : 'created'} with note`);
        continue;
      }
      // The file is in another locale. Add the key the way the import does, so its text goes to that locale.
      // Loco cannot take the text and the note in one request here, so the key then goes through the same
      // steps as an existing key without a note: the note is saved, and a translation made before the note
      // was there is sent back. If the run stops part way, the next run sees a different note or the pending
      // tag and finishes the job.
      await client.importNew(locale, { [key]: sourceText(source[key]) });
      asset = { id: key, notes: '', tags: [] };
      created = true;
    }

    const tags = asset.tags ?? [];
    const versionTags = tags.filter((tag) => versionTag.test(tag));
    const appliedVersion = Math.max(0, ...versionTags.map((tag) => Number(versionTag.exec(tag)[1])));
    const noteChanged = note !== undefined && note !== normalizeNote(asset.notes);
    const forced = (entry.retranslate ?? 0) > appliedVersion;
    // The pending tag is left behind only when an earlier run stopped part way through this asset.
    const interrupted = tags.includes(pendingTag);

    if (!created && !noteChanged && !forced && !interrupted) {
      results.push({ key, action: 'unchanged', locales: [] });
      continue;
    }

    if (!dryRun) {
      // The pending tag makes a run that stops half way repeat this asset next time. Without it, a run that
      // stopped after the note update would see equal notes and never redo the translations.
      if (!interrupted) await client.tagAsset(key, pendingTag);
      // The note goes first, so a bot that picks up the translations straight away already sees it.
      if (noteChanged) await client.setNotes(key, note);
    }

    // Read after the note is saved, so a translation completed against the old note is still sent back.
    const redo =
      retranslate === 'none'
        ? []
        : translationsToRedo(await client.getTranslations(key), retranslate, await getFileLocaleCode());
    const locales = redo.map((translation) => translation.locale.code);

    if (!dryRun) {
      for (const redoLocale of locales) {
        if (retranslate === 'untranslate') await client.untranslate(key, redoLocale);
        else await client.flagTranslation(key, redoLocale, flag);
      }
      if (forced) {
        await client.tagAsset(key, `${tagPrefix}${entry.retranslate}`);
        for (const oldTag of versionTags) await client.untagAsset(key, oldTag);
      }
      await client.untagAsset(key, pendingTag);
    }

    if (created) {
      results.push({ key, action: 'created', locales });
      log(`${key}: created with note${locales.length ? `; ${retranslate} ${locales.join(', ')}` : ''}`);
      continue;
    }

    const reasons = [noteChanged && 'note changed', forced && `retranslate ${entry.retranslate}`, interrupted && 'resumed']
      .filter(Boolean)
      .join(', ');
    results.push({ key, action: noteChanged ? 'note-updated' : 'retranslated', locales, reasons });
    log(
      `${key}: ${dryRun ? 'would update' : 'updated'} (${reasons}); ${
        retranslate === 'none' ? 'translations left as they are' : `${retranslate} ${locales.join(', ') || 'no locales'}`
      }`,
    );
  }

  return results;
};

// The Loco API does not expose the bots of a project, so the script cannot check this itself.
const BOT_NOTE =
  'Notes reach translators and the AI model bots of Loco (Claude, Gemini, OpenAI). The DeepL bot does not receive them in batch or scheduled runs. The scheduled task for untranslated strings must belong to an AI model bot for the notes to be used.';

const summarize = (results, { dryRun, retranslate }) => {
  const count = (action) => results.filter((result) => result.action === action).length;
  const changed = results.filter((result) => result.action !== 'unchanged');
  return [
    `## Translation context sync${dryRun ? ' (dry run)' : ''}`,
    '',
    `${results.length} keys with context. ${count('created')} created, ${count('note-updated')} notes updated, ${count('retranslated')} forced redo, ${count('unchanged')} unchanged.`,
    ...(changed.length
      ? [
          '',
          `| Key | Change | Translations sent back (${retranslate}) |`,
          '| --- | --- | --- |',
          ...changed.map(
            ({ key, action, locales, reasons }) =>
              `| \`${key}\` | ${action}${reasons ? ` (${reasons})` : ''} | ${locales.join(', ') || 'none'} |`,
          ),
          '',
          BOT_NOTE,
        ]
      : []),
  ].join('\n');
};

const readJson = (path, label) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read the ${label} file ${path}: ${error.message}`);
  }
};

export const main = async (argv = process.argv.slice(2), env = process.env) => {
  const [command] = argv;
  if (command !== 'check' && command !== 'sync') {
    console.error('Usage: node TranslationsContext.mjs <check|sync>');
    return 2;
  }

  const sourceFile = env.sourceFile;
  if (!sourceFile) {
    console.error('sourceFile is not set.');
    return 1;
  }
  const contextFile = env.contextFile || sourceFile.replace(/\.json$/, '.context.json');
  if (!existsSync(contextFile)) {
    console.log(`No context file at ${contextFile}. Nothing to do.`);
    return 0;
  }

  const source = readJson(sourceFile, 'source');
  const context = readJson(contextFile, 'context');
  const errors = validateContext(source, context);
  if (errors.length) {
    // GitHub links an annotation to the file only when the path is relative to the repository root.
    const annotationPath = env.GITHUB_WORKSPACE ? relative(env.GITHUB_WORKSPACE, contextFile) : contextFile;
    for (const error of errors) console.log(`::error file=${annotationPath},title=Translation context::${error}`);
    console.error(`${contextFile} has ${errors.length} problem(s).`);
    return 1;
  }
  console.log(`${contextFile} is valid. Keys with context: ${Object.keys(context).length}. All are present in ${sourceFile}.`);
  if (command === 'check') return 0;

  if (!env.locoWriteKey) {
    console.error('locoWriteKey is not set.');
    return 1;
  }
  const dryRun = env.contextDryRun === 'true';
  const retranslate = env.contextRetranslate || 'untranslate';
  const results = await syncContext({
    source,
    context,
    client: createLocoClient({ apiUrl: env.locoApiUrl || DEFAULT_API_URL, key: env.locoWriteKey }),
    locale: env.lang,
    retranslate,
    flag: env.contextFlag || 'fuzzy',
    tagPrefix: env.contextTagPrefix || 'retranslate-',
    dryRun,
  });

  const summary = summarize(results, { dryRun, retranslate });
  console.log(`\n${summary}`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  return 0;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
