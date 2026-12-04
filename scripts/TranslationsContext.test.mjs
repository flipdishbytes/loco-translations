// Run with: node --test
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLocoClient, main, resolveProjectLocale, sourceText, syncContext, validateContext } from './TranslationsContext.mjs';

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
