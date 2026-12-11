import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import { test } from 'vitest';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/engineAImportGraph/', import.meta.url));
const SOURCE_FILES = new Set(['', '.js', '.mjs', '.cjs', '.ts']);
const ENGINE_A_FILES = Object.freeze([
  'eligibilityRosterV1.js', 'eligibilityV1.js', 'engineServingV1.js', 'planDataMapperV2.js',
  'trainingCalendarV1.js', 'c6CalendarV1.js', 'c6EquipmentV1.js', 'c6PayloadV1.js',
  'c6PolicyDataV1.js', 'c6PrescriptionV1.js', 'c6ValidatorV1.js', 'c6WeekRulesV1.js',
  'artifactServingV1.js', 'engineWeekV3.js',
]);

function memberIs(node, object, member) {
  return ['MemberExpression', 'OptionalMemberExpression'].includes(node.type) && node.object.name === object
    && (node.computed ? node.property.value === member : node.property.name === member);
}

function dependencies(file) {
  const extension = path.extname(file);
  if (!SOURCE_FILES.has(extension)) return [];
  const plugins = extension === '.ts' || extension === '.tsx' ? ['typescript'] : [];
  if (extension !== '.ts') plugins.push('jsx');
  const document = parse(readFileSync(file, 'utf8'), {
    sourceFilename: file, sourceType: 'unambiguous', createImportExpressions: true, plugins,
  });
  const specifiers = [];
  const stack = [document];
  while (stack.length) {
    const node = stack.pop();
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source) specifiers.push(node.source.value);
    }
    let argument;
    let loader;
    if (node.type === 'ImportExpression') {
      argument = node.source;
      loader = 'import';
    } else if (node.type === 'TSImportEqualsDeclaration' && node.moduleReference.type === 'TSExternalModuleReference') {
      argument = node.moduleReference.expression;
      loader = 'require';
    } else if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      const { callee } = node;
      if (callee.type === 'Import') {
        loader = 'import';
        argument = node.arguments[0];
      }
      if (memberIs(callee, 'require', 'context')) {
        throw new Error('Unsupported require.context at ' + file + ':' + node.loc.start.line);
      }
      if ((callee.type === 'Identifier' && callee.name === 'require') || memberIs(callee, 'module', 'require')) {
        loader = 'require';
        if (node.arguments.length === 1) argument = node.arguments[0];
      }
    }
    if (loader) {
      if (argument?.type !== 'StringLiteral') {
        throw new Error('Non-literal ' + loader + ' at ' + file + ':' + node.loc.start.line);
      }
      specifiers.push(argument.value);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) stack.push(...value.filter((item) => item && typeof item.type === 'string'));
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  return specifiers;
}

const stat = (file) => statSync(file, { throwIfNoEntry: false });
const isLocal = (specifier) => /^\.{1,2}(?:\/|$)/.test(specifier) || path.isAbsolute(specifier) || specifier.startsWith('file:');

function within(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function installedPackage(file, specifier) {
  const name = /^(?:@[^/@:]+\/)?[^/@:#]+(?=\/|$)/.exec(specifier)?.[0];
  if (!name) return false;
  for (const directory of createRequire(file).resolve.paths(name) ?? []) {
    const packageDir = path.join(directory, name);
    if (!stat(path.join(packageDir, 'package.json'))?.isFile()) continue;
    if (realpathSync(packageDir) !== path.join(realpathSync(directory), name)) {
      throw new Error('Unsupported linked package ' + specifier + ' from ' + file);
    }
    return true;
  }
  return false;
}

function packageReader(fields, unsupported) {
  const cache = new Map();
  return (directory) => {
    if (cache.has(directory)) return cache.get(directory);
    const file = path.join(directory, 'package.json');
    let metadata;
    if (stat(file)?.isFile()) {
      metadata = JSON.parse(readFileSync(file, 'utf8'));
      for (const [field, value] of Object.entries(metadata)) {
        if (unsupported.includes(field) || (fields.includes(field) && typeof value !== 'string')) {
          throw new Error('Unsupported package.json ' + field + ' mapping at ' + file);
        }
      }
    }
    cache.set(directory, metadata);
    return metadata;
  };
}

function packageScope(root, file, readPackage) {
  for (let directory = path.dirname(file); within(root, directory); directory = path.dirname(directory)) {
    const metadata = readPackage(directory);
    if (metadata) return { metadata, directory };
    if (directory === root) break;
  }
}

const EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.json'];
const ENTRY_FIELDS = ['main', 'exports'];

function* filesUnder(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* filesUnder(file);
    else {
      assert.ok(!stat(file)?.isDirectory(), 'Unsupported Server API directory link: ' + file);
      yield file;
    }
  }
}

function resolveLocal(root, bases, from, readPackage) {
  const files = new Set();
  const pending = [...bases];
  const visited = new Set();
  while (pending.length) {
    const target = pending.pop();
    if (visited.has(target)) continue;
    visited.add(target);
    assert.ok(within(root, target), 'Server import leaves root: ' + target + ' from ' + from);
    const candidates = [target, ...EXTENSIONS.map((ext) => target + ext)];
    if (stat(target)?.isDirectory()) {
      const directory = realpathSync(target);
      assert.ok(within(root, directory), 'Server import leaves root: ' + target + ' from ' + from);
      candidates.push(...EXTENSIONS.map((ext) => path.join(target, 'index' + ext)));
      const metadata = readPackage(directory);
      for (const field of ENTRY_FIELDS) {
        if (metadata?.[field]) pending.push(...packageEntry(directory, field, metadata[field]));
      }
    }
    for (const candidate of candidates) {
      if (stat(candidate)?.isFile()) files.add(candidate);
    }
  }
  assert.ok(files.size > 0, 'Cannot resolve Server local import ' + bases.join(', ') + ' from ' + from);
  return files;
}

function packageEntry(directory, field, value) {
  if (field === 'main') return [path.resolve(directory, value)];
  assert.ok(value.startsWith('./'), 'Unsupported package.json exports target at ' + path.join(directory, 'package.json'));
  return [fileURLToPath(new URL(value, pathToFileURL(directory + path.sep)))];
}

function walkAllApiFiles(directory) {
  const root = realpathSync(directory);
  const banned = new Set(ENGINE_A_FILES.map((name) => path.join(root, 'core/lib/plan', name)));
  const readPackage = packageReader(ENTRY_FIELDS, ['imports', 'browser']);
  const pending = [];
  const visited = new Set();
  function enqueue(candidate, chain) {
    const file = realpathSync(candidate);
    for (const location of [candidate, file]) {
      assert.ok(within(root, location), 'Server import leaves root: ' + chain.join(' -> '));
      const plain = location.replace(/\.(?:mjs|cjs|ts|json)$/, '.js');
      assert.ok(!banned.has(plain), 'Forbidden Server import: ' + chain.join(' -> ') + ' -> ' + path.relative(root, location));
    }
    packageScope(root, candidate, readPackage);
    pending.push({ file, chain });
  }

  for (const file of filesUnder(path.join(root, 'api'))) enqueue(file, [path.relative(root, file)]);
  assert.ok(pending.length > 0, 'No Server API files found');
  while (pending.length) {
    const { file, chain } = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const scope = packageScope(root, file, readPackage);
    for (const specifier of dependencies(file)) {
      let bases;
      if (isLocal(specifier)) {
        // ESM resolves URL escapes, query and fragment. CommonJS uses the raw path.
        bases = [fileURLToPath(new URL(specifier, pathToFileURL(file)))];
        if (!specifier.startsWith('file:')) bases.push(path.resolve(path.dirname(file), specifier));
      } else if (scope?.metadata.exports && (specifier === scope.metadata.name || specifier.startsWith(scope.metadata.name + '/'))) {
        assert.equal(specifier, scope.metadata.name, 'Unresolved Server package exports alias ' + specifier + ' from ' + file);
        bases = packageEntry(scope.directory, 'exports', scope.metadata.exports);
      } else if (!isBuiltin(specifier)) {
        assert.ok(installedPackage(file, specifier), 'Unresolved Server local alias or package ' + specifier + ' from ' + file);
      }
      for (const candidate of bases ? resolveLocal(root, bases, file, readPackage) : []) {
        enqueue(candidate, [...chain, specifier]);
      }
    }
  }
}

test('every Server API file stays outside Engine A serving and validation', () => {
  walkAllApiFiles(ROOT);
});

test('the Server graph refuses an API file that reaches a forbidden module', () => {
  assert.throws(() => walkAllApiFiles(FIXTURE), /Forbidden Server import.*api\/entry\.js.*core\/lib\/plan\/artifactServingV1\.js/);
});

test('the Server graph checks the package main even when index.js is safe', () => {
  assert.throws(() => walkAllApiFiles(path.join(FIXTURE, 'main')),
    /Forbidden Server import.*api\/entry\.js.*bridge.*core\/lib\/plan\/artifactServingV1\.js/);
});

const STEP_FOUR_PAIRS = {
  'node:crypto': ['randomBytes'],
  '@supabase/supabase-js': ['createClient'],
  './_cors.js': ['applyCorsHeaders'],
  './_rateLimit.js': ['evaluateIpAbuseLimit', 'evaluateUserMinuteLimit'],
  './_minVersionRule.js': ['resolveStoreUrl'],
  './_sentry.js': ['reportError'],
  './_engineAGates.js': ['checkEngineAVersion', 'readBodyCapped'],
};

const CONTRACT_HANDLER_PAIRS = {
  ...STEP_FOUR_PAIRS,
  './_engineProfile.js': ['normalizeEngineProfile'],
  '../core/lib/plan/artifactServingV1.js': ['createArtifactServingV1'],
  '../core/lib/plan/trainingCalendarV1.js': ['defaultCalendar'],
  '../core/lib/plan/planDataMapperV2.js': ['mapPlanDataV2'],
  '../core/lib/plan/c6ValidatorV1.js': ['validateEngineAPlanV1'],
  './_engineARelease.js': ['loadEngineARelease'],
  './_appVersion.js': ['readClientVersion'],
  './_engineAGates.js': [
    'checkEngineAVersion', 'checkEntitlementStrict', 'readBodyCapped', 'engineRequestDigestV1',
    'validateEngineNutrition', 'resolveServerCoachId', 'isoMondayUtc',
  ],
};

const CONTRACT_GATES_PAIRS = {
  'node:crypto': ['createHash'],
  './_appVersion.js': ['readClientVersion'],
  './_minVersionRule.js': ['evaluateMinVersion', 'isValidMinVersionConfig'],
};

function directPairs(source) {
  const document = parse(source, { sourceType: 'module', createImportExpressions: true });
  const pairs = new Map();
  const stack = [document];
  while (stack.length) {
    const node = stack.pop();
    if (node.type === 'ImportDeclaration') {
      assert.ok(node.specifiers.length > 0, 'Import must have named bindings');
      const specifier = node.source.value;
      const names = pairs.get(specifier) ?? new Set();
      for (const binding of node.specifiers) {
        const name = binding.imported?.name ?? binding.imported?.value;
        assert.ok(binding.type === 'ImportSpecifier' && name !== 'default', 'Import must have named bindings');
        assert.ok(!names.has(name), 'Duplicate import pair: ' + specifier + ' -> ' + name);
        names.add(name);
      }
      pairs.set(specifier, names);
    }
    assert.ok(node.type !== 'ImportExpression' && node.type !== 'Import', 'Dynamic imports are forbidden');
    assert.ok(!(node.type === 'Identifier' && node.name === 'require') && !memberIs(node, 'module', 'require'),
      'require is forbidden');
    assert.ok(node.type !== 'ExportAllDeclaration'
      && !(node.type === 'ExportNamedDeclaration' && (node.source || node.specifiers.length))
      && !memberIs(node, 'module', 'exports'), 'Re-exports are forbidden');
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) stack.push(...value.filter((item) => item && typeof item.type === 'string'));
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  return pairs;
}

function allowedPairs(record) {
  return new Map(Object.entries(record).map(([specifier, names]) => [specifier, new Set(names)]));
}

function checkStepFourPairs(source) {
  const actual = directPairs(source);
  const allowed = allowedPairs(CONTRACT_HANDLER_PAIRS);
  for (const [specifier, names] of actual) {
    for (const name of names) {
      assert.ok(allowed.get(specifier)?.has(name), 'Pair outside 17.7a: ' + specifier + ' -> ' + name);
    }
  }
  assert.deepEqual(actual, allowedPairs(STEP_FOUR_PAIRS), 'Step 4 direct pairs differ');
}

function importsFor(pairs) {
  return Object.entries(pairs).map(([specifier, names]) =>
    'import { ' + names.join(', ') + ' } from ' + JSON.stringify(specifier) + ';').join('\n');
}

test('Engine A direct imports match the step 4 and 17.7a binding lists', () => {
  checkStepFourPairs(readFileSync(path.join(ROOT, 'api/engine-plan.js'), 'utf8'));
  const gatesSource = readFileSync(path.join(ROOT, 'api/_engineAGates.js'), 'utf8');
  assert.deepEqual(directPairs(gatesSource), allowedPairs(CONTRACT_GATES_PAIRS));
});

test.each([
  ['extra binding', importsFor({ ...STEP_FOUR_PAIRS, './_engineAGates.js': [
    ...STEP_FOUR_PAIRS['./_engineAGates.js'], 'checkEntitlementStrict',
  ] }), /Step 4 direct pairs differ/],
  ['missing binding', importsFor({ ...STEP_FOUR_PAIRS, './_rateLimit.js': ['evaluateIpAbuseLimit'] }),
    /Step 4 direct pairs differ/],
  ['namespace import', importsFor(STEP_FOUR_PAIRS) + "\nimport * as gates from './_engineAGates.js';",
    /Import must have named bindings/],
  ['direct eligibility import', importsFor(STEP_FOUR_PAIRS)
    + "\nimport { evaluateEligibilityV1 } from '../core/lib/plan/eligibilityV1.js';", /Pair outside 17.7a/],
  ['default import', "import gates from './_engineAGates.js';", /Import must have named bindings/],
  ['dynamic import', "const gates = import('./_engineAGates.js');", /Dynamic imports are forbidden/],
  ['require', "const gates = require('./_engineAGates.js');", /require is forbidden/],
  ['re-export', "export { checkEngineAVersion } from './_engineAGates.js';", /Re-exports are forbidden/],
])('Engine A direct import check rejects %s', (_label, source, error) => {
  assert.throws(() => checkStepFourPairs(source), error);
});

const ENGINE_PLAN_FUNCTION = 'api/engine-plan.js';
const RELEASE_FILES = 'release/engine_a/ea-20261206-1/{MANIFEST.json,INDEX.json,PINS.json,artifacts/**}';

function checkReleaseFiles(configuration) {
  assert.deepEqual(configuration.functions?.[ENGINE_PLAN_FUNCTION], { includeFiles: RELEASE_FILES },
    'Engine plan function must include the exact release files');

  // Strict by construction, no glob interpretation: outside the handler entry, no key may be
  // includeFiles or excludeFiles, and no key or string may mention release or engine_a.
  const mentionsRelease = (text) => /release|engine_a/i.test(text);
  const references = [];
  const pending = [{ value: configuration, location: [] }];
  while (pending.length) {
    const { value, location } = pending.pop();
    if (typeof value === 'string' && mentionsRelease(value)) references.push(location);
    if (!value || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      const childLocation = [...location, key];
      if (mentionsRelease(key)) references.push(childLocation);
      if ((key === 'includeFiles' || key === 'excludeFiles')
          && !(location.length === 2 && location[0] === 'functions' && location[1] === ENGINE_PLAN_FUNCTION)) {
        references.push(childLocation);
      }
      pending.push({ value: child, location: childLocation });
    }
  }
  references.sort((a, b) => a.join('/').localeCompare(b.join('/')));
  assert.deepEqual(references, [['functions', ENGINE_PLAN_FUNCTION, 'includeFiles']],
    'Release files may only be referenced by the engine plan function');
}

test('Vercel includes the exact release files on the existing engine plan function only', () => {
  checkReleaseFiles(JSON.parse(readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')));
  assert.ok(stat(path.join(ROOT, ENGINE_PLAN_FUNCTION))?.isFile(), 'Engine plan API file is missing');
});

test.each([
  ['missing entry', (config) => { delete config.functions[ENGINE_PLAN_FUNCTION]; }, /exact release files/],
  ['changed glob', (config) => {
    config.functions[ENGINE_PLAN_FUNCTION].includeFiles = 'release/engine_a/**';
  }, /exact release files/],
  ['another function', (config) => {
    config.functions['api/other.js'] = { includeFiles: RELEASE_FILES };
  }, /only be referenced by the engine plan function/],
  ['release reference outside functions', (config) => { config.other = ['release/engine_a']; },
    /only be referenced by the engine plan function/],
  ['broad release glob on another function', (config) => {
    config.functions['api/**/*.js'] = { includeFiles: 'release/**' };
  }, /only be referenced by the engine plan function/],
  ['brace glob naming release in excludeFiles', (config) => {
    config.functions['api/gemini.js'] = { maxDuration: 30, excludeFiles: '{release,site}/**' };
  }, /only be referenced by the engine plan function/],
  ['glob covering engine_a in excludeFiles', (config) => {
    config.functions['api/gemini.js'] = { maxDuration: 30, excludeFiles: '**/engine_a/**' };
  }, /only be referenced by the engine plan function/],
  ['unrelated excludeFiles on another function', (config) => {
    config.functions['api/gemini.js'] = { maxDuration: 30, excludeFiles: 'site/**' };
  }, /only be referenced by the engine plan function/],
  ['includeFiles under a key that joins to the handler path', (config) => {
    config['functions/api/engine-plan.js'] = { includeFiles: '**/*.json' };
  }, /only be referenced by the engine plan function/],
  ['any includeFiles on another function', (config) => {
    config.functions['api/gemini.js'] = { maxDuration: 30, includeFiles: '{data,**/*.json}' };
  }, /only be referenced by the engine plan function/],
])('Vercel release packaging rejects %s', (_label, change, error) => {
  const configuration = { functions: { [ENGINE_PLAN_FUNCTION]: { includeFiles: RELEASE_FILES } } };
  change(configuration);
  assert.throws(() => checkReleaseFiles(configuration), error);
});

// B4 (step 4 r1): a helper the handler imports by an approved named pair must not reach a
// forbidden module, by import or by re-export. Disposable trees, removed after each case.
function graphTree(helperSource, forbidden) {
  const root = mkdtempSync(path.join(tmpdir(), 'ea-graph-'));
  mkdirSync(path.join(root, 'api'));
  mkdirSync(path.join(root, 'core/lib/plan'), { recursive: true });
  // Packages resolve from the Server install; the walker accepts a linked parent directory.
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  writeFileSync(path.join(root, 'api/engine-plan.js'), importsFor(STEP_FOUR_PAIRS) + '\n');
  for (const name of ['_cors.js', '_rateLimit.js', '_minVersionRule.js', '_sentry.js']) {
    writeFileSync(path.join(root, 'api', name), 'export const x = 1;\n');
  }
  writeFileSync(path.join(root, 'api/_engineAGates.js'), helperSource + '\n');
  writeFileSync(path.join(root, 'core/lib/plan', forbidden), 'export const generateWeek = 1;\n');
  return root;
}

test.each([
  ['engineWeekV3.js', 'import'], ['engineWeekV3.js', 're-export'],
  ['engineServingV1.js', 'import'], ['engineServingV1.js', 're-export'],
])('the graph refuses a step 4 helper reaching %s by %s', (forbidden, kind) => {
  const edge = kind === 'import'
    ? "import { generateWeek } from '../core/lib/plan/" + forbidden + "';"
    : "export { generateWeek } from '../core/lib/plan/" + forbidden + "';";
  const root = graphTree('export const checkEngineAVersion = 1;\nexport const readBodyCapped = 1;\n' + edge, forbidden);
  try {
    checkStepFourPairs(readFileSync(path.join(root, 'api/engine-plan.js'), 'utf8'));
    assert.throws(() => walkAllApiFiles(root),
      new RegExp('Forbidden Server import.*api/engine-plan\\.js.*_engineAGates\\.js.*core/lib/plan/'
        + forbidden.replace('.', '\\.')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the same disposable step 4 tree passes when the helper reaches no forbidden module', () => {
  const root = graphTree('export const checkEngineAVersion = 1;\nexport const readBodyCapped = 1;', 'engineWeekV3.js');
  try {
    walkAllApiFiles(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
