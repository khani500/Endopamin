import { createHash } from 'node:crypto';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const RELEASE_ID = 'ea-20261206-1';
const RELEASE = `release/engine_a/${RELEASE_ID}`;
const MANIFEST = RELEASE + '/MANIFEST.json';
const INDEX = RELEASE + '/INDEX.json';
const PINS = RELEASE + '/PINS.json';
const READER = 'api/_engineARelease.js';
const HANDLER = 'api/engine-plan.js';
const SERVING = 'core/lib/plan/artifactServingV1.js';
const DEPENDENCY = 'node_modules/fixture-dep/index.js';
const BAD_DIGEST = '0'.repeat(64);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fromRepo = (path) => readFile(join(REPO, path));
const fromFixture = (root, path) => readFile(join(root, path));
const byteKey = (value) => Buffer.from(value, 'utf8').toString('hex');

// A Function-constructed import() has no dynamic import callback under Vitest; use a plain file URL import.
const importFile = (url) => import(/* @vite-ignore */ url);

function encodeJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('Unsafe fixture number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(encodeJson).join(',')}]`;
  const fields = Object.entries(value).map(([key, item]) => [byteKey(key), JSON.stringify(key) + ':' + encodeJson(item)]);
  fields.sort(([a], [b]) => a < b ? -1 : Number(a > b));
  return `{${fields.map(([, field]) => field).join(',')}}`;
}

function aggregate(manifest) {
  const records = manifest.publisherFiles.map(({ profile, path, sha256 }) => ['publisherFiles', profile, path, sha256]);
  for (const [field, root] of [['releaseBuildFiles', 'server'], ['releaseFiles', 'release'], ['deployedFiles', 'fn']]) {
    for (const [path, digest] of Object.entries(manifest[field])) records.push([field, root, path, digest]);
  }
  const keyed = records.map((row) => [byteKey(row.slice(0, 3).join('\0')), row]);
  keyed.sort(([a], [b]) => a < b ? -1 : Number(a > b));
  return sha256(encodeJson(keyed.map(([, row]) => row)));
}

async function writeFixture(root, path, bytes) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes, { flag: 'wx' });
}

async function replaceFixture(root, path, bytes) {
  const file = join(root, path);
  const replacement = file + '.replacement';
  await writeFile(replacement, bytes, { flag: 'wx' });
  await rename(replacement, file);
}

async function deployedDigests(root, prefix = '') {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files = {};
  for (const entry of entries) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(files, await deployedDigests(root, path + '/'));
    else {
      if (!entry.isFile()) throw new Error('Invalid base fixture path ' + path);
      files[path] = sha256(await fromFixture(root, path));
    }
  }
  return files;
}

async function makeBase(root) {
  const candidateBytes = await fromRepo(RELEASE + '/MANIFEST_CANDIDATE.json');
  const candidate = JSON.parse(candidateBytes);
  for (const path of [READER, SERVING, ...Object.keys(candidate.releaseFiles).map((file) => RELEASE + '/' + file)]) {
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(REPO, path), destination);
  }
  expect(sha256(await fromFixture(root, READER))).toBe(sha256(await fromRepo(READER)));
  await writeFixture(root, 'package.json', '{"type":"module"}\n');
  await writeFixture(root, DEPENDENCY, 'export const fixture = true;\n');
  await writeFixture(root, HANDLER, `export async function admit(loadRelease, db) {
  const release = await loadRelease();
  await db.rpc(release.releaseId);
  return release;
}
`);

  const manifest = {
    schema: 'engineAReleaseManifestV1',
    releaseId: candidate.releaseId,
    coreHash: candidate.coreHash,
    publisherInventoryDigest: candidate.publisherInventoryDigest,
    candidateSha256: sha256(candidateBytes),
    publisherFiles: candidate.publisherFiles,
    releaseBuildFiles: candidate.servingFiles,
    releaseFiles: candidate.releaseFiles,
    deployedFiles: await deployedDigests(root),
    buildInputs: {
      files: {
        '.vercel/project.json': 'a'.repeat(64), 'package-lock.json': 'b'.repeat(64),
        'package.json': 'c'.repeat(64), 'vercel.json': 'd'.repeat(64),
      },
      handler: HANDLER,
      // Packaging keys also exercise UTF-8 byte-order sorting (integer-like and supplementary-plane keys).
      packaging: {
        '.vc-config.json': 'e'.repeat(64), 2: 'f'.repeat(64), 10: '1'.repeat(64),
        '\u{10000}': '2'.repeat(64), '\uE000': '3'.repeat(64),
      },
      runtime: 'nodejs22.x',
      vercelCliVersion: '50.1.0',
    },
  };
  manifest.inventorySha256 = aggregate(manifest);
  await writeFixture(root, MANIFEST, encodeJson(manifest));
  return manifest;
}

async function readJson(root, path) {
  return JSON.parse(await fromFixture(root, path));
}

async function importReader(root) {
  const { loadEngineARelease } = await importFile(pathToFileURL(join(root, READER)).href);
  return loadEngineARelease;
}

async function admitFixture(root, db) {
  const load = await importReader(root);
  const { admit } = await importFile(pathToFileURL(join(root, HANDLER)).href);
  return admit(load, db);
}

async function expectRefusal(root, code = 'PIN_MISMATCH', reason) {
  const db = { rpc: vi.fn() };
  const error = await admitFixture(root, db).catch((failure) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe('EngineAReleaseError');
  expect(error.code).toBe(code);
  expect(error.reason).toEqual(reason ?? expect.stringMatching(/\S/));
  if (code === 'ADMISSION_UNAVAILABLE') expect(error.status).toBe(503);
  else expect(Object.hasOwn(error, 'status')).toBe(false);
  expect(db.rpc).not.toHaveBeenCalled();
}

async function flipByte(root, path) {
  const bytes = await fromFixture(root, path);
  const offset = bytes.length - 1;
  bytes[offset] = bytes[offset] === 0x20 ? 0x09 : 0x20;
  await replaceFixture(root, path, bytes);
}

async function putManifest(root, manifest) {
  manifest.inventorySha256 = aggregate(manifest);
  await replaceFixture(root, MANIFEST, encodeJson(manifest));
}

async function editIndex(root, manifest, edit) {
  const index = await readJson(root, INDEX);
  edit(index);
  const bytes = JSON.stringify(index);
  const digest = sha256(bytes);
  await replaceFixture(root, INDEX, bytes);
  manifest.deployedFiles[INDEX] = digest;
  manifest.releaseFiles['INDEX.json'] = digest;
  await putManifest(root, manifest);
}

describe('Engine A release reader', () => {
  let base;
  let baseManifest;
  let entries;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'ea-base-'));
    try {
      baseManifest = await makeBase(base);
      entries = Object.entries((await readJson(base, INDEX)).entries);
    } catch (error) {
      await rm(base, { recursive: true, force: true });
      throw error;
    }
  }, 30_000);

  afterAll(async () => {
    if (base) await rm(base, { recursive: true, force: true });
  });

  async function withRoot(fn) {
    const root = await mkdtemp(join(tmpdir(), 'ea-'));
    try {
      for (const path of [...Object.keys(baseManifest.deployedFiles), MANIFEST]) {
        const destination = join(root, path);
        await mkdir(dirname(destination), { recursive: true });
        await link(join(base, path), destination);
      }
      await fn(root, structuredClone(baseManifest));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test('verifies all 420 artifact buffers and reuses the frozen result after a file changes', async () => {
    await withRoot(async (root) => {
      const load = await importReader(root);
      expect(load).toHaveLength(0);
      const db = { rpc: vi.fn() };
      const release = await admitFixture(root, db);
      expect(db.rpc).toHaveBeenCalledTimes(1);
      expect(db.rpc).toHaveBeenCalledWith(RELEASE_ID);
      expect(Object.isFrozen(release)).toBe(true);
      expect(Object.keys(release).sort()).toEqual(['manifestSha256', 'readArtifact', 'releaseId', 'verifiedIndex']);
      expect(release.releaseId).toBe(RELEASE_ID);
      expect(release.manifestSha256).toBe(sha256(await fromFixture(root, MANIFEST)));
      expect(release.verifiedIndex).toBeInstanceOf(Map);
      expect(release.verifiedIndex.size).toBe(420);
      expect(entries).toHaveLength(420);
      for (const [id, original] of entries) {
        const entry = release.verifiedIndex.get(id);
        expect(entry).toEqual(original);
        expect(Object.isFrozen(entry)).toBe(true);
        const bytes = release.readArtifact(entry);
        expect(Buffer.isBuffer(bytes)).toBe(true);
        expect(sha256(bytes)).toBe(entry.weekSha256);
      }

      const entry = release.verifiedIndex.get(entries[0][0]);
      const copy = release.readArtifact(entry);
      copy[0] ^= 1;
      expect(sha256(copy)).not.toBe(entry.weekSha256);
      expect(sha256(release.readArtifact(entry))).toBe(entry.weekSha256);
      expect(release.readArtifact({ file: 'artifacts/unknown' })).toBeUndefined();
      expect(release.readArtifact({ file: 'INDEX.json' })).toBeUndefined();

      const promise = load();
      await flipByte(root, RELEASE + '/' + entry.file);
      expect(load()).toBe(promise);
      expect(await promise).toBe(release);
      expect(sha256(release.readArtifact(entry))).toBe(entry.weekSha256);
    });
  }, 15_000);

  test.each([
    ['INDEX', () => INDEX],
    ['PINS', () => PINS],
    ['first artifact', () => RELEASE + '/' + entries[0][1].file],
    ['second artifact', () => RELEASE + '/' + entries[1][1].file],
    ['reader', () => READER],
    ['node_modules dependency', () => DEPENDENCY],
  ])('rejects a changed byte in the %s', async (_label, getPath) => {
    await withRoot(async (root) => {
      const path = getPath();
      await flipByte(root, path);
      await expectRefusal(root, 'PIN_MISMATCH', `Deployed file missing from inventory or digest differs: ${path}`);
    });
  });

  test('rejects an extra file', async () => {
    await withRoot(async (root) => {
      await writeFixture(root, 'extra.js', 'export {};\n');
      await expectRefusal(root, 'PIN_MISMATCH', 'Deployed path set differs from manifest');
    });
  });

  test('rejects a listed-but-absent file', async () => {
    await withRoot(async (root) => {
      await rm(join(root, DEPENDENCY));
      await expectRefusal(root);
    });
  });

  test('rejects a canonical manifest with candidate:true', async () => {
    await withRoot(async (root, manifest) => {
      manifest.candidate = true;
      await putManifest(root, manifest);
      await expectRefusal(root);
    });
  });

  test('rejects a missing manifest field', async () => {
    await withRoot(async (root, manifest) => {
      delete manifest.buildInputs;
      await putManifest(root, manifest);
      await expectRefusal(root);
    });
  });

  test.each([false, true])('classifies a canonical manifest for a different release (other candidate: %s)', async (otherCandidate) => {
    await withRoot(async (root, manifest) => {
      manifest.releaseId = 'ea-20261206-2';
      if (otherCandidate) manifest.candidateSha256 = BAD_DIGEST;
      await putManifest(root, manifest);
      await expectRefusal(root, 'RELEASE_MISMATCH');
    });
  });

  test.each(['releaseId', 'coreHash'])('rejects an INDEX with the wrong %s even when all digests match', async (field) => {
    await withRoot(async (root, manifest) => {
      await editIndex(root, manifest, (index) => {
        index[field] = field === 'releaseId' ? 'ea-20261206-2' : BAD_DIGEST;
      });
      await expectRefusal(root, 'PIN_MISMATCH', 'INDEX identity differs from manifest');
    });
  });

  test('classifies a missing manifest and memoizes the original failure after it is restored', async () => {
    await withRoot(async (root) => {
      const bytes = await fromFixture(root, MANIFEST);
      await rm(join(root, MANIFEST));
      await expectRefusal(root, 'ADMISSION_UNAVAILABLE');
      const load = await importReader(root);
      const promise = load();
      await writeFixture(root, MANIFEST, bytes);
      expect(load()).toBe(promise);
      await expectRefusal(root, 'ADMISSION_UNAVAILABLE');
    });
  });

  test('rejects a changed inventorySha256 with all deployed files intact', async () => {
    await withRoot(async (root, manifest) => {
      manifest.inventorySha256 = BAD_DIGEST;
      await replaceFixture(root, MANIFEST, encodeJson(manifest));
      await expectRefusal(root, 'PIN_MISMATCH', 'Inventory digest differs from manifest');
    });
  });

  test('rejects a different candidate digest', async () => {
    await withRoot(async (root, manifest) => {
      manifest.candidateSha256 = BAD_DIGEST;
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', 'Candidate digest differs from pinned release');
    });
  });

  test('rejects a required INDEX omitted from the deployed inventory and root', async () => {
    await withRoot(async (root, manifest) => {
      await rm(join(root, INDEX));
      delete manifest.deployedFiles[INDEX];
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', `Required release path missing or digest differs: ${INDEX}`);
    });
  });

  test.each(['another id digest', 'no artifacts/ prefix'])('rejects an INDEX file with %s', async (variant) => {
    await withRoot(async (root, manifest) => {
      const [[id, entry], [, other]] = entries;
      await editIndex(root, manifest, (index) => {
        index.entries[id].file = variant === 'another id digest' ? other.file : entry.weekSha256;
      });
      await expectRefusal(root, 'PIN_MISMATCH', `Invalid INDEX entry: ${id}`);
    });
  });

  test.each(['PINS.json', 'one artifact'])('rejects a consistent omission of %s', async (variant) => {
    await withRoot(async (root, manifest) => {
      const file = variant === 'PINS.json' ? variant : entries[0][1].file;
      const path = RELEASE + '/' + file;
      await rm(join(root, path));
      delete manifest.deployedFiles[path];
      delete manifest.releaseFiles[file];
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', variant === 'PINS.json'
        ? `Required release path missing or digest differs: ${path}`
        : 'Release path set differs from pinned release');
    });
  });

  test('rejects a PINS object with a wrong key count even after updating the digests', async () => {
    await withRoot(async (root, manifest) => {
      const pins = await readJson(root, PINS);
      delete pins[Object.keys(pins)[0]];
      const bytes = JSON.stringify(pins);
      const digest = sha256(bytes);
      await replaceFixture(root, PINS, bytes);
      manifest.deployedFiles[PINS] = digest;
      manifest.releaseFiles['PINS.json'] = digest;
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', 'Invalid PINS key count');
    });
  });

  test('rejects an in-root file symlink even when the target would satisfy the digest', async () => {
    await withRoot(async (root, manifest) => {
      const location = join(root, DEPENDENCY);
      const target = join(root, HANDLER);
      await rm(location);
      await symlink(target, location, 'file');
      manifest.deployedFiles[DEPENDENCY] = manifest.deployedFiles[HANDLER];
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', `Non-regular path in function root: ${DEPENDENCY}`);
    });
  });

  test('rejects a symlink to an empty in-root directory', async () => {
    await withRoot(async (root) => {
      const target = join(root, 'empty');
      await mkdir(target);
      await symlink(target, join(root, 'dir-link'), 'dir');
      await expectRefusal(root, 'PIN_MISMATCH', 'Non-regular path in function root: dir-link');
    });
  });

  test('rejects a non-regular socket', async () => {
    await withRoot(async (root) => {
      const server = createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(join(root, 'socket'), resolve);
      });
      try {
        await expectRefusal(root, 'PIN_MISMATCH', 'Non-regular path in function root: socket');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  test('rejects a manifest symlink before opening its target', async () => {
    await withRoot(async (root) => {
      const target = join(root, 'manifest-copy');
      await rename(join(root, MANIFEST), target);
      await symlink(target, join(root, MANIFEST), 'file');
      await expectRefusal(root, 'PIN_MISMATCH', 'Manifest is not a regular file');
    });
  });

  test.each([
    ['whitespace', (canonical) => canonical + '\n'],
    ['unsorted keys', (_canonical, manifest) => JSON.stringify(manifest)],
    ['non-integer', (canonical) => canonical.replace('"50.1.0"', '1.5')],
    ['unsafe integer', (canonical) => canonical.replace('"50.1.0"', '9007199254740992')],
    ['duplicate key', (canonical) => canonical.replace('"runtime":"nodejs22.x"', '"runtime":"nodejs22.x","runtime":"nodejs22.x"')],
  ])('rejects a manifest with %s', async (_label, change) => {
    await withRoot(async (root, manifest) => {
      const canonical = encodeJson(manifest);
      const noncanonical = change(canonical, manifest);
      expect(noncanonical).not.toBe(canonical);
      await replaceFixture(root, MANIFEST, noncanonical);
      await expectRefusal(root);
    });
  });

  test.each(['/absolute', 'up/../path', 'dot/./path', 'empty//segment', 'trailing/', 'back\\\\slash', ''])(
    'rejects the malformed manifest path %j',
    async (path) => {
      await withRoot(async (root, manifest) => {
        manifest.releaseBuildFiles[path] = BAD_DIGEST;
        await putManifest(root, manifest);
        await expectRefusal(root, 'PIN_MISMATCH', 'Invalid releaseBuildFiles record');
      });
    },
  );

  test('rejects a repeated publisher path', async () => {
    await withRoot(async (root, manifest) => {
      manifest.publisherFiles.push({ ...manifest.publisherFiles[0] });
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', 'Duplicate path in publisherFiles');
    });
  });

  test('rejects a releaseBuildFiles overlap with a different digest', async () => {
    await withRoot(async (root, manifest) => {
      manifest.releaseBuildFiles[SERVING] = BAD_DIGEST;
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', `releaseBuildFiles overlap differs: ${SERVING}`);
    });
  });

  // B1: the path set is established before any covered file is opened. Unreadable extra files prove the order:
  // reading them would raise EACCES (ADMISSION_UNAVAILABLE) instead of the expected PIN_MISMATCH.
  test.each([['root', 'extra.js'], ['release artifact', RELEASE + '/artifacts/extra']])(
    'rejects an unreadable extra %s file without opening it',
    async (_label, path) => {
      await withRoot(async (root) => {
        await writeFixture(root, path, 'x');
        await chmod(join(root, path), 0o000);
        await expectRefusal(root, 'PIN_MISMATCH', 'Deployed path set differs from manifest');
      });
    },
  );

  test('classifies a read error on a listed file as ADMISSION_UNAVAILABLE', async () => {
    await withRoot(async (root) => {
      // Replace first so the hardlinked base inode keeps its mode.
      await replaceFixture(root, DEPENDENCY, await fromFixture(root, DEPENDENCY));
      await chmod(join(root, DEPENDENCY), 0o000);
      await expectRefusal(root, 'ADMISSION_UNAVAILABLE');
    });
  });

  // B2: an artifact substituted consistently (file, INDEX entry, both inventories, aggregate) changes the
  // release path set, which is pinned by the reader and not taken from the manifest.
  test.each([0, 1])('rejects a consistent substitution of required artifact %i', async (position) => {
    await withRoot(async (root, manifest) => {
      const [id, entry] = entries[position];
      const oldPath = RELEASE + '/' + entry.file;
      const bytes = Buffer.concat([await fromFixture(root, oldPath), Buffer.from(' ')]);
      const digest = sha256(bytes);
      const file = 'artifacts/' + digest;
      await rm(join(root, oldPath));
      await writeFixture(root, RELEASE + '/' + file, bytes);
      delete manifest.deployedFiles[oldPath];
      delete manifest.releaseFiles[entry.file];
      manifest.deployedFiles[RELEASE + '/' + file] = digest;
      manifest.releaseFiles[file] = digest;
      await editIndex(root, manifest, (index) => {
        index.entries[id].file = file;
        index.entries[id].weekSha256 = digest;
      });
      await expectRefusal(root, 'PIN_MISMATCH', 'Release path set differs from pinned release');
    });
  });

  // B3: buildInputs structure and the packaging rule are checked at manifest validation.
  test.each([
    ['empty buildInputs', 'Invalid buildInputs fields', (m) => { m.buildInputs = {}; }],
    ['malformed input digest', 'Invalid buildInputs files', (m) => { m.buildInputs.files['package.json'] = 'zz'; }],
    ['missing handler', 'Invalid buildInputs fields', (m) => { delete m.buildInputs.handler; }],
    ['missing runtime', 'Invalid buildInputs fields', (m) => { delete m.buildInputs.runtime; }],
    ['empty CLI version', 'Invalid buildInputs vercelCliVersion', (m) => { m.buildInputs.vercelCliVersion = ' '; }],
    ['handler not deployed', 'Invalid buildInputs handler', (m) => { m.buildInputs.handler = 'api/other.js'; }],
    ['no .vc-config.json record', 'Invalid buildInputs packaging', (m) => { delete m.buildInputs.packaging['.vc-config.json']; }],
    ['bad packaging path', 'Invalid buildInputs packaging record', (m) => { m.buildInputs.packaging['../x'] = BAD_DIGEST; }],
    ['packaging file also deployed', `Packaging metadata listed in deployedFiles: ${DEPENDENCY}`,
      (m) => { m.buildInputs.packaging[DEPENDENCY] = m.deployedFiles[DEPENDENCY]; }],
  ])('rejects buildInputs with %s', async (_label, reason, edit) => {
    await withRoot(async (root, manifest) => {
      edit(manifest);
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', reason);
    });
  });

  test('rejects a server publisher overlap with a different digest', async () => {
    await withRoot(async (root, manifest) => {
      const row = manifest.publisherFiles.find(({ profile, path }) => profile === 'server' && path === SERVING);
      row.sha256 = BAD_DIGEST;
      await putManifest(root, manifest);
      await expectRefusal(root, 'PIN_MISMATCH', `publisherFiles overlap differs: ${SERVING}`);
    });
  });
});

test('the reader has exactly the allowed import pairs and one export', async () => {
  const document = parse(await readFile(join(REPO, READER), 'utf8'), { sourceType: 'module' });
  const imports = document.program.body.filter((node) => node.type === 'ImportDeclaration');
  expect(imports).toHaveLength(4);
  const pairs = imports.flatMap(({ source, specifiers }) => specifiers.map((specifier) => {
    expect(specifier.type).toBe('ImportSpecifier');
    expect(specifier.local.name).toBe(specifier.imported.name);
    return `${source.value}:${specifier.imported.name}`;
  }));
  expect(pairs.sort()).toEqual([
    'node:crypto:createHash',
    'node:fs/promises:readFile', 'node:fs/promises:readdir',
    'node:path:dirname', 'node:path:join', 'node:path:relative', 'node:path:sep',
    'node:url:fileURLToPath',
  ]);

  const exports = document.program.body.filter(({ type }) => type.startsWith('Export'));
  expect(exports).toHaveLength(1);
  expect(exports[0]).toMatchObject({
    type: 'ExportNamedDeclaration',
    declaration: { type: 'FunctionDeclaration', id: { name: 'loadEngineARelease' }, params: [] },
    specifiers: [],
  });
});
