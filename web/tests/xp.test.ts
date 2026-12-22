// XP bonus (New Exodus direction): dangerous places pay more, growing totals pay less.
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { World } from '../src/game/world.ts';
import { addExperience } from '../src/game/actions.ts';
import { Location } from '../src/game/party.ts';
import { MapId } from '../src/data/resources.ts';

describe('XP bonus', () => {
  it('pays more in dangerous places: dungeon depth, Ambrosia and Exodus castle', () => {
    const world = newWorld(5);
    expect(world.xpAreaBonus()).toBe(1); // Sosaria
    world.enterDungeon(MapId.FirstDungeon);
    world.party.location = Location.Dungeon;
    world.dungeon.level = 0;
    expect(world.xpAreaBonus()).toBeCloseTo(1.125);
    world.dungeon.level = 7;
    expect(world.xpAreaBonus()).toBeCloseTo(2);
    world.enterMap(MapId.Ambrosia);
    world.party.location = Location.Ambrosia;
    expect(world.xpAreaBonus()).toBe(1.5);
    world.enterMap(MapId.ExodusCastle);
    world.party.location = Location.Castle;
    expect(world.xpAreaBonus()).toBe(1.5);
  });

  it('penalizes stored XP toward the next level: none below 25, one more every 25, resetting on level-up', () => {
    expect(World.xpPenalty(0)).toBe(0);
    expect(World.xpPenalty(24)).toBe(0);
    expect(World.xpPenalty(25)).toBe(1);
    expect(World.xpPenalty(49)).toBe(1);
    expect(World.xpPenalty(50)).toBe(2);
    expect(World.xpPenalty(74)).toBe(2);
    expect(World.xpPenalty(75)).toBe(3);
    expect(World.xpPenalty(99)).toBe(3);
  });

  it('applies both to a kill award, never below one point', async () => {
    const world = newWorld(5);
    const io = new FakeIO(world.resources);
    const xp = () => world.member(0).bytes[30] * 100 + world.member(0).bytes[31];
    world.xpBonus = false;
    addExperience(world, io, 0, 3);
    expect(xp()).toBe(3);
    // With the bonus on: a dungeon kill at depth pays more...
    const dungeon = newWorld(5);
    dungeon.enterDungeon(MapId.FirstDungeon);
    dungeon.party.location = Location.Dungeon;
    dungeon.dungeon.level = 7;
    dungeon.xpBonus = true;
    addExperience(dungeon, io, 0, 3);
    expect(dungeon.member(0).bytes[30] * 100 + dungeon.member(0).bytes[31]).toBe(6);
    // ...while a high stored total eats into it (penalty 3 at 84 stored XP), never to zero.
    const veteran = newWorld(5);
    veteran.xpBonus = true;
    veteran.member(0).bytes[30] = 3;
    veteran.member(0).bytes[31] = 84; // 384 XP, 84 stored toward the next level
    addExperience(veteran, io, 0, 1);
    expect(veteran.member(0).bytes[30] * 100 + veteran.member(0).bytes[31]).toBe(385);
  });
});
