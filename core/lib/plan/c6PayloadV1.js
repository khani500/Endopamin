/** C6 payload (design v2 rules 29-32; freeze A.1-A.6 and E3; design 3.1, 3.2). Pure.
 * C6's own canonical encoder (recursive key sort by code point, safe integers only, no -0, explicit
 * null, no absent value, no whitespace), a strict parser that refuses duplicate keys, the title rule,
 * the expected plan_data v2 builder and the first differing JSON path. */
import { createHash } from 'node:crypto';
import { PLAN_DATA, TIMING } from './c6PolicyDataV1.js';

class CanonicalError extends Error {}
const plainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

const codePointOrder = (a, b) => {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};

function encodeValue(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new CanonicalError('NUMBER_NOT_CANONICAL');
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i) || value[i] === undefined) throw new CanonicalError('ABSENT_VALUE');
      parts.push(encodeValue(value[i]));
    }
    return '[' + parts.join(',') + ']';
  }
  if (plainRecord(value)) {
    const keys = Object.keys(value).sort(codePointOrder);
    return '{' + keys.map((key) => {
      if (value[key] === undefined) throw new CanonicalError('ABSENT_VALUE');
      return JSON.stringify(key) + ':' + encodeValue(value[key]);
    }).join(',') + '}';
  }
  throw new CanonicalError('UNSUPPORTED_VALUE');
}

/** Canonical text, or null when the value cannot be encoded canonically. */
export function canonicalEncodeC6(value) {
  try { return encodeValue(value); } catch (error) {
    if (error instanceof CanonicalError) return null;
    throw error;
  }
}

export const sha256HexC6 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

// ---- strict parser: standard JSON grammar, duplicate keys refused --------------------------------
const NUMBER_TOKEN = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const STRING_TOKEN = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const WHITESPACE = /[ \t\n\r]*/y;

/** { ok: true, value } or { ok: false }; objects are null-prototype records. */
export function strictParseC6(text) {
  if (typeof text !== 'string') return { ok: false };
  let at = 0;
  const skip = () => { WHITESPACE.lastIndex = at; WHITESPACE.exec(text); at = WHITESPACE.lastIndex; };
  const token = (pattern) => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) throw new CanonicalError('PARSE');
    at = pattern.lastIndex;
    return match[0];
  };
  const literal = (word, value) => {
    if (text.startsWith(word, at)) { at += word.length; return value; }
    throw new CanonicalError('PARSE');
  };
  const parseValue = (depth) => {
    if (depth > 64) throw new CanonicalError('PARSE');
    skip();
    const char = text[at];
    if (char === '{') {
      at++;
      const result = Object.create(null);
      skip();
      if (text[at] === '}') { at++; return result; }
      for (;;) {
        skip();
        const key = JSON.parse(token(STRING_TOKEN));
        if (Object.hasOwn(result, key)) throw new CanonicalError('DUPLICATE_KEY');
        skip();
        if (text[at] !== ':') throw new CanonicalError('PARSE');
        at++;
        Object.defineProperty(result, key, { value: parseValue(depth + 1), enumerable: true, writable: true, configurable: true });
        skip();
        if (text[at] === ',') { at++; continue; }
        if (text[at] === '}') { at++; return result; }
        throw new CanonicalError('PARSE');
      }
    }
    if (char === '[') {
      at++;
      const result = [];
      skip();
      if (text[at] === ']') { at++; return result; }
      for (;;) {
        result.push(parseValue(depth + 1));
        skip();
        if (text[at] === ',') { at++; continue; }
        if (text[at] === ']') { at++; return result; }
        throw new CanonicalError('PARSE');
      }
    }
    if (char === '"') return JSON.parse(token(STRING_TOKEN));
    if (char === 't') return literal('true', true);
    if (char === 'f') return literal('false', false);
    if (char === 'n') return literal('null', null);
    return Number(token(NUMBER_TOKEN));
  };
  try {
    const value = parseValue(0);
    skip();
    if (at !== text.length) return { ok: false };
    return { ok: true, value };
  } catch (error) {
    if (error instanceof CanonicalError) return { ok: false };
    throw error;
  }
}

/** Rule 31: parse strictly and re-encode; the bytes must be identical. */
export function canonicalCheckC6(text) {
  const parsed = strictParseC6(text);
  if (!parsed.ok) return { ok: false, check: 'PARSE_OR_DUPLICATE_KEY' };
  const encoded = canonicalEncodeC6(parsed.value);
  if (encoded === null) return { ok: false, check: 'NOT_ENCODABLE' };
  if (encoded !== text) return { ok: false, check: 'BYTES_DIFFER' };
  return { ok: true, value: parsed.value };
}

// ---- title (freeze A.6) --------------------------------------------------------------------------
/** groupsBySlot: per-slot contribution groups of the session. Returns the title or null when no label
 * has positive credit. Per slot a label's credit is the maximum of its component groups. */
export function sessionTitleC6(groupsBySlot) {
  const table = PLAN_DATA.titleMergeTable;
  const credits = table.map(() => 0);
  for (const groups of groupsBySlot) {
    table.forEach(([, members], index) => { credits[index] += Math.max(...members.map((group) => groups[group])); });
  }
  const ranked = table.map((_, index) => index).filter((index) => credits[index] > 0)
    .sort((a, b) => credits[b] - credits[a] || a - b);
  if (ranked.length === 0) return null;
  return ranked.slice(0, PLAN_DATA.titleLabelLimit).map((index) => table[index][0]).join(PLAN_DATA.titleSeparator);
}

// ---- expected plan_data v2 -----------------------------------------------------------------------
const range = (value) => (value === null ? null : { min: value.min, max: value.max });

/** One exercise of A.1 from C6's own packet, the served sets and the registry displayName. */
export function expectedExerciseC6(position, exerciseId, displayName, packet, sets) {
  return {
    position, exerciseId, name: displayName,
    role: packet.prescriptionRole, measure: packet.measure,
    laterality: packet.laterality, countBasis: packet.countBasis,
    sets,
    reps: packet.measure === 'reps' ? range(packet.reps) : null,
    durationSeconds: packet.measure === 'duration' ? range(packet.durationSeconds) : null,
    restSeconds: range(packet.restSeconds),
    effort: packet.effort,
    repRangeIsCeiling: packet.repRangeIsCeiling,
    stopBeforeRepsMinAllowed: packet.stopBeforeRepsMinAllowed,
    targetRir: packet.effort === 'target_rir' ? range(packet.targetRir) : null,
    techniqueStops: [...packet.techniqueStops],
    finishCues: [...packet.finishCues],
  };
}

/** Design 3.1: estimatedSeconds = ceil(raw - 1e-6) (never -0); estimatedMinutes = ceil(seconds / 60). */
export function estimateFromRawC6(rawSeconds) {
  const estimatedSeconds = Math.ceil(rawSeconds - TIMING.estimateRoundingOffsetSeconds) || 0;
  return { estimatedSeconds, estimatedMinutes: Math.ceil(estimatedSeconds / TIMING.secondsPerMinute) };
}

export function expectedSessionC6({ sessionIndex, templateId, baseTemplateId, title, selectedMinutes, budgetMinutes, rawSeconds, exercises }) {
  const fullBody = PLAN_DATA.fullBodyBases.includes(baseTemplateId);
  const { estimatedSeconds, estimatedMinutes } = estimateFromRawC6(rawSeconds);
  return {
    sessionIndex, templateId, fullBody,
    title: fullBody ? PLAN_DATA.fullBodyTitle : title,
    timing: { selectedMinutes, budgetMinutes, estimatedSeconds, estimatedMinutes,
      requiredExtensionSeconds: PLAN_DATA.requiredExtensionSeconds },
    exercises,
  };
}

/** Full plan_data v2 with contentRevision = sha256 of the canonical sessions; null if not encodable. */
export function expectedPlanDataC6({ sessions, calendar, days, scheduleRevision }) {
  const sessionsText = canonicalEncodeC6(sessions);
  if (sessionsText === null) return null;
  const planData = {
    planSchemaVersion: PLAN_DATA.schemaVersion,
    source: PLAN_DATA.source,
    contentRevision: sha256HexC6(sessionsText),
    scheduleRevision,
    calendar: { weekdays: [...calendar.weekdays], rotation: calendar.rotation, source: calendar.source,
      conflicts: calendar.conflicts, minimumConflicts: calendar.minimumConflicts },
    sessions,
    days,
  };
  const canonical = canonicalEncodeC6(planData);
  if (canonical === null) return null;
  return { planData, canonical, sessionsText, contentRevision: planData.contentRevision };
}

// ---- first differing JSON path -------------------------------------------------------------------
const kindOfValue = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** The first JSON path (keys in code-point order, arrays by index) where expected and actual differ. */
export function firstDifferenceC6(expected, actual, path = '$') {
  const kind = kindOfValue(expected);
  if (kind !== kindOfValue(actual)) return path;
  if (kind === 'array') {
    for (let i = 0; i < Math.min(expected.length, actual.length); i++) {
      const inner = firstDifferenceC6(expected[i], actual[i], `${path}[${i}]`);
      if (inner) return inner;
    }
    return expected.length === actual.length ? null : `${path}[${Math.min(expected.length, actual.length)}]`;
  }
  if (kind === 'object') {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort(codePointOrder);
    for (const key of keys) {
      if (!Object.hasOwn(expected, key) || !Object.hasOwn(actual, key)) return `${path}.${key}`;
      const inner = firstDifferenceC6(expected[key], actual[key], `${path}.${key}`);
      if (inner) return inner;
    }
    return null;
  }
  return Object.is(expected, actual) ? null : path;
}
