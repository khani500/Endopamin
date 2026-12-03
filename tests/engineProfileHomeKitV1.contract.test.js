import { describe, expect, it, vi } from 'vitest';
import { normalizeEngineProfile, readEngineProfile } from '../api/_engineProfile.js';

// Sign-off 2, step 1A (design v2 section 2.2): the opt-in home_kit_v1 revision for the Engine A
// serving path. Without a revision the output must stay exactly today's. Expected values are
// literal on purpose: they must not follow the mirrored contract module.
const USER = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'v1:' + 'a'.repeat(64);
const KIT = { equipmentContractRevision: 'home_kit_v1' };

const profile = (overrides = {}) => ({
  id: USER, age: 35, gender: 'female', goal: 'muscle_gain', experience: 'intermediate',
  location: 'home', days_per_week: 4, session_duration: 60, equipment: 'bodyweight',
  equipment_extras: null, injuries: null, health_conditions: null,
  priority_muscle: null, safety_fingerprint: TOKEN, ...overrides,
});

// Stored snapshot of today's no-option output for profile() (keys and order included).
const TODAY_SNAPSHOT = '{"ok":true,"context":{"userId":"11111111-1111-4111-8111-111111111111","age":35,'
  + '"gender":"female","goal":"muscle_gain","tier":"intermediate","location":"home","daysPerWeek":4,'
  + '"durationMinutes":60,"equipmentBucket":"bodyweight","equipmentContext":{"availableEquipment":["bodyweight"],'
  + '"goal":"muscle_gain"},"priorityMuscles":[]},"injuryState":{"kind":"unknown"},"healthState":{"kind":"unknown"},'
  + '"safetyToken":"' + TOKEN + '"}';

const FULL_GYM_KIT = [
  'bodyweight', 'barbell', 'dumbbell', 'cable', 'machine',
  'kettlebell', 'bands', 'plate', 'pullup_bar', 'exercise_ball',
  'foam_roller', 'medicine_ball', 'suspension',
  'conditioning_tool', 'sled', 'strongman', 'bench', 'chair',
];
const HOME_FULL_KIT = ['bodyweight', 'dumbbell', 'bands', 'kettlebell', 'exercise_ball', 'foam_roller', 'door_anchor', 'chair'];
const HOME_BASIC_KIT = ['bodyweight', 'bands', 'foam_roller', 'exercise_ball', 'door_anchor', 'chair'];
const BODYWEIGHT_KIT = ['bodyweight', 'bands', 'door_anchor', 'chair'];

// [bucket, equipment_extras, availableEquipment under home_kit_v1] for every bucket x valid extras selection.
const RESOLVED_KIT = [
  ['full_gym', null, FULL_GYM_KIT],
  ['full_gym', ['bands'], FULL_GYM_KIT],
  ['full_gym', ['pullup_bar'], FULL_GYM_KIT],
  ['full_gym', ['bands', 'pullup_bar'], FULL_GYM_KIT],
  ['full_gym', ['bands', 'door_anchor'], [...FULL_GYM_KIT, 'door_anchor']],
  ['full_gym', ['bands', 'pullup_bar', 'door_anchor'], [...FULL_GYM_KIT, 'door_anchor']],
  ['home_full', null, HOME_FULL_KIT],
  ['home_full', ['bands'], HOME_FULL_KIT],
  ['home_full', ['pullup_bar'], [...HOME_FULL_KIT, 'pullup_bar']],
  ['home_full', ['bands', 'pullup_bar'], [...HOME_FULL_KIT, 'pullup_bar']],
  ['home_full', ['bands', 'door_anchor'], HOME_FULL_KIT],
  ['home_full', ['bands', 'pullup_bar', 'door_anchor'], [...HOME_FULL_KIT, 'pullup_bar']],
  ['home_basic', null, HOME_BASIC_KIT],
  ['home_basic', ['bands'], HOME_BASIC_KIT],
  ['home_basic', ['pullup_bar'], [...HOME_BASIC_KIT, 'pullup_bar']],
  ['home_basic', ['bands', 'pullup_bar'], [...HOME_BASIC_KIT, 'pullup_bar']],
  ['home_basic', ['bands', 'door_anchor'], HOME_BASIC_KIT],
  ['home_basic', ['bands', 'pullup_bar', 'door_anchor'], [...HOME_BASIC_KIT, 'pullup_bar']],
  ['bodyweight', null, BODYWEIGHT_KIT],
  ['bodyweight', ['bands'], BODYWEIGHT_KIT],
  ['bodyweight', ['pullup_bar'], [...BODYWEIGHT_KIT, 'pullup_bar']],
  ['bodyweight', ['bands', 'pullup_bar'], [...BODYWEIGHT_KIT, 'pullup_bar']],
  ['bodyweight', ['bands', 'door_anchor'], BODYWEIGHT_KIT],
  ['bodyweight', ['bands', 'pullup_bar', 'door_anchor'], [...BODYWEIGHT_KIT, 'pullup_bar']],
];

function client(row) {
  const db = {
    from: vi.fn(() => db), select: vi.fn(() => db), eq: vi.fn(() => db),
    maybeSingle: vi.fn(async () => ({ data: row, error: null })),
  };
  return db;
}
const unsupported = { ok: false, errors: [{ field: 'options', reason: 'unsupported_revision' }] };

describe('Engine profile without a revision stays byte-identical to today', () => {
  it('no options equals the stored snapshot, through normalize and read', async () => {
    expect(JSON.stringify(normalizeEngineProfile(profile()))).toBe(TODAY_SNAPSHOT);
    expect(JSON.stringify(await readEngineProfile({ supabase: client(profile()), userId: USER }))).toBe(TODAY_SNAPSHOT);
  });

  it.each([[{}], [{ equipmentContractRevision: undefined }], [{ other: 'ignored' }]])(
    'an options object without a revision (%j) equals the snapshot', async (options) => {
      expect(JSON.stringify(normalizeEngineProfile(profile(), options))).toBe(TODAY_SNAPSHOT);
      expect(JSON.stringify(await readEngineProfile({ supabase: client(profile()), userId: USER, options }))).toBe(TODAY_SNAPSHOT);
    });

  it('stored 90 without a revision keeps today\'s shape: effective 75 and no stored field', () => {
    const result = normalizeEngineProfile(profile({ session_duration: 90 }));
    expect(result.context.durationMinutes).toBe(75);
    expect(Object.hasOwn(result.context, 'storedDurationMinutes')).toBe(false);
    expect(Object.hasOwn(result.context, 'equipmentContractRevision')).toBe(false);
    expect(Object.hasOwn(result.context.equipmentContext, 'equipmentContractRevision')).toBe(false);
  });
});

describe('Engine profile with equipmentContractRevision home_kit_v1', () => {
  it('the table covers every bucket x valid extras selection', () => {
    expect(RESOLVED_KIT).toHaveLength(24);
    expect(new Set(RESOLVED_KIT.map(([bucket, extras]) => bucket + '|' + JSON.stringify(extras))).size).toBe(24);
  });

  it.each(RESOLVED_KIT)('%s + %j resolves to the literal home_kit_v1 tokens (normalize)', (bucket, extras, tokens) => {
    const result = normalizeEngineProfile(profile({ equipment: bucket, equipment_extras: extras }), KIT);
    expect(result.ok).toBe(true);
    expect(result.context.equipmentBucket).toBe(bucket);
    expect(JSON.stringify(result.context.equipmentContext))
      .toBe(JSON.stringify({ availableEquipment: tokens, goal: 'muscle_gain', equipmentContractRevision: 'home_kit_v1' }));
    expect(result.context.equipmentContractRevision).toBe('home_kit_v1');
  });

  it.each(RESOLVED_KIT)('%s + %j resolves to the literal home_kit_v1 tokens (read)', async (bucket, extras, tokens) => {
    const row = profile({ equipment: bucket, equipment_extras: extras });
    const result = await readEngineProfile({ supabase: client(row), userId: USER, options: KIT });
    expect(result.ok).toBe(true);
    expect(result.context.equipmentContext.availableEquipment).toEqual(tokens);
    expect(result.context.equipmentContext.equipmentContractRevision).toBe('home_kit_v1');
    expect(result.context.equipmentContractRevision).toBe('home_kit_v1');
  });

  it('keeps every other field of today\'s output and adds exactly three revision fields', () => {
    const today = normalizeEngineProfile(profile());
    const kit = normalizeEngineProfile(profile(), KIT);
    expect(kit).toEqual({
      ...today,
      context: {
        ...today.context,
        equipmentContext: { availableEquipment: BODYWEIGHT_KIT, goal: 'muscle_gain', equipmentContractRevision: 'home_kit_v1' },
        storedDurationMinutes: 60,
        equipmentContractRevision: 'home_kit_v1',
      },
    });
  });

  it.each([[30, 30], [45, 45], [60, 60], [75, 75], [90, 75], [20, 20]])(
    'stored %i is kept as storedDurationMinutes with effective %i', async (stored, effective) => {
      const result = normalizeEngineProfile(profile({ session_duration: stored }), KIT);
      expect(result.context.storedDurationMinutes).toBe(stored);
      expect(result.context.durationMinutes).toBe(effective);
      const read = await readEngineProfile({ supabase: client(profile({ session_duration: stored })), userId: USER, options: KIT });
      expect(read.context.storedDurationMinutes).toBe(stored);
      expect(read.context.durationMinutes).toBe(effective);
    });

  it('invalid stored extras are still refused under the revision', () => {
    expect(normalizeEngineProfile(profile({ equipment_extras: ['door_anchor'] }), KIT)).toEqual(
      { ok: false, errors: [{ field: 'equipment_extras', reason: 'door_anchor_requires_bands' }] });
  });
});

describe('Engine profile refuses any other revision request', () => {
  it.each([['current'], ['home_kit_v2'], [''], [null], [1], [['home_kit_v1']]])(
    'equipmentContractRevision %j is unsupported_revision', async (value) => {
      const options = { equipmentContractRevision: value };
      expect(normalizeEngineProfile(profile(), options)).toEqual(unsupported);
      expect(await readEngineProfile({ supabase: client(profile()), userId: USER, options })).toEqual(unsupported);
    });

  it.each([[null], ['home_kit_v1'], [['home_kit_v1']], [7]])('non-object options %j are unsupported_revision', (options) => {
    expect(normalizeEngineProfile(profile(), options)).toEqual(unsupported);
  });
});
