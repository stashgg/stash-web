import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';

const REGISTRY = 'https://registry.npmjs.org/@stashgg%2fstash-pay';
const BUCKET = 'stash_assets';
const BASE_URL = 'https://static.stash.gg/stash-pay';
const IMMUTABLE_CACHE = 'public,max-age=31536000,immutable';
const ALIAS_CACHE = 'public,max-age=60,s-maxage=300';
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

async function request(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
}

async function checked(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response;
}

export function latestStable(versions, major) {
  return versions.filter((v) => STABLE_VERSION.test(v) && v.split('.')[0] === major)
    .sort((a, b) => {
      const aa = a.split('.').map(Number);
      const bb = b.split('.').map(Number);
      return bb[1] - aa[1] || bb[2] - aa[2];
    })[0];
}

function bundleVersion(bytes) {
  const context = {};
  runInNewContext(bytes.toString(), context, { timeout: 5000 });
  if (!STABLE_VERSION.test(context.StashPay?.version ?? '') || typeof context.StashPay?.open !== 'function') {
    throw new Error('The browser bundle does not expose a stable StashPay version and API.');
  }
  return context.StashPay.version;
}

export async function loadPackage(version) {
  if (!STABLE_VERSION.test(version)) throw new Error('Specify an exact stable npm version, such as 2.2.4.');
  const metadata = await (await checked(await request(`${REGISTRY}/${version}`))).json();
  if (metadata.name !== '@stashgg/stash-pay' || metadata.version !== version) {
    throw new Error('npm returned a different package or version.');
  }
  const tarballUrl = new URL(metadata.dist.tarball);
  if (tarballUrl.origin !== 'https://registry.npmjs.org') throw new Error('Unexpected tarball origin.');
  const archive = Buffer.from(await (await checked(await request(tarballUrl))).arrayBuffer());
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (metadata.dist.integrity !== integrity) throw new Error('npm tarball integrity mismatch.');

  const dir = mkdtempSync(join(tmpdir(), 'stash-pay-cdn-'));
  try {
    const tarball = join(dir, 'package.tgz');
    writeFileSync(tarball, archive);
    const extract = (path) => execFileSync('tar', ['-xOf', tarball, `package/${path}`], { maxBuffer: 10 * 1024 * 1024 });
    const pkg = JSON.parse(extract('package.json'));
    if (pkg.name !== metadata.name || pkg.version !== version) throw new Error('Tarball package metadata mismatch.');
    const files = [
      ['dist/umd/stash-pay.umd.global.js', 'text/javascript; charset=utf-8'],
      ['dist/umd/stash-pay.umd.global.js.map', 'application/json'],
      ['dist/stash-pay.css', 'text/css; charset=utf-8'],
    ].map(([path, contentType]) => ({ name: path.split('/').at(-1), contentType, bytes: extract(path) }));
    if (bundleVersion(files[0].bytes) !== version) {
      throw new Error('The browser bundle does not expose the expected StashPay version and API.');
    }
    return files;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createStorage(token, fetchObject = request) {
  const headers = { Authorization: `Bearer ${token}` };
  const objectUrl = (name) => `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${encodeURIComponent(name)}`;
  return {
    async read(name) {
      // Read GCS directly, bypassing the public CDN's cached alias.
      const response = await fetchObject(`${objectUrl(name)}?alt=media`, {
        headers: { ...headers, 'Cache-Control': 'no-cache' },
      });
      if (response.status === 404) return null;
      await checked(response);
      const generation = response.headers.get('x-goog-generation');
      if (!generation) throw new Error(`Missing GCS object generation: ${name}`);
      return { bytes: Buffer.from(await response.arrayBuffer()), generation };
    },
    async upload(name, file, immutable, generation) {
      const boundary = randomUUID();
      const metadata = JSON.stringify({ name, contentType: file.contentType,
        cacheControl: immutable ? IMMUTABLE_CACHE : ALIAS_CACHE });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${file.contentType}\r\n\r\n`),
        file.bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const params = new URLSearchParams({ uploadType: 'multipart', name });
      if (immutable) params.set('ifGenerationMatch', '0');
      else if (generation !== undefined) params.set('ifGenerationMatch', generation);
      const result = await fetchObject(`https://storage.googleapis.com/upload/storage/v1/b/${BUCKET}/o?${params}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
      });
      if (immutable && result.status === 412) {
        const existing = await checked(await fetchObject(`${objectUrl(name)}?alt=media`, { headers }));
        if (!Buffer.from(await existing.arrayBuffer()).equals(file.bytes)) {
          throw new Error(`Refusing to replace an immutable release with different bytes: ${name}`);
        }
      } else {
        await checked(result);
      }
    },
  };
}

// npm serves the version list with a five-minute cache, so right after
// `npm publish` it usually lacks the new release. Wait for it rather than fail.
export async function waitForVersion(getVersions, version, { attempts = 20, delayMs = 20_000 } = {}) {
  for (let i = 1; ; i++) {
    const versions = await getVersions();
    if (versions.includes(version) || i >= attempts) return versions;
    console.log(`npm does not list ${version} yet; checking again in ${delayMs / 1000}s (${i}/${attempts}).`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

export async function publish(version, files, storage, getVersions, verify = async () => {}, wait = undefined) {
  for (const file of files) await storage.upload(`stash-pay/${version}/${file.name}`, file, true);
  await verify(files);
  // A manual backfill of an old release must never downgrade the major alias.
  // Re-read npm after the immutable files are uploaded, just before promotion.
  const major = version.split('.')[0];
  const versions = await waitForVersion(getVersions, version, wait);
  if (!versions.includes(version)) {
    throw new Error(`npm version list does not include ${version}; retry after the registry cache refreshes.`);
  }
  const latest = latestStable(versions, major);
  // Since the list contains this release, any different latest is newer.
  if (latest !== version) {
    console.log(`Published ${version}; v${major} stays unchanged because npm has ${latest}.`);
    return;
  }
  const script = files.find((file) => file.name === 'stash-pay.umd.global.js');
  const aliasName = `stash-pay/v${major}/${script.name}`;
  const alias = await storage.read(aliasName);
  if (alias) {
    const currentVersion = bundleVersion(alias.bytes);
    if (currentVersion.split('.')[0] !== major) throw new Error(`Unexpected version ${currentVersion} at v${major}.`);
    if (latestStable([version, currentVersion], major) !== version) {
      console.log(`Published ${version}; v${major} stays at newer stored release ${currentVersion}.`);
      return;
    }
  }
  // Publish the checked script first. A concurrent replacement must fail rather
  // than let this run overwrite a version it never inspected.
  await storage.upload(aliasName, script, false, alias?.generation ?? '0');
  for (const file of files.filter((file) => file !== script)) {
    await storage.upload(`stash-pay/v${major}/${file.name}`, file, false);
  }
  console.log(`Published ${BASE_URL}/${version}/stash-pay.umd.global.js and updated v${major}.`);
}

async function main() {
  const { values } = parseArgs({ options: { version: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } } });
  const files = await loadPackage(values.version ?? '');
  for (const file of files) console.log(`${BASE_URL}/${values.version}/${file.name} (${file.bytes.length} bytes)`);
  if (values['dry-run']) {
    console.log('Dry run: verified npm integrity and browser bundle; no GCP credentials used or objects uploaded.');
    return;
  }
  const token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
  await publish(values.version, files, createStorage(token),
    async () => {
      const registry = await (await checked(await request(REGISTRY))).json();
      return Object.keys(registry.versions);
    },
    async (uploaded) => {
      for (const file of uploaded) {
        const served = await checked(await request(`${BASE_URL}/${values.version}/${file.name}`));
        if (served.headers.get('content-type')?.split(';')[0] !== file.contentType.split(';')[0]
          || !Buffer.from(await served.arrayBuffer()).equals(file.bytes)) {
          throw new Error(`Public CDN bytes or content type differ from npm: ${file.name}`);
        }
      }
      console.log('Verified all versioned files through the public CDN before alias promotion.');
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
