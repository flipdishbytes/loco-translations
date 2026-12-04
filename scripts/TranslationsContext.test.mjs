// Run with: node --test
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  createDeeplTranslator,
  createLocoClient,
  main,
  resolveProjectLocale,
  sourceText,
  syncContext,
  validateContext,
} from './TranslationsContext.mjs';

const API = 'https://loco.test/api';
const KEY = 'test-write-key';

const json = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  text: async () => JSON.stringify(body),
});

// In-memory stand-in for the Loco endpoints the script uses. It records every write.
// `afterImport` lets a test act as a bot or translator that works between two requests of the script.
const fakeLoco = (seed = {}, { afterImport, localeCodes = ['en', 'de', 'fr'] } = {}) => {
  const assets = new Map();
  const translations = new Map();
  const writes = [];

  for (const [id, { notes = '', tags = [], locales = { en: 'translated', de: 'translated', fr: 'translated' } }] of Object.entries(seed)) {
    assets.set(id, { id, notes, tags: [...tags] });
    translations.set(id, { ...locales });
  }

  const fetchImpl = async (url, { method, headers, body }) => {
    assert.equal(headers.Authorization, `Loco ${KEY}`);
    const [rawPath, query = ''] = url.slice(API.length).split('?');
    const path = decodeURIComponent(rawPath);
    const form = Object.fromEntries(new URLSearchParams(headers['Content-Type']?.includes('form') ? body : ''));
    if (method !== 'GET') writes.push(`${method} ${path}${query ? `?${query}` : ''}${body ? ` ${body}` : ''}`);

    let match;
    if (method === 'GET' && path === '/assets') return json(200, [...assets.values()]);
    if (method === 'GET' && path === '/locales') {
      return json(200, localeCodes.map((code) => ({ code, ...(code === 'en' ? { source: true } : {}) })));
    }
    if (method === 'POST' && path === '/import/json') {
      const params = new URLSearchParams(query);
      assert.equal(params.get('index'), 'id');
      assert.equal(params.get('ignore-existing'), 'true');
      for (const id of Object.keys(JSON.parse(body))) {
        if (assets.has(id)) continue;
        assets.set(id, { id, notes: '', tags: [] });
        translations.set(id, { en: 'untranslated', de: 'untranslated', fr: 'untranslated', [params.get('locale')]: 'translated' });
        afterImport?.(translations.get(id));
      }
      return json(200, { status: 200, message: 'ok' });
    }
    if (method === 'POST' && path === '/assets') {
      if (assets.has(form.id)) return json(409, { status: 409, error: 'Duplicate asset ID' });
      assets.set(form.id, { id: form.id, notes: form.notes ?? '', tags: [] });
      translations.set(form.id, { en: 'translated', de: 'untranslated', fr: 'untranslated' });
      return json(201, assets.get(form.id));
    }
    if (method === 'PATCH' && (match = /^\/assets\/(.+)\.json$/.exec(path))) {
      Object.assign(assets.get(match[1]), JSON.parse(body));
      return json(200, assets.get(match[1]));
    }
    if (method === 'POST' && (match = /^\/assets\/(.+)\/tags$/.exec(path))) {
      const asset = assets.get(match[1]);
      if (!asset.tags.includes(form.name)) asset.tags.push(form.name);
      return json(200, asset);
    }
    if (method === 'DELETE' && (match = /^\/assets\/(.+)\/tags\/(.+)\.json$/.exec(path))) {
      const asset = assets.get(match[1]);
      asset.tags = asset.tags.filter((tag) => tag !== match[2]);
      return json(200, { status: 200, message: 'ok' });
    }
    if (method === 'GET' && (match = /^\/translations\/(.+)\.json$/.exec(path))) {
      return json(
        200,
        Object.entries(translations.get(match[1])).map(([code, state]) => ({
          id: match[1],
          translated: state !== 'untranslated',
          flagged: state !== 'translated' && state !== 'untranslated',
          locale: { code, source: code === 'en' },
        })),
      );
    }
    if (method === 'POST' && (match = /^\/translations\/(.+)\/(.+)\/flag$/.exec(path))) {
      translations.get(match[1])[match[2]] = form.flag;
      return json(200, { status: 200, message: 'ok' });
    }
    if (method === 'POST' && (match = /^\/translations\/(.+)\/(.+)$/.exec(path))) {
      translations.get(match[1])[match[2]] = body ? 'translated' : 'untranslated';
      return json(200, {});
    }
    return json(404, { status: 404, error: `No fake route for ${method} ${path}` });
  };

  return { assets, translations, writes, fetchImpl };
};

const DEEPL_KEY = 'deepl-test-key:fx';

// In-memory stand-in for the two DeepL endpoints the script uses. `fail` returns a status code to fail a request.
const fakeDeepl = ({
  languages = ['DE', 'FR', 'ES', 'ES-419', 'EN-GB', 'EN-US', 'PT-PT', 'PT-BR'],
  translate = ({ text, target_lang }) => `${target_lang}:${text[0]}`,
  fail = () => undefined,
} = {}) => {
  const calls = [];
  const urls = [];
  const fetchImpl = async (url, { method, headers, body }) => {
    assert.equal(headers.Authorization, `DeepL-Auth-Key ${DEEPL_KEY}`);
    urls.push(url);
    const path = url.replace('https://api-free.deepl.com', '');
    if (method === 'GET' && path === '/v2/languages?type=target') {
      return languages ? json(200, languages.map((language) => ({ language, name: language }))) : json(500, { message: 'down' });
    }
    if (method === 'POST' && path === '/v2/translate') {
      const request = JSON.parse(body);
      calls.push(request);
      const status = fail(request, calls.length);
      if (status) return json(status, { message: 'refused' });
      return json(200, { translations: [{ detected_source_language: 'EN', text: translate(request) }] });
    }
    return json(404, { message: `No fake route for ${method} ${path}` });
  };
  const translator = createDeeplTranslator({ key: DEEPL_KEY, fetchImpl, sleep: async () => {} });
  return { calls, urls, translator };
};

const run = (loco, context, options = {}) =>
  syncContext({
    source: { Sale: { value: 'Sale' }, Order_status: { value: 'Status' }, Home: 'Home' },
    context,
    client: createLocoClient({ apiUrl: API, key: KEY, fetchImpl: loco.fetchImpl, sleep: async () => {} }),
    log: () => {},
    ...options,
  });

describe('validateContext', () => {
  const source = { Sale: { value: 'Sale' }, Home: 'Home' };

  it('accepts notes, retranslate numbers, or both', () => {
    assert.deepEqual(validateContext(source, { Sale: { note: 'A transaction' }, Home: { note: 'Nav', retranslate: 2 } }), []);
    assert.deepEqual(validateContext(source, { Sale: { retranslate: 1 } }), []);
  });

  it('fails when a sidecar key is missing from the source file', () => {
    const errors = validateContext(source, { Sales: { note: 'Renamed key' } });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /"Sales" is not a key in the source file/);
  });

  it('matches keys by exact case', () => {
    assert.equal(validateContext(source, { sale: { note: 'x' } }).length, 1);
  });

  it('rejects malformed entries', () => {
    assert.match(validateContext(source, { Sale: 'just a string' })[0], /must be an object/);
    assert.match(validateContext(source, { Sale: {} })[0], /needs a "note"/);
    assert.match(validateContext(source, { Sale: { note: '  ' } })[0], /non-empty string/);
    assert.match(validateContext(source, { Sale: { notes: 'typo' } })[0], /unknown field\(s\): notes/);
    assert.match(validateContext(source, { Sale: { note: 'x', retranslate: true } })[0], /whole number above 0/);
    assert.match(validateContext(source, { Sale: { note: 'x', retranslate: 0 } })[0], /whole number above 0/);
    assert.match(validateContext(source, [])[0], /context file must contain a JSON object/);
  });
});

describe('sourceText', () => {
  it('reads the value format and the flat format', () => {
    assert.equal(sourceText({ value: 'Sale' }), 'Sale');
    assert.equal(sourceText('Home'), 'Home');
  });
});

describe('syncContext', () => {
  it('creates a new key with its source text and note, and flags nothing', async () => {
    const loco = fakeLoco();
    const results = await run(loco, { Sale: { note: 'A completed customer transaction, not a discount' } });

    assert.deepEqual(loco.writes, ['POST /assets id=Sale&text=Sale&notes=A+completed+customer+transaction%2C+not+a+discount']);
    assert.equal(loco.assets.get('Sale').notes, 'A completed customer transaction, not a discount');
    assert.equal(results[0].action, 'created');
  });

  it('creates a new key in one request when the file is in the source locale of the project', async () => {
    const loco = fakeLoco();
    await run(loco, { Sale: { note: 'A transaction' } }, { locale: 'EN' });
    assert.deepEqual(loco.writes, ['POST /assets id=Sale&text=Sale&notes=A+transaction']);
  });

  it('puts the text of a new key in the file locale when that is not the source locale', async () => {
    const loco = fakeLoco();
    const results = await run(loco, { Sale: { note: 'Une transaction' } }, { locale: 'fr' });

    assert.deepEqual(loco.writes, [
      'POST /import/json?index=id&locale=fr&ignore-existing=true {"Sale":"Sale"}',
      'POST /assets/Sale/tags name=retranslate-pending',
      'PATCH /assets/Sale.json {"notes":"Une transaction"}',
      'DELETE /assets/Sale/tags/retranslate-pending.json',
    ]);
    // The source locale of the project is not filled with text from another language.
    assert.deepEqual(loco.translations.get('Sale'), { en: 'untranslated', de: 'untranslated', fr: 'translated' });
    assert.equal(loco.assets.get('Sale').notes, 'Une transaction');
    assert.deepEqual(loco.assets.get('Sale').tags, []);
    assert.deepEqual(results, [{ key: 'Sale', action: 'created', locales: [] }]);
  });

  it('sends back a translation made between the import of a new key and the save of its note', async () => {
    // A bot translates German as soon as the key exists, before the note is saved.
    const loco = fakeLoco({}, { afterImport: (translations) => { translations.de = 'translated'; } });
    const results = await run(loco, { Sale: { note: 'Une transaction', retranslate: 2 } }, { locale: 'fr', retranslate: 'flag' });

    assert.deepEqual(loco.translations.get('Sale'), { en: 'untranslated', de: 'fuzzy', fr: 'translated' });
    assert.deepEqual(loco.assets.get('Sale').tags, ['retranslate-2']);
    assert.deepEqual(results, [{ key: 'Sale', action: 'created', locales: ['de'] }]);
  });

  it('never sends back the text in the locale of the source file', async () => {
    const loco = fakeLoco({ Sale: { notes: 'Old', locales: { en: 'translated', de: 'translated', fr: 'translated' } } });
    await run(loco, { Sale: { note: 'Une transaction' } }, { locale: 'fr', retranslate: 'untranslate' });

    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'untranslated', fr: 'translated' });
  });

  it('keeps the text of the source file when lang is less specific than the locale in Loco', async () => {
    // The import with locale=fr goes to fr-FR, the only French locale of the project.
    const loco = fakeLoco(
      { Sale: { notes: 'Old', locales: { en: 'translated', de: 'translated', 'fr-FR': 'translated' } } },
      { localeCodes: ['en', 'de', 'fr-FR'] },
    );
    await run(loco, { Sale: { note: 'Une transaction' } }, { locale: 'fr' });

    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'untranslated', 'fr-FR': 'translated' });
  });

  it('repairs a key that was added in another locale but did not get its note', async () => {
    // An earlier run stopped after the import and before the note was saved.
    const loco = fakeLoco({ Sale: { notes: '', locales: { en: 'untranslated', de: 'translated', fr: 'translated' } } });
    const results = await run(loco, { Sale: { note: 'Une transaction' } }, { locale: 'fr', retranslate: 'flag' });

    assert.equal(loco.assets.get('Sale').notes, 'Une transaction');
    assert.deepEqual(loco.translations.get('Sale'), { en: 'untranslated', de: 'fuzzy', fr: 'translated' });
    assert.equal(results[0].action, 'note-updated');
  });

  it('records the retranslate number on a new key so it is not redone later', async () => {
    const loco = fakeLoco();
    await run(loco, { Sale: { note: 'A transaction', retranslate: 3 } });
    assert.deepEqual(loco.assets.get('Sale').tags, ['retranslate-3']);

    loco.writes.length = 0;
    await run(loco, { Sale: { note: 'A transaction', retranslate: 3 } });
    assert.deepEqual(loco.writes, []);
  });

  it('does nothing when the note in Loco is the same', async () => {
    const loco = fakeLoco({ Sale: { notes: 'A transaction\r\n' } });
    const results = await run(loco, { Sale: { note: 'A transaction' } });
    assert.deepEqual(loco.writes, []);
    assert.equal(results[0].action, 'unchanged');
  });

  it('updates a changed note and flags the translated locales once', async () => {
    const loco = fakeLoco({ Sale: { notes: '', locales: { en: 'translated', de: 'translated', fr: 'untranslated', it: 'incorrect' } } });
    const context = { Sale: { note: 'A transaction' } };
    const results = await run(loco, context, { retranslate: 'flag' });

    assert.deepEqual(loco.writes, [
      'POST /assets/Sale/tags name=retranslate-pending',
      'PATCH /assets/Sale.json {"notes":"A transaction"}',
      'POST /translations/Sale/de/flag flag=fuzzy',
      'DELETE /assets/Sale/tags/retranslate-pending.json',
    ]);
    // The source locale, the untranslated locale and the locale with its own flag are left alone.
    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'fuzzy', fr: 'untranslated', it: 'incorrect' });
    assert.deepEqual(results[0].locales, ['de']);

    loco.writes.length = 0;
    await run(loco, context, { retranslate: 'flag' });
    assert.deepEqual(loco.writes, [], 'a second run with no change must not write');
  });

  it('redoes translations once when the retranslate number goes up', async () => {
    const loco = fakeLoco({ Sale: { notes: 'A transaction', tags: ['retranslate-1', 'payouts'] } });
    const context = { Sale: { note: 'A transaction', retranslate: 2 } };
    await run(loco, context, { retranslate: 'flag' });

    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'fuzzy', fr: 'fuzzy' });
    assert.deepEqual(loco.assets.get('Sale').tags, ['payouts', 'retranslate-2']);
    assert.ok(!loco.writes.some((write) => write.startsWith('PATCH')), 'the note did not change');

    loco.writes.length = 0;
    await run(loco, context, { retranslate: 'flag' });
    assert.deepEqual(loco.writes, []);
  });

  it('does not redo when the retranslate number is not higher than the applied one', async () => {
    const loco = fakeLoco({ Sale: { notes: 'A transaction', tags: ['retranslate-5'] } });
    await run(loco, { Sale: { note: 'A transaction', retranslate: 4 } });
    assert.deepEqual(loco.writes, []);
  });

  it('reads the translations after the note is saved', async () => {
    const loco = fakeLoco({ Sale: {} });
    const order = [];
    const fetchImpl = async (url, options) => {
      if (options.method === 'PATCH') order.push('note saved');
      if (options.method === 'GET' && url.includes('/translations/')) order.push('translations read');
      return loco.fetchImpl(url, options);
    };
    await run({ ...loco, fetchImpl }, { Sale: { note: 'A transaction' } });
    assert.deepEqual(order, ['note saved', 'translations read']);
  });

  it('finishes an asset that an earlier run left half done', async () => {
    // The earlier run updated the note and stopped before it flagged the translations.
    const loco = fakeLoco({ Sale: { notes: 'A transaction', tags: ['retranslate-pending'] } });
    await run(loco, { Sale: { note: 'A transaction' } }, { retranslate: 'flag' });

    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'fuzzy', fr: 'fuzzy' });
    assert.deepEqual(loco.assets.get('Sale').tags, []);
  });

  it('clears the translations by default, so the task that takes untranslated strings redoes them', async () => {
    const loco = fakeLoco({ Sale: { notes: 'Old', locales: { en: 'translated', de: 'translated', fr: 'untranslated' } } });
    const results = await run(loco, { Sale: { note: 'A transaction' } });

    assert.deepEqual(loco.writes, [
      'POST /assets/Sale/tags name=retranslate-pending',
      'PATCH /assets/Sale.json {"notes":"A transaction"}',
      'POST /translations/Sale/de',
      'DELETE /assets/Sale/tags/retranslate-pending.json',
    ]);
    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'untranslated', fr: 'untranslated' });
    assert.deepEqual(results[0].locales, ['de']);
  });

  it('marks translations as untranslated in untranslate mode, including flagged ones', async () => {
    const loco = fakeLoco({ Sale: { locales: { en: 'translated', de: 'translated', fr: 'fuzzy' } } });
    await run(loco, { Sale: { note: 'A transaction' } }, { retranslate: 'untranslate' });
    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'untranslated', fr: 'untranslated' });
  });

  it('only updates the note in none mode', async () => {
    const loco = fakeLoco({ Sale: {} });
    await run(loco, { Sale: { note: 'A transaction' } }, { retranslate: 'none' });
    assert.equal(loco.assets.get('Sale').notes, 'A transaction');
    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'translated', fr: 'translated' });
  });

  it('uses the configured flag and tag prefix', async () => {
    const loco = fakeLoco({ Sale: {} });
    await run(loco, { Sale: { note: 'A transaction', retranslate: 1 } }, { retranslate: 'flag', flag: 'provisional', tagPrefix: 'ctx-' });
    assert.equal(loco.translations.get('Sale').de, 'provisional');
    assert.deepEqual(loco.assets.get('Sale').tags, ['ctx-1']);
  });

  it('writes nothing in a dry run and still reports the plan', async () => {
    const loco = fakeLoco({ Sale: {} });
    const results = await run(loco, { Sale: { note: 'A transaction' }, Home: { note: 'Navigation link' } }, { dryRun: true });
    assert.deepEqual(loco.writes, []);
    assert.deepEqual(
      results.map(({ key, action, locales }) => ({ key, action, locales })),
      [
        { key: 'Sale', action: 'note-updated', locales: ['de', 'fr'] },
        { key: 'Home', action: 'created', locales: [] },
      ],
    );
  });

  it('rejects an unknown retranslate mode before it calls Loco', async () => {
    const loco = fakeLoco();
    await assert.rejects(run(loco, {}, { retranslate: 'delete' }), /contextRetranslate must be one of/);
  });
});

describe('createLocoClient', () => {
  it('retries after a 429 and then succeeds', async () => {
    let calls = 0;
    const client = createLocoClient({
      apiUrl: API,
      key: KEY,
      sleep: async () => {},
      fetchImpl: async () => (++calls < 3 ? json(429, { error: 'Slow down' }) : json(200, [])),
    });
    assert.deepEqual(await client.listAssets(), []);
    assert.equal(calls, 3);
  });

  it('does not repeat an asset create after a server error', async () => {
    let calls = 0;
    const client = createLocoClient({
      apiUrl: API,
      key: KEY,
      sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return json(500, { error: 'Boom' });
      },
    });
    await assert.rejects(client.createAsset({ id: 'Sale', text: 'Sale', notes: 'x' }), /returned 500: Boom/);
    assert.equal(calls, 1);
  });

  it('reports the Loco error without the key', async () => {
    const client = createLocoClient({ apiUrl: API, key: KEY, sleep: async () => {}, fetchImpl: async () => json(403, { error: 'Insufficient privileges' }) });
    await assert.rejects(client.listAssets(), (error) => {
      assert.match(error.message, /GET \/assets returned 403: Insufficient privileges/);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  });
});

describe('main', () => {
  const files = (source, context) => {
    const dir = mkdtempSync(join(tmpdir(), 'loco-context-'));
    writeFileSync(join(dir, 'en.json'), JSON.stringify(source));
    if (context !== undefined) writeFileSync(join(dir, 'en.context.json'), JSON.stringify(context));
    return join(dir, 'en.json');
  };

  it('check passes for a valid sidecar and finds it next to the source file', async () => {
    assert.equal(await main(['check'], { sourceFile: files({ Sale: { value: 'Sale' } }, { Sale: { note: 'A transaction' } }) }), 0);
  });

  it('check fails when a sidecar key is missing from the source file', async () => {
    assert.equal(await main(['check'], { sourceFile: files({ Sale: { value: 'Sale' } }, { Gone: { note: 'Removed key' } }) }), 1);
  });

  it('does nothing when there is no sidecar', async () => {
    assert.equal(await main(['sync'], { sourceFile: files({ Sale: { value: 'Sale' } }) }), 0);
  });

  it('sync needs the Loco key', async () => {
    assert.equal(await main(['sync'], { sourceFile: files({ Sale: { value: 'Sale' } }, { Sale: { note: 'A transaction' } }) }), 1);
  });
});

describe('resolveProjectLocale', () => {
  const locales = (...codes) => codes.map((code) => ({ code }));

  it('matches a locale parameter the way Loco does', () => {
    assert.equal(resolveProjectLocale('en_us', locales('en', 'en-US', 'de')).code, 'en-US');
    assert.equal(resolveProjectLocale('en', locales('en', 'en-US', 'de')).code, 'en');
    // Loose match: the only locale of that language.
    assert.equal(resolveProjectLocale('fr', locales('en', 'fr-FR')).code, 'fr-FR');
    // Two candidates are no match.
    assert.equal(resolveProjectLocale('en', locales('en-GB', 'en-US')), undefined);
    // Reverse match: the parameter is more specific than the project locale.
    assert.equal(resolveProjectLocale('en-GB', locales('en', 'fr')).code, 'en');
    assert.equal(resolveProjectLocale('it', locales('en', 'fr')), undefined);
  });
});

describe('createDeeplTranslator', () => {
  it('sends one text with its context to the free API for a key that ends in :fx', async () => {
    const deepl = fakeDeepl();
    const text = await deepl.translator.translate({ text: 'Sale', context: 'A transaction', sourceLocale: 'en', targetLanguage: 'DE' });

    assert.equal(text, 'DE:Sale');
    assert.deepEqual(deepl.urls, ['https://api-free.deepl.com/v2/translate']);
    assert.deepEqual(deepl.calls, [
      { text: ['Sale'], target_lang: 'DE', source_lang: 'EN', context: 'A transaction', preserve_formatting: true },
    ]);
  });

  it('keeps placeholders out of the translation and puts them back', async () => {
    const deepl = fakeDeepl({
      translate: ({ text }) => text[0].replace('Across', 'In').replace('sales &amp; refunds', 'Verkäufen &amp; Erstattungen'),
    });
    const text = await deepl.translator.translate({
      text: 'Across {count} sales & refunds of {{name}}',
      context: 'A count',
      sourceLocale: 'en',
      targetLanguage: 'DE',
    });

    assert.equal(text, 'In {count} Verkäufen & Erstattungen of {{name}}');
    assert.equal(deepl.calls[0].text[0], 'Across <keep>{count}</keep> sales &amp; refunds of <keep>{{name}}</keep>');
    assert.equal(deepl.calls[0].tag_handling, 'xml');
    assert.deepEqual(deepl.calls[0].ignore_tags, ['keep']);
  });

  it('refuses a translation that lost or changed a placeholder', async () => {
    const deepl = fakeDeepl({ translate: () => 'In {anzahl} Verkäufen' });
    await assert.rejects(
      deepl.translator.translate({ text: 'Across {count} sales', context: 'A count', targetLanguage: 'DE' }),
      /changed the placeholders/,
    );
  });

  it('maps a Loco locale to a DeepL target language', async () => {
    const { translator } = fakeDeepl();
    assert.equal(await translator.targetLanguage('de'), 'DE');
    assert.equal(await translator.targetLanguage('en_US'), 'EN-US');
    // A variant DeepL does not have falls back to the base language.
    assert.equal(await translator.targetLanguage('es-MX'), 'ES');
    // DeepL only has variants of Portuguese.
    assert.equal(await translator.targetLanguage('pt'), 'PT-PT');
    assert.equal(await translator.targetLanguage('cy'), null);
  });

  it('sends the locale code as it is when the language list cannot be read', async () => {
    const { translator } = fakeDeepl({ languages: null });
    assert.equal(await translator.targetLanguage('de'), 'DE');
    assert.equal(await translator.targetLanguage('pt'), 'PT-PT');
  });

  it('retries after a 429 and gives up on a reached usage limit', async () => {
    const busy = fakeDeepl({ fail: (request, call) => (call === 1 ? 429 : undefined) });
    assert.equal(await busy.translator.translate({ text: 'Sale', context: 'A transaction', targetLanguage: 'DE' }), 'DE:Sale');
    assert.equal(busy.calls.length, 2);

    const spent = fakeDeepl({ fail: () => 456 });
    await assert.rejects(
      spent.translator.translate({ text: 'Sale', context: 'A transaction', targetLanguage: 'DE' }),
      (error) => error.status === 456 && /usage limit/.test(error.message),
    );
    assert.equal(spent.calls.length, 1);
  });
});

describe('syncContext with DeepL', () => {
  const note = 'A completed customer transaction, not a discount';

  it('translates a new key in every other locale, with its note as context', async () => {
    const loco = fakeLoco();
    const deepl = fakeDeepl();
    const results = await run(loco, { Sale: { note } }, { locale: 'en', translator: deepl.translator });

    assert.deepEqual(
      deepl.calls.map(({ target_lang, context }) => [target_lang, context]),
      [['DE', note], ['FR', note]],
    );
    assert.deepEqual(loco.writes.slice(1), ['POST /translations/Sale/de DE:Sale', 'POST /translations/Sale/fr FR:Sale']);
    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'translated', fr: 'translated' });
    assert.deepEqual(results[0].translations, [{ locale: 'de', text: 'DE:Sale' }, { locale: 'fr', text: 'FR:Sale' }]);
  });

  it('translates again after a changed note cleared the translations', async () => {
    const loco = fakeLoco({ Sale: { notes: 'Old' } });
    const deepl = fakeDeepl();
    await run(loco, { Sale: { note } }, { locale: 'en', translator: deepl.translator });

    assert.deepEqual(loco.writes, [
      'POST /assets/Sale/tags name=retranslate-pending',
      `PATCH /assets/Sale.json {"notes":"${note}"}`,
      'POST /translations/Sale/de',
      'POST /translations/Sale/fr',
      'DELETE /assets/Sale/tags/retranslate-pending.json',
      'POST /translations/Sale/de DE:Sale',
      'POST /translations/Sale/fr FR:Sale',
    ]);
  });

  it('fills a missing locale of an unchanged key and leaves translated locales alone', async () => {
    const loco = fakeLoco({ Sale: { notes: note, locales: { en: 'translated', de: 'translated', fr: 'untranslated' } } });
    const deepl = fakeDeepl();
    await run(loco, { Sale: { note } }, { locale: 'en', translator: deepl.translator });
    assert.deepEqual(loco.writes, ['POST /translations/Sale/fr FR:Sale']);

    loco.writes.length = 0;
    deepl.calls.length = 0;
    await run(loco, { Sale: { note } }, { locale: 'en', translator: deepl.translator });
    assert.deepEqual(loco.writes, []);
    assert.deepEqual(deepl.calls, []);
  });

  it('skips a locale in the language of the source file and a key without a note', async () => {
    const loco = fakeLoco({}, { localeCodes: ['en', 'en-US', 'de'] });
    const deepl = fakeDeepl();
    await run(loco, { Sale: { note }, Home: { retranslate: 1 } }, { locale: 'en', translator: deepl.translator });
    assert.deepEqual(deepl.calls.map(({ target_lang, text }) => [target_lang, text[0]]), [['DE', 'Sale']]);
  });

  it('shows the translations in a dry run and writes nothing to Loco', async () => {
    const loco = fakeLoco({ Sale: { notes: 'Old' } });
    const deepl = fakeDeepl();
    const results = await run(loco, { Sale: { note }, Home: { note: 'Navigation link' } }, { locale: 'en', translator: deepl.translator, dryRun: true });

    assert.deepEqual(loco.writes, []);
    // Sale: the locales the real run would clear. Home: a new key, so every other locale.
    assert.deepEqual(results.map(({ key, translations }) => [key, translations.map(({ locale }) => locale)]), [
      ['Sale', ['de', 'fr']],
      ['Home', ['de', 'fr']],
    ]);
  });

  it('warns about a failed locale and still translates the others', async () => {
    const loco = fakeLoco();
    const deepl = fakeDeepl({ fail: ({ target_lang }) => (target_lang === 'DE' ? 400 : undefined) });
    const warnings = [];
    const results = await run(loco, { Sale: { note } }, { locale: 'en', translator: deepl.translator, warn: (message) => warnings.push(message) });

    assert.deepEqual(loco.translations.get('Sale'), { en: 'translated', de: 'untranslated', fr: 'translated' });
    assert.equal(results[0].translationErrors.length, 1);
    assert.match(warnings[0], /"Sale" was not translated to de with context: DeepL POST \/v2\/translate returned 400/);
  });

  it('stops asking DeepL once the usage limit is reached, without failing the sync', async () => {
    const loco = fakeLoco();
    const deepl = fakeDeepl({ fail: () => 456 });
    const warnings = [];
    const results = await run(loco, { Sale: { note }, Home: { note: 'Navigation link' } }, { locale: 'en', translator: deepl.translator, warn: (message) => warnings.push(message) });

    assert.equal(deepl.calls.length, 1);
    assert.deepEqual(results.map(({ action }) => action), ['created', 'created']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /usage limit is reached.*stopped at "Sale" \(de\)/);
  });
});

