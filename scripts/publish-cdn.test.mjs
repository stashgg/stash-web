import assert from 'node:assert/strict';
import test from 'node:test';
import { createStorage, latestStable, loadPackage, publish, waitForVersion } from './publish-cdn.mjs';

const file = { name: 'stash-pay.umd.global.js', contentType: 'text/javascript', bytes: Buffer.from('sdk') };

test('a stale npm version list fails publication instead of silently leaving the alias behind', async () => {
  const uploads = [];
  await assert.rejects(
    publish('2.2.5', [file], { upload: async (...args) => uploads.push(args) }, async () => ['2.2.4'], undefined, { attempts: 2, delayMs: 1 }),
    /npm version list does not include 2\.2\.5/,
  );
  assert.deepEqual(uploads.map(([name, , immutable]) => [name, immutable]), [
    ['stash-pay/2.2.5/stash-pay.umd.global.js', true],
  ]);
});

test('a release waits for the npm version list to catch up, then promotes the alias', async () => {
  const uploads = [];
  const lists = [['2.2.4'], ['2.2.4'], ['2.2.4', '2.2.5']];
  let reads = 0;
  await publish('2.2.5', [file], { read: async () => null, upload: async (...args) => uploads.push(args) }, async () => lists[reads++],
    undefined, { attempts: 5, delayMs: 1 });
  assert.equal(reads, 3);
  assert.deepEqual(uploads.map(([name]) => name), ['stash-pay/2.2.5/stash-pay.umd.global.js', 'stash-pay/v2/stash-pay.umd.global.js']);
  assert.deepEqual(await waitForVersion(async () => ['2.2.4'], '2.2.5', { attempts: 3, delayMs: 1 }), ['2.2.4']);
});

test('backfilling an older release cannot downgrade the major alias', async () => {
  const uploads = [];
  await publish('2.2.3', [file], { upload: async (...args) => uploads.push(args) }, async () => ['2.2.3', '2.2.4', '3.0.0']);
  assert.deepEqual(uploads.map(([name, , immutable]) => [name, immutable]), [['stash-pay/2.2.3/stash-pay.umd.global.js', true]]);
});

test('a release must finish uploading before the major alias is promoted', async () => {
  const files = [file, { ...file, name: 'stash-pay.css' }];
  const uploads = [];
  await publish('2.2.4', files, { read: async () => null, upload: async (...args) => uploads.push(args) }, async () => ['2.2.4', '2.3.0-beta.1']);
  assert.deepEqual(uploads.map(([name, , immutable]) => [name, immutable]), [
    ['stash-pay/2.2.4/stash-pay.umd.global.js', true], ['stash-pay/2.2.4/stash-pay.css', true],
    ['stash-pay/v2/stash-pay.umd.global.js', false], ['stash-pay/v2/stash-pay.css', false],
  ]);
  assert.equal(latestStable(['2.9.0', '2.10.0', '3.0.0', '2.11.0-beta.1'], '2'), '2.10.0');
  assert.equal(uploads[2][3], '0');
});

test('a stale npm list cannot downgrade a newer stored alias', async () => {
  const uploads = [];
  const storage = {
    read: async () => ({ bytes: Buffer.from('var StashPay = { version: "2.3.0", open() {} };'), generation: '42' }),
    upload: async (...args) => uploads.push(args),
  };
  await publish('2.2.4', [file], storage, async () => ['2.2.4']);
  assert.deepEqual(uploads.map(([name]) => name), ['stash-pay/2.2.4/stash-pay.umd.global.js']);
});

test('promotion reads the uncached GCS alias and requires its observed generation', async () => {
  const aliasBytes = Buffer.from('var StashPay = { version: "2.2.3", open() {} };');
  const requests = [];
  const storage = createStorage('test-token', async (url, options) => {
    requests.push({ url, options });
    if (options.method === 'POST') return new Response('{}');
    assert.equal(options.headers['Cache-Control'], 'no-cache');
    return new Response(aliasBytes, { headers: { 'x-goog-generation': '42' } });
  });
  await publish('2.2.4', [file], storage, async () => ['2.2.3', '2.2.4']);
  assert.match(requests[1].url, /^https:\/\/storage.googleapis.com\/storage\/v1\//);
  assert.equal(new URL(requests[2].url).searchParams.get('ifGenerationMatch'), '42');
});

test('a concurrent alias replacement fails promotion before companion files are changed', async () => {
  const uploads = [];
  const storage = {
    read: async () => ({ bytes: Buffer.from('var StashPay = { version: "2.2.3", open() {} };'), generation: '42' }),
    upload: async (name, ...args) => {
      uploads.push(name);
      if (name.includes('/v2/')) throw new Error('HTTP 412: generation changed');
    },
  };
  await assert.rejects(publish('2.2.4', [file, { ...file, name: 'stash-pay.css' }], storage,
    async () => ['2.2.4']), /generation changed/);
  assert.deepEqual(uploads, [
    'stash-pay/2.2.4/stash-pay.umd.global.js', 'stash-pay/2.2.4/stash-pay.css',
    'stash-pay/v2/stash-pay.umd.global.js',
  ]);
});

test('an incomplete immutable upload never promotes the alias', async () => {
  let attempts = 0;
  await assert.rejects(publish('2.2.4', [file], { upload: async () => { attempts++; throw new Error('upload failed'); } }, async () => ['2.2.4']), /upload failed/);
  assert.equal(attempts, 1);
});

test('failed public CDN verification never promotes the alias', async () => {
  const uploads = [];
  await assert.rejects(publish('2.2.4', [file], { upload: async (name) => uploads.push(name) },
    async () => ['2.2.4'], async () => { throw new Error('CDN verification failed'); }), /CDN verification failed/);
  assert.deepEqual(uploads, ['stash-pay/2.2.4/stash-pay.umd.global.js']);
});

test('version input must be pinned and stable before any network access', async () => {
  for (const version of ['2', 'latest', '../x', '2.3.0-beta.1', '02.2.4']) {
    await assert.rejects(loadPackage(version), /exact stable npm version/);
  }
});

test('immutable releases use a create-only precondition and compare existing bytes on rerun', async () => {
  const requests = [];
  const storage = createStorage('test-token', async (url, options) => {
    requests.push({ url, options });
    return options.method === 'POST' ? new Response('', { status: 412 }) : new Response(file.bytes);
  });
  await storage.upload('stash-pay/2.2.4/sdk.js', file, true);
  assert.equal(new URL(requests[0].url).searchParams.get('ifGenerationMatch'), '0');
  assert.match(requests[0].options.body.toString(), /public,max-age=31536000,immutable/);
  assert.equal(requests.length, 2);
});

test('immutable release conflicts fail without overwriting published bytes', async () => {
  const storage = createStorage('test-token', async (_, options) => options.method === 'POST'
    ? new Response('', { status: 412 }) : new Response('different sdk'));
  await assert.rejects(storage.upload('stash-pay/2.2.4/sdk.js', file, true), /Refusing to replace/);
});

test('major aliases use a short cache lifetime', async () => {
  const storage = createStorage('test-token', async (url, options) => {
    assert.equal(new URL(url).searchParams.has('ifGenerationMatch'), false);
    assert.match(options.body.toString(), /public,max-age=60,s-maxage=300/);
    return new Response('{}');
  });
  await storage.upload('stash-pay/v2/sdk.js', file, false);
});
