// Tombstones: per-character death log (who / why / how old / where).
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { validDir } from '../src/game/commands.ts';
import { combat } from '../src/game/combat.ts';
import { ageChars } from '../src/game/turn.ts';
import { processMagic } from '../src/game/spells.ts';
import { serialize, restore } from '../src/game/save.ts';
import { MapValue } from '../src/game/tiles.ts';
import { aggregateTombstones } from '../src/game/world.ts';

function surfaceWorld(seed = 5) {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.x = 32;
  world.y = 32;
  return world;
}

describe('tombstones', () => {
  it('lava death logs cause, age and place', async () => {
    const world = surfaceWorld();
    const io = new FakeIO(world.resources);
    for (let i = 0; i < 7; i++) world.party.incrementMoves();
    world.member(0).hitPoints = 40; // unmarked for Fire: lava hurts 50
    await validDir(world, io, MapValue.Lava);
    expect(world.member(0).status).toBe('D');
    expect(world.deathLog).toHaveLength(1);
    const t = world.deathLog[0];
    expect(t.cause).toBe('Lava');
    expect(t.killer).toBe('Lava');
    expect(t.ageMoves).toBe(28); // 7 increments x party size 4
    expect(t.movesAtDeath).toBe(t.ageMoves + world.lifeStartMoves[0]);
    expect(t.lifeNumber).toBe(1);
    expect(t.mapId).toBe(world.current.id);
    expect(t.place.length).toBeGreaterThan(0);
    expect([t.x, t.y]).toEqual([32, 32]);
    expect(t.name).toBe(world.member(0).name);
  });

  it('poison tick and starvation tick log distinct causes', async () => {
    const poisonWorld = surfaceWorld();
    poisonWorld.poisonKills = true; // otherwise a 1-HP poisoned member never takes the killing tick
    poisonWorld.member(0).status = 'P';
    poisonWorld.member(0).hitPoints = 1; // poison tick: -1 (fed, so no starvation tick first)
    await ageChars(poisonWorld, new FakeIO(poisonWorld.resources));
    expect(poisonWorld.deathLog).toHaveLength(1);
    expect(poisonWorld.deathLog[0].cause).toBe('Poison');

    const starveWorld = surfaceWorld();
    starveWorld.party.food = 0;
    starveWorld.starvation = 'classic';
    starveWorld.member(0).hitPoints = 3; // starvation (classic floor 0): -3
    await ageChars(starveWorld, new FakeIO(starveWorld.resources));
    expect(starveWorld.deathLog).toHaveLength(1);
    expect(starveWorld.deathLog[0].cause).toBe('Starvation');
  });

  it('combat death cause names the monster', async () => {
    const world = surfaceWorld(42);
    world.autoCombat = true;
    for (let m = 1; m < 4; m++) world.member(m).status = 'D'; // solo fighter vs the pack
    world.member(0).hitPoints = 6;
    world.member(0).bytes[48] = 1;
    const io = new FakeIO(world.resources);
    try {
      await combat(world, io, MapValue.Orc >> 1, 0);
    } catch {
      // checkAllDead prompts on the wipe; the tombstone lands before that.
    }
    expect(world.deathLog.length).toBeGreaterThan(0);
    expect(world.deathLog[0].cause).toContain('Orc');
    expect(world.deathLog[0].killer).toBe('Orc');
    expect(world.deathLog[0].inCombatMonsterShape).not.toBeNull();
  });

  it('resurrection resets age: second death is life 2, younger', async () => {
    const world = surfaceWorld();
    const io = new FakeIO(world.resources);
    for (let i = 0; i < 25; i++) world.party.incrementMoves(); // +100 moves (party of 4)
    world.hurt(world.member(0), 9999, 'Lava');
    expect(world.deathLog).toHaveLength(1);
    expect(world.deathLog[0].ageMoves).toBe(100);
    world.member(2).mana = 99; // cleric
    const realRange = world.rng.range.bind(world.rng);
    world.rng.range = (_min: number, max: number) => max; // Surmandum ashes roll: (255 & 3) !== 0, success
    try {
      await processMagic(world, io, 2, 29); // Surmandum (single dead: auto-picked)
    } finally {
      world.rng.range = realRange;
    }
    expect(world.member(0).status).toBe('G');
    for (let i = 0; i < 3; i++) world.party.incrementMoves(); // +12 moves
    world.hurt(world.member(0), 9999, 'Lava');
    expect(world.deathLog).toHaveLength(2);
    expect(world.deathLog[1].lifeNumber).toBe(2);
    expect(world.deathLog[1].ageMoves).toBe(12);
  });

  it('a killing blow logged once: corpse/ashes re-hurt adds no tombstone', () => {
    const world = surfaceWorld();
    const p = world.member(0);
    expect(world.hurt(p, 9999, 'Lava')).toBe(true);
    expect(world.hurt(p, 9999, 'Lava')).toBe(false); // corpse guard
    p.status = 'A'; // ashes after a failed Surmandum
    world.hurt(p, 9999, 'Lava');
    expect(world.deathLog).toHaveLength(1);
  });

  it('survives a save round-trip (and old saves without the fields restore empty)', async () => {
    const world = surfaceWorld();
    for (let i = 0; i < 40; i++) world.party.incrementMoves();
    world.hurt(world.member(0), 9999, 'Lava');
    const data = serialize(world);
    const world2 = newWorld(9);
    expect(restore(world2, data)).toBe(true);
    expect(world2.deathLog).toHaveLength(1);
    expect(world2.deathLog[0].cause).toBe('Lava');
    expect(world2.deathLog[0].killer).toBe('Lava');
    expect(world2.deathLog[0].accomplishments).toEqual(world.deathLog[0].accomplishments);
    expect(world2.lifeStartMoves[0]).toBe(world.lifeStartMoves[0]);
    const legacy = surfaceWorld(3);
    const legacyData = serialize(legacy);
    delete (legacyData as { deathLog?: unknown }).deathLog;
    delete (legacyData as { lifeStartMoves?: unknown }).lifeStartMoves;
    const world3 = newWorld(4);
    expect(restore(world3, legacyData)).toBe(true);
    expect(world3.deathLog).toEqual([]);
  });
  it('accomplishment ladder: marks > cards > exotic, headline first', () => {
    const world = surfaceWorld();
    const p = world.member(0);
    p.bytes[14] |= 0x80 | 0x01; // Kings mark + Love card
    p.bytes[48] = 15; // exotic weapon readied
    world.hurt(p, 9999, 'Lava');
    const t = world.deathLog[0];
    expect(t.accomplishments).toContain('Bore the Mark of Kings');
    expect(t.accomplishments).toContain('Held the Love Card');
    expect(t.accomplishments).toContain('Equipped the Exotic Weapon');
    expect(t.accomplishment).toBe('Bore the Mark of Kings');
  });

  it('aggregate counts by killer correctly on a scripted two-death seed', async () => {
    const world = surfaceWorld();
    world.hurt(world.member(0), 9999, 'Orc hit', 'Orc');
    world.hurt(world.member(1), 9999, 'Lava');
    const agg = aggregateTombstones(world.deathLog.map((t) => ({ seed: 7, ...t })));
    expect(agg.total).toBe(2);
    expect(agg.byKiller.get('Orc')).toEqual([7]);
    expect(agg.byKiller.get('Lava')).toEqual([7]);
    expect(agg.byCause.get('Orc hit')).toEqual([7]);
    expect(agg.avgAgeMoves).toBeGreaterThanOrEqual(0);
  });
});
