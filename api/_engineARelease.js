import { readFile, readdir } from 'node:fs/promises';
import { join, dirname, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const FN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RELEASE_ID = 'ea-20261206-1';
const RELEASE_DIR = `release/engine_a/${RELEASE_ID}/`;
const MANIFEST_PATH = RELEASE_DIR + 'MANIFEST.json';
const INDEX_PATH = RELEASE_DIR + 'INDEX.json';
const PINS_PATH = RELEASE_DIR + 'PINS.json';
const CANDIDATE_SHA256 = '45cb9039470a055387a57ed08e06db63c511daf2d40aff5ecd75e836c10205fa';
// sha256 of the canonical JSON array of the 422 release-relative releaseFiles keys of the pinned candidate,
// sorted in UTF-8 byte order. The required path set is fixed by the release, never by the manifest.
const RELEASE_PATHS_SHA256 = 'e5c22d0051d879ee1c6c6d0ee22a379edd5a09d24e4093cd7f83d15bdfb66e1c';
const BUILD_INPUT_KEYS = ['files', 'handler', 'packaging', 'runtime', 'vercelCliVersion'];
const BUILD_INPUT_FILES = ['.vercel/project.json', 'package-lock.json', 'package.json', 'vercel.json'];
const MANIFEST_KEYS = [
  'schema', 'releaseId', 'coreHash', 'publisherInventoryDigest', 'candidateSha256',
  'publisherFiles', 'releaseBuildFiles', 'releaseFiles', 'deployedFiles', 'buildInputs',
  'inventorySha256',
];

let releasePromise;

function releaseError(code, reason) {
  const error = new Error(code);
  error.name = 'EngineAReleaseError';
  error.code = code;
  if (code === 'ADMISSION_UNAVAILABLE') error.status = 503;
  Object.defineProperty(error, 'reason', { value: reason });
  return error;
}

function requirePin(condition, reason) {
  if (!condition) throw releaseError('PIN_MISMATCH', reason);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isRecord = (value) => value !== null && typeof value === 'object'
  && Object.getPrototypeOf(value) === Object.prototype;
const compareUtf8 = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function isNormalizedPath(path) {
  return typeof path === 'string' && !path.includes('\\') && !path.includes('\0')
    && path.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isRecord(value)) {
    const keys = Object.keys(value).sort(compareUtf8);
    return '{' + keys.map((key) => canonicalJson(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  requirePin(typeof value !== 'number' || Number.isSafeInteger(value), 'Non-canonical JSON number');
  requirePin(typeof value !== 'string' || !/[\uD800-\uDFFF]/u.test(value), 'Non-canonical JSON string');
  return JSON.stringify(value);
}

function parseJson(bytes, path) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw releaseError('PIN_MISMATCH', `Invalid JSON in ${path}`);
  }
}

function validateManifest(bytes) {
  const manifest = parseJson(bytes, MANIFEST_PATH);
  let canonical;
  try {
    canonical = canonicalJson(manifest);
  } catch (error) {
    if (error.name === 'EngineAReleaseError') throw error;
    throw releaseError('PIN_MISMATCH', 'Manifest canonical encoding failed');
  }
  requirePin(bytes.equals(Buffer.from(canonical, 'utf8')), 'Manifest bytes are not canonical');
  requirePin(isRecord(manifest) && Object.keys(manifest).length === MANIFEST_KEYS.length
    && MANIFEST_KEYS.every((key) => Object.hasOwn(manifest, key)), 'Manifest fields differ from schema');
  requirePin(manifest.schema === 'engineAReleaseManifestV1', 'Invalid manifest schema');
  requirePin(typeof manifest.releaseId === 'string' && manifest.releaseId.length > 0, 'Invalid manifest releaseId');
  for (const field of ['coreHash', 'publisherInventoryDigest', 'candidateSha256', 'inventorySha256']) {
    requirePin(isDigest(manifest[field]), `Invalid manifest ${field}`);
  }

  requirePin(Array.isArray(manifest.publisherFiles), 'Invalid publisherFiles inventory');
  const publisherPaths = new Set();
  const publisherLogicalPaths = new Set();
  for (const row of manifest.publisherFiles) {
    requirePin(isRecord(row) && Object.keys(row).length === 4
      && (row.profile === 'server' || row.profile === 'mobile')
      && isNormalizedPath(row.path) && isNormalizedPath(row.logical)
      && isDigest(row.sha256), 'Invalid publisherFiles record');
    const pathKey = row.profile + '/' + row.path;
    const logicalKey = row.profile + '/' + row.logical;
    requirePin(!publisherPaths.has(pathKey) && !publisherLogicalPaths.has(logicalKey),
      'Duplicate path in publisherFiles');
    requirePin(row.profile !== 'server' || row.path !== MANIFEST_PATH, 'Manifest lists itself in publisherFiles');
    publisherPaths.add(pathKey);
    publisherLogicalPaths.add(logicalKey);
  }
  for (const section of ['releaseBuildFiles', 'releaseFiles', 'deployedFiles']) {
    requirePin(isRecord(manifest[section]), `Invalid ${section} inventory`);
    for (const [path, digest] of Object.entries(manifest[section])) {
      requirePin(isNormalizedPath(path) && isDigest(digest), `Invalid ${section} record`);
    }
  }
  requirePin(!Object.hasOwn(manifest.releaseBuildFiles, MANIFEST_PATH)
    && !Object.hasOwn(manifest.releaseFiles, 'MANIFEST.json')
    && !Object.hasOwn(manifest.deployedFiles, MANIFEST_PATH), 'Manifest lists itself');
  validateBuildInputs(manifest.buildInputs, manifest.deployedFiles);

  if (manifest.releaseId !== RELEASE_ID) {
    throw releaseError('RELEASE_MISMATCH', 'Manifest releaseId differs from the reader releaseId');
  }
  // Identity is classified before the candidate pin: another release carries another candidate.
  requirePin(manifest.candidateSha256 === CANDIDATE_SHA256, 'Candidate digest differs from pinned release');
  return manifest;
}

function hasExactKeys(value, keys) {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

// C2.2 buildInputs shape (this reader fixes it; the C3 finalizer must emit exactly this shape). The recorded values
// are bound to the real build by C3 and C7; at load time the reader checks the structure and the packaging rule.
function validateBuildInputs(buildInputs, deployedFiles) {
  requirePin(hasExactKeys(buildInputs, BUILD_INPUT_KEYS), 'Invalid buildInputs fields');
  requirePin(hasExactKeys(buildInputs.files, BUILD_INPUT_FILES)
    && BUILD_INPUT_FILES.every((name) => isDigest(buildInputs.files[name])), 'Invalid buildInputs files');
  requirePin(typeof buildInputs.vercelCliVersion === 'string' && /\S/.test(buildInputs.vercelCliVersion),
    'Invalid buildInputs vercelCliVersion');
  requirePin(typeof buildInputs.runtime === 'string' && /\S/.test(buildInputs.runtime), 'Invalid buildInputs runtime');
  requirePin(isNormalizedPath(buildInputs.handler) && Object.hasOwn(deployedFiles, buildInputs.handler),
    'Invalid buildInputs handler');
  const { packaging } = buildInputs;
  requirePin(isRecord(packaging) && Object.hasOwn(packaging, '.vc-config.json'), 'Invalid buildInputs packaging');
  for (const [path, digest] of Object.entries(packaging)) {
    requirePin(isNormalizedPath(path) && isDigest(digest), 'Invalid buildInputs packaging record');
    requirePin(!Object.hasOwn(deployedFiles, path), `Packaging metadata listed in deployedFiles: ${path}`);
  }
}

async function readPath(path) {
  try {
    return await readFile(join(FN_ROOT, path));
  } catch (error) {
    throw releaseError('ADMISSION_UNAVAILABLE', `Cannot read ${path} (${error.code})`);
  }
}

async function listDirectory(directory) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw releaseError('ADMISSION_UNAVAILABLE', `Cannot list ${relative(FN_ROOT, directory)} (${error.code})`);
  }
}

async function readManifest() {
  // Refuse symlinks and FIFOs on the manifest path before reading it.
  const components = MANIFEST_PATH.split('/');
  const name = components.pop();
  let directory = FN_ROOT;
  for (const component of components) {
    const entries = await listDirectory(directory);
    const entry = entries.find(({ name }) => name === component);
    if (!entry) throw releaseError('ADMISSION_UNAVAILABLE', 'Manifest is missing');
    directory = join(directory, component);
    requirePin(entry.isDirectory(), `Manifest parent is not a directory: ${relative(FN_ROOT, directory)}`);
  }
  const entries = await listDirectory(directory);
  const entry = entries.find((item) => item.name === name);
  if (!entry) throw releaseError('ADMISSION_UNAVAILABLE', 'Manifest is missing');
  requirePin(entry.isFile(), 'Manifest is not a regular file');
  return readPath(MANIFEST_PATH);
}

// Step 2a: enumerate the runtime paths without opening any file.
async function enumerate(directory, paths) {
  for (const entry of await listDirectory(directory)) {
    const location = join(directory, entry.name);
    const path = relative(FN_ROOT, location).split(sep).join('/');
    if (entry.isDirectory()) {
      await enumerate(location, paths);
    } else {
      requirePin(entry.isFile(), `Non-regular path in function root: ${path}`);
      requirePin(!paths.has(path), `Duplicate path in function root: ${path}`);
      paths.add(path);
    }
  }
}

// Step 2b: the observed path set must equal deployedFiles (plus the manifest) before any covered file is read.
function verifyPathSet(paths, deployedFiles) {
  requirePin(paths.has(MANIFEST_PATH), 'Manifest disappeared during function root walk');
  requirePin(paths.size - 1 === Object.keys(deployedFiles).length
    && Object.keys(deployedFiles).every((path) => paths.has(path)), 'Deployed path set differs from manifest');
}

// Step 2c: hash every listed file; keep artifact bytes only for the verified cache.
async function hashDeployedFiles(paths, deployedFiles, manifestSha256, artifacts) {
  const observed = new Map();
  for (const path of paths) {
    const bytes = await readPath(path);
    const digest = sha256(bytes);
    if (path === MANIFEST_PATH) {
      requirePin(digest === manifestSha256, 'Manifest changed during function root walk');
      continue;
    }
    requirePin(deployedFiles[path] === digest, `Deployed file missing from inventory or digest differs: ${path}`);
    observed.set(path, digest);
    if (path.startsWith(RELEASE_DIR + 'artifacts/')) artifacts.set(path, bytes);
  }
  return observed;
}

function inventoryDigest(manifest, observed) {
  const rows = manifest.publisherFiles.map(({ profile, path, sha256: digest }) =>
    ['publisherFiles', profile, path, digest]);
  for (const [section, root, entries] of [
    ['releaseBuildFiles', 'server', Object.entries(manifest.releaseBuildFiles)],
    ['releaseFiles', 'release', Object.entries(manifest.releaseFiles)],
    ['deployedFiles', 'fn', observed],
  ]) {
    for (const [path, digest] of entries) rows.push([section, root, path, digest]);
  }
  rows.sort((a, b) => compareUtf8(a[0], b[0]) || compareUtf8(a[1], b[1]) || compareUtf8(a[2], b[2]));
  return sha256(canonicalJson(rows));
}

function verifyRequiredFiles(manifest, observed) {
  const { releaseFiles, releaseBuildFiles, publisherFiles } = manifest;
  const requiredPaths = new Set([INDEX_PATH, PINS_PATH]);
  for (const name of Object.keys(releaseFiles)) requiredPaths.add(RELEASE_DIR + name);
  for (const path of requiredPaths) {
    const name = path.slice(RELEASE_DIR.length);
    requirePin(Object.hasOwn(releaseFiles, name) && observed.get(path) === releaseFiles[name],
      `Required release path missing or digest differs: ${path}`);
  }
  requirePin(sha256(canonicalJson(Object.keys(releaseFiles).sort(compareUtf8))) === RELEASE_PATHS_SHA256,
    'Release path set differs from pinned release');
  for (const [path, digest] of Object.entries(releaseBuildFiles)) {
    requirePin(!observed.has(path) || observed.get(path) === digest, `releaseBuildFiles overlap differs: ${path}`);
  }
  for (const { profile, path, sha256: digest } of publisherFiles) {
    requirePin(profile !== 'server' || !observed.has(path) || observed.get(path) === digest,
      `publisherFiles overlap differs: ${path}`);
  }
}

async function readVerifiedJson(path, observed) {
  const bytes = await readPath(path);
  requirePin(sha256(bytes) === observed.get(path), `Verified JSON changed during release load: ${path}`);
  return parseJson(bytes, path);
}

async function readVerifiedIndex(manifest, observed) {
  const index = await readVerifiedJson(INDEX_PATH, observed);
  requirePin(isRecord(index) && index.releaseId === manifest.releaseId && index.coreHash === manifest.coreHash,
    'INDEX identity differs from manifest');
  requirePin(isRecord(index.entries) && Object.keys(index.entries).length === 420, 'Invalid INDEX entry count');

  const verifiedIndex = new Map();
  const expectedFiles = new Set(['INDEX.json', 'PINS.json']);
  const { releaseFiles } = manifest;
  for (const [id, entry] of Object.entries(index.entries)) {
    requirePin(isRecord(entry) && isDigest(entry.weekSha256) && isDigest(entry.payloadSha256)
      && entry.file === 'artifacts/' + entry.weekSha256
      && Object.hasOwn(releaseFiles, entry.file) && releaseFiles[entry.file] === entry.weekSha256,
      `Invalid INDEX entry: ${id}`);
    requirePin(!expectedFiles.has(entry.file), `Duplicate INDEX artifact: ${entry.file}`);
    expectedFiles.add(entry.file);
    verifiedIndex.set(id, Object.freeze({ ...entry }));
  }
  requirePin(Object.keys(releaseFiles).length === expectedFiles.size, 'Release file count differs from INDEX');
  const pins = await readVerifiedJson(PINS_PATH, observed);
  requirePin(isRecord(pins) && Object.keys(pins).length === 422, 'Invalid PINS key count');
  return verifiedIndex;
}

function verifiedRelease(manifestSha256, verifiedIndex, artifacts) {
  function readArtifact(entry) {
    if (typeof entry?.file !== 'string') return undefined;
    const bytes = artifacts.get(RELEASE_DIR + entry.file);
    if (!bytes) return undefined;
    const copy = Buffer.alloc(bytes.length);
    bytes.copy(copy);
    return copy;
  }
  return Object.freeze({ releaseId: RELEASE_ID, manifestSha256, verifiedIndex, readArtifact });
}

async function readRelease() {
  const manifestBytes = await readManifest();
  const manifestSha256 = sha256(manifestBytes);
  const manifest = validateManifest(manifestBytes);

  const paths = new Set();
  const artifacts = new Map();
  try {
    await enumerate(FN_ROOT, paths);
    verifyPathSet(paths, manifest.deployedFiles);
    const observed = await hashDeployedFiles(paths, manifest.deployedFiles, manifestSha256, artifacts);
    requirePin(inventoryDigest(manifest, observed) === manifest.inventorySha256, 'Inventory digest differs from manifest');
    verifyRequiredFiles(manifest, observed);
    const verifiedIndex = await readVerifiedIndex(manifest, observed);
    return verifiedRelease(manifestSha256, verifiedIndex, artifacts);
  } catch (error) {
    artifacts.clear();
    throw error;
  }
}

export function loadEngineARelease() {
  releasePromise ??= readRelease();
  return releasePromise;
}
