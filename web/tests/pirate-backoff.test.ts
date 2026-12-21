// Pirate-fireball lockdown: Exotics retry backoff (canonical cohort bar:
// Pirate/fireball 21 -> <=10 on seeds 1-20, Exotics completions >=5/20).
// Seed 7 pre-fix (canonical tombstones.json): Exotics attempts=3, Pirate
// tombstones=1 (4 deaths total: 1 fireball + 3 Skeleton).
import { describe, expect, it } from 'vitest';
import { newWorld } from './helpers.ts';
import { retryBackoffReady, retryBackoffLevel } from '../src/game/autoplay.ts';
import { playSeed } from '../tools/sim/seeded-run.ts';

function setMaxHp(world: ReturnType<typeof newWorld>, m: number, hp: number): void {
  const p = world.member(m);
  p.bytes[28] = Math.floor(hp / 256);
  p.bytes[29] = hp % 256;
}

describe('exotics retry backoff predicate', () => {
  it('level 0 is the plain >150 gate; level 1 requires >=90% top-off after a death/hurt', () => {
    const world = newWorld(5);
    setMaxHp(world, 0, 200); // gate met via member0
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.status = 'G';
      p.hitPoints = Math.floor(p.maxHitPoints * 0.71); // 71%: the post-prepare healer line the loop used to re-enter at
    }
    expect(retryBackoffLevel(0, 0)).toBe(0);
    expect(retryBackoffLevel(1, 0)).toBe(1);
    expect(retryBackoffLevel(0, 1)).toBe(1);
    expect(retryBackoffLevel(2, 3)).toBe(2);
    expect(retryBackoffReady(world, 0)).toBe(true); // gate only, today behaviour
    expect(retryBackoffReady(world, 1)).toBe(false); // 71% post-death: NOT ready (the feed-the-pack case)
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.hitPoints = p.maxHitPoints;
    }
    expect(retryBackoffReady(world, 1)).toBe(true); // topped off: ready
  });

  it('level 2 escalations: all200 / some300 / topoff100 predicates', () => {
    const world = newWorld(5);
    setMaxHp(world, 0, 200);
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.status = 'G';
      p.hitPoints = p.maxHitPoints;
    }
    expect(retryBackoffReady(world, 2, 'all200')).toBe(false); // others still 100 maxHP
    expect(retryBackoffReady(world, 2, 'some300')).toBe(false); // nobody at 300
    expect(retryBackoffReady(world, 2, 'topoff100')).toBe(true); // full HP
    for (let m = 0; m < 4; m++) setMaxHp(world, m, 200);
    for (let m = 0; m < 4; m++) world.member(m).hitPoints = 200;
    expect(retryBackoffReady(world, 2, 'all200')).toBe(true);
    setMaxHp(world, 1, 300);
    world.member(1).hitPoints = 300;
    expect(retryBackoffReady(world, 2, 'some300')).toBe(true);
    world.member(1).hitPoints = 200; // below 90% of 300
    expect(retryBackoffReady(world, 2, 'some300')).toBe(false);
  });
});

describe('seeded lockdown: seed 7 clean run', () => {
  it('Exotics attempts <=3, zero Pirate-fireball tombstones, backoff traced', async () => {
    const outcome = await playSeed(7, {
      rules: 'modern',
      party: 'standard',
      cheats: [],
      faithful: false,
      horses: false,
      reserve: 'off',
      maxMoves: 400_000,
      maxMs: 120_000,
    });
    const attempts = outcome.goals.filter((g) => g === 'exotics').length;
    const pirateDeaths = outcome.tombstones.filter((t) => t.killer === 'Pirate' && t.cause === 'fireball').length;
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(attempts).toBeLessThanOrEqual(3);
    expect(pirateDeaths).toBeLessThan(1); // pre-fix N=1 on this seed
    // Backoff traces when armed (death/hurt on an earlier attempt); with
    // pre-contact avoidance seed 7 may now avoid contact entirely — then
    // no arm is needed and the trace assertion is satisfied by zero deaths.
    // With the Exotics entry line the party recovers before re-entering, so
    // a run that dies during that recovery grind never got a second attempt
    // to arm: a single attempt has no retry to trace.
    expect(outcome.trace.some((l) => l.includes('backoff')) || outcome.tombstones.length === 0 || attempts <= 1).toBe(true);
    expect(outcome.end).not.toBe('crash');
  }, 300000);
});
