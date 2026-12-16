// Canonical tombstones.json: builder round-trip, history preservation, atomic write, reporting summaries.
import { describe, expect, it, afterAll } from 'vitest';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildTombstonesFile,
  readTombstonesFile,
  summarizeTombstonesFile,
  writeTombstonesFile,
  type CohortOutcome,
} from '../tools/sim/tombstones-file.ts';
import type { Tombstone } from '../src/game/world.ts';

const tomb = (over: Partial<Tombstone>): Tombstone =>
  ({
    slot: 0,
    name: 'Test',
    classLetter: 'T',
    race: 'H',
    level: 2,
    maxHitPoints: 100,
    cause: 'Thief hit',
    killer: 'Thief',
    accomplishment: 'None',
    accomplishments: [],
    mapId: 420,
    place: 'Sosaria',
    areaKey: 'map:420',
    x: 10,
    y: 20,
    movesAtDeath: 5000,
    ageMoves: 5000,
    lifeNumber: 1,
    cheatsActive: [],
    revivedCount: 0,
    revivalMethod: null,
    damageTaken: 100,
    damageHealed: 0,
    damageDealt: 200,
    kills: 3,
    inventory: {
      equippedWeapon: 1,
      equippedArmour: 1,
      bagWeapons: Array(16).fill(0),
      bagArmour: Array(8).fill(0),
      supplies: { gold: 100, foodHundredths: 5000, keys: 1, gems: 0, powders: 0, torches: 3 },
      mana: 0,
      betterWeaponInBag: false,
      betterArmourInBag: false,
    },
    ...over,
  }) as Tombstone;

const outcome = (seed: number, ts: Tombstone[]): CohortOutcome =>
  ({
    seed,
    end: ts.length ? 'dead' : 'failed',
    moves: 6000,
    goals: ['kings', 'exotics'],
    tombstones: ts,
    stalls: [],
    areaStats: { 'map:420': { moves: 1000, fights: 10, deaths: ts.length } },
    lifetime: { taken: 100, healed: 0, dealt: 200, kills: 3, goldEarned: 100, goldSpent: 50 },
    efficiency: {
      fights: 10,
      rounds: 40,
      xpGained: 100,
      levelsGained: 1,
      journey: { steps: 900, planned: 800, passes: 1, asides: 2, noProgress: 3 },
      legOverheads: [],
      reserveViolations: 0,
    },
  }) as CohortOutcome;

const head = { commit: 'abc1234', branch: 'feat/autoplay-levels' };
const runMeta = (complete: boolean, seedsCompleted: number) => ({
  label: 'clean',
  seeds: [1, 2],
  rules: 'modern',
  cheats: [] as string[],
  reserveMode: 'off' as string,
  party: 'standard',
  complete,
  seedsCompleted,
});

const tmpDir = join(process.cwd(), 'tools/sim/tombstone-archive', `test-tmp-${process.pid}`);
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

describe('canonical tombstones.json', () => {
  it('builds summary/danger/tombstones with sorted keys and preserves history verbatim mid-run', () => {
    const existingHistory = [
      {
        head: 'oldhead',
        label: 'clean',
        seeds: [1, 2],
        won: 0,
        deaths: 4,
        avgAgeMoves: 4000,
        topKillers: [{ killer: 'Orc', count: 2 }],
        topDanger: [],
      },
    ];
    const existing = buildTombstonesFile({
      existing: null,
      head,
      run: runMeta(true, 2),
      outcomes: [outcome(1, [tomb({})]), outcome(2, [])],
      now: '2026-01-01T00:00:00.000Z',
    });
    existing.history = existingHistory as never;
    const file = buildTombstonesFile({
      existing,
      head,
      run: runMeta(false, 1),
      outcomes: [outcome(1, [tomb({ killer: 'Thief' }), tomb({ killer: 'Daemon', cause: 'Daemon hit', slot: 1 })])],
    });
    expect(file.schemaVersion).toBe(1);
    expect(file.run.complete).toBe(false);
    expect(file.run.seedsCompleted).toBe(1);
    expect(file.history).toEqual(existingHistory); // preserved verbatim while incomplete
    expect(file.summary.deaths).toBe(2);
    expect(Object.keys(file.summary.byKiller)).toEqual(['Daemon', 'Thief']); // sorted
    expect(file.summary.byKiller.Thief).toEqual({ count: 1, seeds: [1] });
    expect(file.tombstones).toHaveLength(2);
    expect(file.tombstones[0].seed).toBe(1);
    expect(file.tombstones[0].head).toBe('abc1234');
    expect(file.tombstones[0].inventory?.equippedWeapon).toBe(1);
    expect(file.danger[0].areaKey).toBe('map:420');
    expect(file.danger[0].deaths).toBe(2);
  });

  it('final write appends exactly one history entry per completed cohort', () => {
    const first = buildTombstonesFile({ existing: null, head, run: runMeta(true, 2), outcomes: [outcome(1, [tomb({})])] });
    expect(first.history).toHaveLength(1);
    expect(first.history[0].topKillers[0]).toEqual({ killer: 'Thief', count: 1 });
    const second = buildTombstonesFile({
      existing: first,
      head: { commit: 'def5678', branch: head.branch },
      run: runMeta(true, 1),
      outcomes: [outcome(1, [tomb({ killer: 'Daemon', cause: 'Daemon hit' })])],
    });
    expect(second.history).toHaveLength(2);
    expect(second.history[0]).toEqual(first.history[0]); // preserved verbatim
    expect(second.history[1].head).toBe('def5678');
    expect(second.history[1].topKillers[0].killer).toBe('Daemon');
  });

  it('atomic write round-trips and leaves no temp files', () => {
    const file = buildTombstonesFile({ existing: null, head, run: runMeta(false, 1), outcomes: [outcome(1, [tomb({})])] });
    const path = join(tmpDir, 'tombstones.json');
    writeTombstonesFile(path, file);
    const back = readTombstonesFile(path);
    expect(back?.summary.deaths).toBe(1);
    expect(back?.tombstones[0].killer).toBe('Thief');
    expect(readdirSync(tmpDir).filter((f) => f.includes('.tmp-'))).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  it('summarize ranks danger/reasons and builds candidate assertions from clusters', () => {
    const file = buildTombstonesFile({
      existing: null,
      head,
      run: runMeta(true, 2),
      outcomes: [
        outcome(1, [tomb({}), tomb({ slot: 1, x: 11 }), tomb({ slot: 2, x: 12 })]),
        outcome(2, [tomb({ killer: 'Daemon', cause: 'Daemon hit' })]),
      ],
    });
    const s = summarizeTombstonesFile(file);
    expect(s.danger[0].areaKey).toBe('map:420');
    expect(s.reasons[0].killer).toBe('Thief');
    expect(s.reasons[0].count).toBe(3);
    expect(s.reasons[0].seeds).toEqual([1]);
    expect(s.reasons[0].avgLevel).toBe(2);
    expect(s.candidates[0].killer).toBe('Thief');
    expect(s.candidates[0].count).toBe(3);
    expect(s.candidates[0].exampleTombstone.seed).toBe(1);
    expect(s.candidates[0].suggestedAssertion).toContain('expect 0 tombstones with killer=Thief');
    const single = s.candidates.find((c) => c.killer === 'Daemon');
    expect(single?.suggestedAssertion).toContain('runAutoplay seed 2');
  });
});
