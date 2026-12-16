// Lifetime player statistics: actual hp deltas, kill credit, gold totals.
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { damageMonster, loadArena } from '../src/game/combat.ts';
import { ageChars } from '../src/game/turn.ts';
import { shop } from '../src/game/shops.ts';
import { serialize, restore } from '../src/game/save.ts';
import { MapValue } from '../src/game/tiles.ts';
import { BASERES } from '../src/data/resources.ts';
import type { World } from '../src/game/world.ts';

function field(seed = 5): World {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.x = 32;
  world.y = 32;
  return world;
}

describe('lifetime stats', () => {
  it('overkill counts only the hp actually lost', () => {
    const world = field();
    world.member(0).hitPoints = 100;
    world.hurt(world.member(0), 9999, 'Lava');
    expect(world.memberStats[0].damageTaken).toBe(100);
  });

  it('overheal counts 0; partial overheal counts the actual gain', () => {
    const world = field();
    const p = world.member(0);
    p.hitPoints = p.maxHitPoints;
    expect(world.healActual(p, 50)).toBe(0);
    expect(world.memberStats[0].damageHealed).toBe(0);
    p.hitPoints = p.maxHitPoints - 10;
    expect(world.healActual(p, 50)).toBe(10);
    expect(world.memberStats[0].damageHealed).toBe(10);
  });

  it('the regen tick counts 1 healed', async () => {
    const world = field();
    world.party.food = 500;
    world.member(0).hitPoints = 50;
    world.ageTimer = [99, 1]; // next ageChars tick lands the regen beat
    await ageChars(world, new FakeIO(world.resources));
    expect(world.member(0).hitPoints).toBe(51);
    expect(world.memberStats[0].damageHealed).toBe(1);
  });

  it('kill credit and dealt are capped at remaining monster hp', () => {
    const world = field();
    const io = new FakeIO(world.resources);
    world.combat = loadArena(world, BASERES + 4);
    world.combat.monsterShape = MapValue.Orc >> 1;
    world.combat.monsters[0].hp = 30;
    world.combat.monsters[1].hp = 50;
    damageMonster(world, io, 0, 999, 2);
    expect(world.memberStats[2].damageDealt).toBe(30);
    expect(world.memberStats[2].kills).toBe(1);
    damageMonster(world, io, 1, 10, 2);
    expect(world.memberStats[2].damageDealt).toBe(40);
    expect(world.memberStats[2].kills).toBe(1);
    expect(world.memberStats[0].damageDealt).toBe(0);
  });

  it('gold totals track a real shop purchase and sale', async () => {
    const world = field();
    world.party.gold = 1000;
    world.party.resetGoldCounters(); // setup gold is not earned income
    world.party.setWeapons(2, 1); // one spare mace in the bag to sell later
    const io = new FakeIO(world.resources);
    io.keys = ['B', 'C', 'Y', 'Y', ' ']; // buy list, mace (index 2), confirm, ready it, leave
    await shop(world, io, 3, 0);
    expect(world.party.goldSpent).toBeGreaterThan(0);
    const spent = world.party.goldSpent;
    expect(world.party.goldEarned).toBe(0);
    io.keys = ['S', 'C', ' '];
    await shop(world, io, 3, 0);
    expect(world.party.goldEarned).toBeGreaterThan(0);
    expect(world.party.goldSpent).toBe(spent);
  });

  it('the infinite-gold pin fabricates no spend; faithful shadow spend counts', () => {
    const world = field();
    world.party.gold = 600;
    world.setInfiniteGold(true);
    world.party.gold -= 500;
    expect(world.party.goldSpent).toBe(0); // pinned: setter ignored the decrease
    world.setInfiniteGold(false);
    world.cheatFaithfulDecisions = true;
    world.setInfiniteGold(true); // real pinned at max, shadow seeded at current real (600 after off? gold is max)
    world.party.gold -= 500;
    expect(world.party.goldSpent).toBe(500); // shadow tracked the spend
  });

  it('newGame resets lifetime counters', () => {
    const world = field();
    world.party.gold = 1000;
    world.party.gold -= 200;
    world.party.gold += 50;
    world.hurt(world.member(0), 30, 'test');
    expect(world.party.goldSpent).toBe(200);
    world.newGame();
    expect(world.party.goldSpent).toBe(0);
    expect(world.party.goldEarned).toBe(0);
    expect(world.memberStats[0].damageTaken).toBe(0);
  });

  it('survives a save round-trip; legacy saves restore zeros', () => {
    const world = field();
    world.party.gold = 1000;
    world.party.gold -= 200;
    world.hurt(world.member(0), 30, 'test');
    world.healActual(world.member(0), 10);
    const data = serialize(world);
    const world2 = newWorld(9);
    expect(restore(world2, data)).toBe(true);
    expect(world2.memberStats[0].damageTaken).toBe(30);
    expect(world2.memberStats[0].damageHealed).toBe(10);
    expect(world2.party.goldSpent).toBe(200);

    const legacy = field(3);
    const legacyData = serialize(legacy);
    delete (legacyData as { lifetimeStats?: unknown }).lifetimeStats;
    const world3 = newWorld(4);
    expect(restore(world3, legacyData)).toBe(true);
    expect(world3.memberStats[0].damageTaken).toBe(0);
    expect(world3.party.goldSpent).toBe(0);
  });
});
