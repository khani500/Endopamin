import assert from 'node:assert/strict';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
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
  'artifactServingV1.js',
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
