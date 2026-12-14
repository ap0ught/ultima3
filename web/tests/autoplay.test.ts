// Milestone planner (autoplay.ts): goal selection from live state, and the
// interaction legs (DIG, EVOCARE, INSERT) on synthetic maps.
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { nextAutoplayGoal, digAtSite, evocareSerpent, insertExodusCards, runAutoplay } from '../src/game/autoplay.ts';
import { attackMonster, showBall } from '../src/game/combat.ts';
import { bombTrap } from '../src/game/actions.ts';
import type { TurnHooks } from '../src/game/turn.ts';
import { MapValue, Shape } from '../src/game/tiles.ts';
import { Location } from '../src/game/party.ts';
import { MapId } from '../src/data/resources.ts';
import type { World } from '../src/game/world.ts';

function hooks(world: World, io: FakeIO): TurnHooks {
  return {
    attack: (i) => attackMonster(world, io, i, true),
    bombTrap: () => bombTrap(world, io),
    showBall: (vx, vy) => showBall(world, io, world.constrain(world.x - 5 + vx), world.constrain(world.y - 5 + vy), Shape.FireBall),
    goWhirlpool: async () => {},
    dungeonTurn: async () => {},
    save: () => true,
  };
}

const policyState = () => ({ word: '', dirKey: '', cardLetter: '', memberOverride: null, shrine: false, shrineBudget: 0 });

function strong(world: World): void {
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    p.bytes[28] = 0x01;
    p.bytes[29] = 0x90;
    p.hitPoints = 400;
    p.bytes[48] = 6;
    p.bytes[40] = 4;
    p.status = 'G';
  }
  world.autoJourney = true;
  world.autoCombat = true;
}

describe('nextAutoplayGoal', () => {
  it('walks the milestone ladder from live state alone', () => {
    const world = newWorld(5);
    expect(nextAutoplayGoal(world)).toBe('kings');
    for (let m = 0; m < 4; m++) world.member(m).bytes[14] |= 0x80;
    expect(nextAutoplayGoal(world)).toBe('exotics');
    world.party.setWeapons(15, 4);
    world.party.setArmour(7, 4);
    expect(nextAutoplayGoal(world)).toBe('ambrosia');
    world.member(0).bytes[14] |= 0x0f;
    expect(nextAutoplayGoal(world)).toBe('marks');
    for (let m = 0; m < 4; m++) world.member(m).bytes[14] |= 0x20 | 0x10 | 0x40;
    expect(nextAutoplayGoal(world)).toBe('serpent');
    world.journal.serpentParted = true;
    expect(nextAutoplayGoal(world)).toBe('exodus');
    world.party.bytes[15] = 1;
    expect(nextAutoplayGoal(world)).toBe('done');
  });
});

describe('interaction legs', () => {
  it('digs an exotic at each site (travel there is journeyTo’s tested job)', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    strong(world);
    const io = new FakeIO(world.resources);
    const state = policyState();
    world.x = 0x21;
    world.y = 0x03;
    expect(await digAtSite(world, io, hooks(world, io), {}, state, { x: 0x21, y: 0x03 })).toBe('ok');
    expect(world.party.gear(true, 15)).toBe(1);
    world.x = 0x13;
    world.y = 0x2c;
    expect(await digAtSite(world, io, hooks(world, io), {}, state, { x: 0x13, y: 0x2c })).toBe('ok');
    expect(world.party.gear(false, 7)).toBe(1);
  });

  it('EVOCARE parts the serpent for a Snake-marked speaker', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.current.tiles[11 * world.current.size + 10] = MapValue.SnakeBottom;
    world.x = 10;
    world.y = 8;
    strong(world);
    world.member(1).bytes[14] |= 0x40;
    const io = new FakeIO(world.resources);
    expect(await evocareSerpent(world, io, hooks(world, io), {}, policyState())).toBe('ok');
    expect(world.journal.serpentParted).toBe(true);
    expect(world.y).toBe(13); // teleported across the serpent
  });

  it('INSERTs the four cards in order and destroys Exodus', async () => {
    const world = newWorld(5);
    world.enterMap(MapId.ExodusCastle);
    world.party.location = Location.Castle;
    world.current.tiles.fill(MapValue.Floor);
    world.monsters.bytes.fill(0);
    for (let x = 0x1e; x <= 0x21; x++) world.current.tiles[5 * world.current.size + x] = MapValue.Exodus;
    world.x = 28;
    world.y = 5;
    strong(world);
    world.member(0).bytes[14] |= 0x0f;
    const io = new FakeIO(world.resources);
    expect(await insertExodusCards(world, io, hooks(world, io), {}, policyState())).toBe('ok');
    expect(world.party.bytes[15]).toBe(1);
    expect(world.lastCard).toBe(0x22);
  });
});

describe('runAutoplay', () => {
  it('stops immediately when told to, before any leg', async () => {
    const world = newWorld(5);
    world.autoJourney = true;
    const io = new FakeIO(world.resources);
    const result = await runAutoplay(world, io, hooks(world, io), { shouldStop: () => true });
    expect(result).toEqual({ goals: [], outcome: 'stopped' });
  });
});
