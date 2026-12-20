// NPC-aware navigation (navigate.ts): fixed townsfolk are routed around,
// movable ones are given danger squares and time to pass, and replanning
// each turn (the caller's job) handles the rest.
import { describe, expect, it } from 'vitest';
import { newWorld } from './helpers.ts';
import { isMovableNpc, navBlockers, navFirstStep, navPath, navStepAside, terrainOpen } from '../src/game/navigate.ts';
import { Behaviour } from '../src/game/monsterTable.ts';
import { MapValue } from '../src/game/tiles.ts';
import { Location } from '../src/game/party.ts';
import { MapId } from '../src/data/resources.ts';
import type { World } from '../src/game/world.ts';

function town(): World {
  const world = newWorld(5);
  world.enterMap(MapId.FirstTown);
  world.party.location = Location.Town;
  world.current.tiles.fill(MapValue.Water);
  world.monsters.bytes.fill(0);
  return world;
}

function carve(world: World, x: number, y: number): void {
  world.current.tiles[y * world.current.size + x] = MapValue.Grass;
}

function rect(world: World, x0: number, x1: number, y0: number, y1: number): void {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) carve(world, x, y);
}

function npc(world: World, slot: number, x: number, y: number, behaviour: number): void {
  const m = world.monsters;
  m.setType(slot, MapValue.Merchant);
  m.setPosition(slot, x, y);
  m.setHp(slot, behaviour);
  // Paint the occupant as the game's moveMonsters does: its display tile on the
  // map, the floor it stands on remembered underneath. Without this the square
  // still looked like plain grass, hiding the goal-square terrain rule.
  m.setTileUnder(slot, world.getXYVal(x, y));
  world.putXYVal(m.displayValue(slot), x, y);
}

const at = (x: number, y: number) => (px: number, py: number) => px === x && py === y;

describe('threat-weighted danger (pre-contact avoidance)', () => {
  function surface(seed = 5): World {
    const world = newWorld(seed);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    return world;
  }
  function creature(world: World, slot: number, type: number, x: number, y: number): void {
    const m = world.monsters;
    m.setType(slot, type);
    m.setTileUnder(slot, MapValue.Grass);
    m.setPosition(slot, x, y);
    m.setHp(slot, 0xc0);
  }

  it('pirate ring costs materially more than orc ring; ring-2 exists only on Sosaria', () => {
    const world = surface();
    creature(world, 0, MapValue.Pirate, 20, 20);
    creature(world, 1, MapValue.Orc, 10, 20);
    const { dangerCosts } = navBlockers(world);
    const pirate1 = dangerCosts.get('21,20') ?? 0;
    const orc1 = dangerCosts.get('11,20') ?? 0;
    expect(pirate1).toBeGreaterThan(orc1);
    // Weak party (default maxHP 100, no member >150): pirate contact is lethal.
    expect(pirate1).toBe(21); // 4 + exp5 + shooter4 + weak-party8
    expect(dangerCosts.get('22,20')).toBe(pirate1); // east firing ray dist 2: full weight (see ray test below)
    expect(dangerCosts.get('22,21') ?? 0).toBeGreaterThan(0); // off-ray ring-2 (half weight)
    expect(dangerCosts.get('22,21') ?? 0).toBeLessThan(pirate1);
    expect(dangerCosts.get('12,20') ?? 0).toBeGreaterThan(0); // orc ring-2 (cheaper)

    // Strong party keeps the tuned base weight to avoid starving grind XP.
    for (let m = 0; m < 4; m++) world.member(m).bytes[29] = 200; // maxHP 200 (>150)
    const strongPirate = navBlockers(world).dangerCosts.get('21,20') ?? 0;
    expect(strongPirate).toBe(13); // 4 + exp5 + shooter4

    const townWorld = town();
    creature(townWorld, 0, MapValue.Pirate, 20, 20);
    const townCosts = navBlockers(townWorld).dangerCosts;
    expect(townCosts.get('21,20')).toBe(4); // townsfolk flat cost unchanged off Sosaria
    expect(townCosts.get('22,20')).toBeUndefined(); // no ring-2 off Sosaria
  });

  it('pirate firing rays carry full weight to 3 squares; off-ray squares do not', () => {
    // Shooters (Pirate/Dragon) fire up to 3 squares along the 8 headings
    // outside combat (monsters.ts shoot); the Chebyshev rings reach only
    // ring-2. Canonical tombstones: 18 Pirate/fireball deaths on map:420,
    // every one out of combat — the party walking a coast inside the lane.
    const world = surface();
    creature(world, 0, MapValue.Pirate, 20, 20);
    const { danger, dangerCosts } = navBlockers(world);
    const w1 = dangerCosts.get('21,20') ?? 0;
    expect(w1).toBe(21); // weak party: base 13 + weak-party8
    expect(dangerCosts.get('23,20')).toBe(w1); // east ray, dist 3: full weight (was ring-2/no cost)
    expect(dangerCosts.get('23,23')).toBe(w1); // diagonal ray, dist 3
    expect(dangerCosts.get('20,17')).toBe(w1); // north ray, dist 3
    expect(danger.has('23,20')).toBe(true);
    expect(dangerCosts.get('23,21') ?? 0).toBeLessThan(w1); // off-ray dist-3 square: no ray cost
    creature(world, 1, MapValue.Orc, 40, 20);
    const orcCosts = navBlockers(world).dangerCosts;
    expect(orcCosts.get('43,20') ?? 0).toBe(0); // non-shooters have no ray
  });

  it('navPath detours around a pirate ring-1 when a clear route exists', () => {
    const world = surface();
    rect(world, 5, 35, 14, 26);
    creature(world, 0, MapValue.Pirate, 20, 20);
    world.x = 10;
    world.y = 20;
    const { dangerCosts } = navBlockers(world);
    const path = navPath(world, at(30, 20));
    expect(path).not.toBeNull();
    const maxCost = Math.max(...path!.map((p) => dangerCosts.get(`${p.x},${p.y}`) ?? 0));
    expect(maxCost).toBe(0); // detours clear of the ring-1 entirely
  });
});

describe('marked terrain', () => {
  it('routes through lava only when every living member bears the Mark of Fire', () => {
    const world = town();
    rect(world, 2, 6, 8, 12);
    rect(world, 8, 12, 8, 12);
    for (let y = 8; y <= 12; y++) world.current.tiles[y * world.current.size + 7] = MapValue.Lava;
    world.x = 3;
    world.y = 10;
    expect(navPath(world, at(11, 10))).toBeNull(); // no marks: the lava column is a wall
    for (let m = 0; m < 4; m++) world.member(m).bytes[14] |= 0x20;
    expect(navPath(world, at(11, 10))).not.toBeNull(); // Fire-marked: walkable (Exodus castle moats)
  });

  it('routes through a forcefield only when every living member bears the Mark of Force', () => {
    const world = town();
    rect(world, 2, 6, 8, 12);
    rect(world, 8, 12, 8, 12);
    for (let y = 8; y <= 12; y++) world.current.tiles[y * world.current.size + 7] = MapValue.ForceField;
    world.x = 3;
    world.y = 10;
    expect(navPath(world, at(11, 10))).toBeNull();
    for (let m = 0; m < 4; m++) world.member(m).bytes[14] |= 0x10;
    expect(navPath(world, at(11, 10))).not.toBeNull();
  });
});

describe('navigation around townsfolk', () => {
  it('routes around a stationary townsman in a corridor', () => {
    const world = town();
    rect(world, 0, 10, 5, 5);
    rect(world, 0, 10, 4, 4);
    npc(world, 0, 5, 5, Behaviour.Stationary);
    world.x = 0;
    world.y = 5;
    const path = navPath(world, at(10, 5))!;
    expect(path).not.toBeNull();
    expect(path.some((p) => p.x === 5 && p.y === 5)).toBe(false);
    expect(path.some((p) => p.y === 4)).toBe(true);
    expect(['east', 'north']).toContain(navFirstStep(world, at(10, 5))); // either shortest detour's first step
  });

  it('gives a wanderer a wide berth in open ground', () => {
    const world = town();
    rect(world, 0, 10, 2, 8);
    npc(world, 0, 5, 5, Behaviour.Wander);
    world.x = 0;
    world.y = 5;
    const { danger } = navBlockers(world);
    const path = navPath(world, at(10, 5))!;
    expect(path).not.toBeNull();
    expect(path.some((p) => p.x === 5 && p.y === 5)).toBe(false);
    expect(path.every((p) => !danger.has(`${p.x},${p.y}`))).toBe(true);
  });

  it('finds no path past a fixed blocker in a one-wide corridor, and sidesteps instead', () => {
    const world = town();
    rect(world, 0, 10, 5, 5);
    carve(world, 4, 4);
    npc(world, 0, 5, 5, Behaviour.Stationary);
    world.x = 4;
    world.y = 5;
    expect(navPath(world, at(10, 5))).toBeNull();
    expect(navStepAside(world)).toBe('north');
  });

  it('penalizes tabu squares (recently visited) instead of oscillating', () => {
    const world = town();
    rect(world, 0, 10, 2, 8);
    world.x = 5;
    world.y = 5;
    const path = navPath(world, at(10, 5), { tabu: new Set(['6,5']) })!;
    expect(path[0]).not.toEqual({ x: 6, y: 5 });
    expect(navFirstStep(world, at(10, 5))).toBe('east'); // without the tabu, straight on
  });

  it('wraps on Sosaria', () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 63;
    world.y = 10;
    expect(navPath(world, at(1, 10))).toEqual([
      { x: 0, y: 10 },
      { x: 1, y: 10 },
    ]);
    expect(navFirstStep(world, at(1, 10))).toBe('east');
  });

  it('classifies fixed and movable creatures, ignoring things that are walked onto', () => {
    const world = town();
    npc(world, 0, 1, 1, Behaviour.Stationary);
    npc(world, 1, 2, 2, Behaviour.Wander);
    npc(world, 2, 3, 3, Behaviour.Follow);
    const m = world.monsters;
    m.setType(3, MapValue.Horse);
    m.setPosition(3, 4, 4);
    expect(isMovableNpc(world, 0)).toBe(false);
    expect(isMovableNpc(world, 1)).toBe(true);
    expect(isMovableNpc(world, 2)).toBe(true);
    expect(isMovableNpc(world, 3)).toBe(false);
    const blockers = navBlockers(world);
    expect(blockers.fixed.has('1,1')).toBe(true);
    expect(blockers.movable.has('2,2')).toBe(true);
    expect(blockers.danger.has('3,3')).toBe(true); // a wanderer's next square

    const surface = newWorld(5);
    surface.monsters.bytes.fill(0);
    surface.monsters.setType(0, MapValue.Orc);
    surface.monsters.setPosition(0, 10, 10);
    surface.monsters.setHp(0, 0xc0);
    expect(isMovableNpc(surface, 0)).toBe(true);
  });

  it('can still path onto a goal square a wanderer is standing on, as a last resort', () => {
    const world = town();
    rect(world, 0, 10, 5, 5);
    npc(world, 0, 10, 5, Behaviour.Wander);
    world.x = 0;
    world.y = 5;
    const path = navPath(world, at(10, 5))!;
    expect(path[path.length - 1]).toEqual({ x: 10, y: 5 });
  });

  it('reaches a goal square a merchant stands on, judging the grass under it (default options)', () => {
    const world = town();
    rect(world, 0, 10, 5, 5);
    npc(world, 0, 10, 5, Behaviour.Wander); // a movable merchant, its tile painted over grass
    world.x = 0;
    world.y = 5;
    // The occupant's tile is really on the map (no allowMovable, not a goal: closed)...
    expect(terrainOpen(world, 10, 5, false)).toBe(false);
    // ...but a goal square is judged by the floor beneath it, so the default API reaches it.
    expect(terrainOpen(world, 10, 5, true)).toBe(true);
    const path = navPath(world, at(10, 5));
    expect(path).not.toBeNull();
    expect(path!.at(-1)).toEqual({ x: 10, y: 5 });
  });

  it('sails onto a whirlpool goal square aboard a frigate', () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Water);
    world.current.tiles[10 * world.current.size + 12] = MapValue.Whirlpool;
    world.monsters.bytes.fill(0);
    world.party.shape = 0x16;
    world.x = 9;
    world.y = 10;
    expect(navPath(world, (x, y) => world.getXYVal(x, y) === MapValue.Whirlpool)).toEqual([
      { x: 10, y: 10 },
      { x: 11, y: 10 },
      { x: 12, y: 10 },
    ]);
  });

  it('routes around a moongate that is not the goal', () => {
    const world = town();
    rect(world, 0, 10, 2, 8);
    world.current.tiles[5 * world.current.size + 5] = MapValue.MoonGate;
    world.x = 0;
    world.y = 5;
    const path = navPath(world, at(10, 5))!;
    expect(path.some((p) => p.x === 5 && p.y === 5)).toBe(false);
  });

  it('avoidEdges keeps a town route off the exit row and column', () => {
    const world = town();
    rect(world, 0, 10, 0, 6);
    world.x = 10;
    world.y = 0;
    const path = navPath(world, at(0, 6), { avoidEdges: true })!;
    // The start square itself is on the edge; every step after it must leave the edges at once.
    expect(path[0].x).toBeGreaterThan(0);
    expect(path.slice(0, -1).every((p) => p.x > 0 && p.y > 0)).toBe(true);
    expect(path[path.length - 1]).toEqual({ x: 0, y: 6 }); // the edge goal itself is allowed
  });

  it('has nowhere to sidestep when boxed in', () => {
    const world = town();
    carve(world, 5, 5);
    world.x = 5;
    world.y = 5;
    expect(navStepAside(world)).toBeNull();
  });
});
