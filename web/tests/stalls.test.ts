// Stall incidents: driver give-ups as run-deaths (session-only, never saved).
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO, makeHooks } from './helpers.ts';
import { journeyToGoal } from '../src/game/autojourney.ts';
import { aggregateStalls, recordStall, type StallRecord } from '../src/game/world.ts';
import { serialize, restore } from '../src/game/save.ts';
import { MapValue } from '../src/game/tiles.ts';

function pocketWorld(): ReturnType<typeof newWorld> {
  const world = newWorld(5);
  world.current.tiles.fill(MapValue.Wall);
  world.current.tiles[32 * world.current.size + 32] = MapValue.Grass; // one-cell pocket
  world.monsters.bytes.fill(0);
  world.x = 32;
  world.y = 32;
  world.autoJourney = true;
  world.autoCombat = true;
  world.party.torches = 3;
  world.party.food = 120;
  return world;
}

describe('stall records', () => {
  it('sealed journey gives up once with journey:passes and a torches>0 inventory', async () => {
    const world = pocketWorld();
    world.currentLegName = 'testleg';
    const io = new FakeIO(world.resources);
    const r = await journeyToGoal(world, io, (x, y) => x === 40 && y === 40, makeHooks(world, io), {});
    expect(r).toBe('unreachable');
    expect(world.stallLog).toHaveLength(1);
    const s = world.stallLog[0];
    expect(s.reason).toBe('journey:passes');
    expect(s.goal).toBe('testleg');
    expect(s.areaKey).toBe('map:420');
    expect([s.x, s.y]).toEqual([32, 32]);
    expect(s.inventory.supplies.torches).toBe(3); // proves the stall was not supply-starved
    expect(s.inventory.supplies.foodHundredths).toBeGreaterThan(0);
    expect(s.cheatsActive).toEqual([]);
  }, 180000);

  it('normal arrival records no stall', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    world.autoJourney = true;
    const io = new FakeIO(world.resources);
    expect(await journeyToGoal(world, io, (x, y) => x === 35 && y === 32, makeHooks(world, io), {})).toBe('arrived');
    expect(world.stallLog).toHaveLength(0);
  }, 180000);

  it('stallLog is not persisted: save round-trip restores empty', async () => {
    const world = pocketWorld();
    recordStall(world, 'journey:passes', 'testleg');
    expect(world.stallLog).toHaveLength(1);
    const data = serialize(world);
    expect((data as { stallLog?: unknown }).stallLog).toBeUndefined();
    const world2 = newWorld(9);
    expect(restore(world2, data)).toBe(true);
    expect(world2.stallLog).toHaveLength(0);
  });

  it('aggregateStalls counts by reason/area with clean-cheat split', () => {
    const mk = (reason: string, areaKey: string, cheatsActive: string[]): StallRecord => ({ reason, areaKey, cheatsActive }) as StallRecord;
    const agg = aggregateStalls([
      mk('journey:passes', 'map:420', []),
      mk('journey:passes', 'map:420', []),
      mk('dungeon:unreachable', 'dungeon:413:L7', ['No hurt']),
      mk('batch:wait-bound', 'dungeon:413:L7', []),
    ]);
    expect(agg.total).toBe(4);
    expect(agg.clean).toBe(3);
    expect(agg.cheat).toBe(1);
    expect(agg.byReason.get('journey:passes')).toBe(2);
    expect(agg.byReason.get('dungeon:unreachable')).toBe(1);
    expect(agg.byArea.get('dungeon:413:L7')).toBe(2);
  });
});
