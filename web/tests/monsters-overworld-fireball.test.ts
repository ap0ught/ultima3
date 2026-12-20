import { describe, expect, it, vi } from 'vitest';
import { FakeIO, newWorld } from './helpers.ts';
import { Location } from '../src/game/party.ts';
import { MapValue } from '../src/game/tiles.ts';
import { moveMonsters, shoot } from '../src/game/monsters.ts';
import type { MonsterHooks } from '../src/game/monsters.ts';

function placePirate(world: ReturnType<typeof newWorld>, slot: number, x: number, y: number): void {
  const m = world.monsters;
  m.setType(slot, MapValue.Pirate);
  m.setPosition(slot, x, y);
  m.setTileUnder(slot, MapValue.Water);
  m.setHp(slot, 0x20);
  m.setVariant(slot, 0);
  world.putXYVal(MapValue.Pirate, x, y);
}

describe('overworld pirate fireball encounter rule', () => {
  it('converts a Pirate fireball hit into a combat encounter (no raw bombTrap)', async () => {
    const world = newWorld(1);
    world.party.location = Location.Sosaria;
    // Grass tile with water 2 squares east (so pirate can sit on water and shoot west).
    world.x = 13;
    world.y = 10;
    // Pirate 2 squares east, facing west toward party: fireball travels 3 squares and hits.
    placePirate(world, 0, 15, 10);
    // Force RNG to always return 0 so shoot() does not early-return (it returns when > 127).
    vi.spyOn(world.rng, 'range').mockReturnValue(0);

    const io = new FakeIO(world.resources);
    const attack = vi.fn(async (_i: number) => {});
    const bombTrap = vi.fn(async (_s?: { killer: string; cause: string }) => {});
    const hooks: MonsterHooks = {
      attack,
      bombTrap,
      showBall: vi.fn(async () => {}),
    };

    await shoot(world, 0, hooks, io);

    expect(attack.mock.calls).toEqual([[0]]);
    expect(bombTrap.mock.calls.length).toBe(0);
  });

  it('does not convert when the shot misses (party not in line)', async () => {
    const world = newWorld(1);
    world.party.location = Location.Sosaria;
    world.x = 32;
    world.y = 32;
    // Pirate not aligned to shoot toward party.
    placePirate(world, 0, 20, 20);
    vi.spyOn(world.rng, 'range').mockReturnValue(0);
    const io = new FakeIO(world.resources);
    const attack = vi.fn(async (_i: number) => {});
    const bombTrap = vi.fn(async (_s?: { killer: string; cause: string }) => {});
    const hooks: MonsterHooks = {
      attack,
      bombTrap,
      showBall: vi.fn(async () => {}),
    };
    await shoot(world, 0, hooks, io);
    expect(bombTrap.mock.calls.length).toBe(0);
    expect(attack.mock.calls.length).toBe(0);
  });

  it('stops monster movement after a Pirate fireball starts combat', async () => {
    const world = newWorld(1);
    world.party.location = Location.Sosaria;
    world.x = 13;
    world.y = 10;
    placePirate(world, 31, 15, 10);
    placePirate(world, 30, 16, 10);
    vi.spyOn(world.rng, 'range').mockReturnValue(0);

    const io = new FakeIO(world.resources);
    const attack = vi.fn(async (_i: number) => {});
    const hooks: MonsterHooks = {
      attack,
      bombTrap: vi.fn(async () => {}),
      showBall: vi.fn(async () => {}),
    };

    await moveMonsters(world, io, hooks);

    expect(attack).toHaveBeenCalledTimes(1);
  });
});
