// Level-2 autoplay driver (autojourney.ts): surface journeys, starting and
// stopping mid-game at turn boundaries, and the town routine.
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO, makeHooks } from './helpers.ts';
import {
  journeyTo,
  journeyToPlace,
  townRoutine,
  findCounterStand,
  journeyByShip,
  boardFrigate,
  sailWhirlpool,
  healerNeed,
  grocerAmount,
  autoJourneySelection,
  takeOverAutoJourney,
  orderCaptureSpots,
  isWaterDest,
  AUTO_PACE_MS,
  AUTO_SPEEDS,
  nextAutoSpeed,
  prevAutoSpeed,
  adjustAutoSpeed,
  autoSpeedLabel,
  buyHorsesAtEmporium,
  journeyToGoal,
} from '../src/game/autojourney.ts';
import { Game } from '../src/game/game.ts';
import { move, board, exit as exitCraft, PartyShape } from '../src/game/commands.ts';
import { assertNoCheats } from '../src/game/cheats.ts';
import { whirlpoolTick, type TurnHooks } from '../src/game/turn.ts';
import { MapValue } from '../src/game/tiles.ts';
import { Location } from '../src/game/party.ts';
import { MapId } from '../src/data/resources.ts';
import type { World } from '../src/game/world.ts';
import { autoSellPlan, postExoticsEquipSwaps } from '../src/game/shops.ts';

const hooks = (world: World, io: FakeIO): TurnHooks => makeHooks(world, io, { showBall: async () => {} });

function carve(world: World, x: number, y: number): void {
  world.current.tiles[y * world.current.size + x] = MapValue.Grass;
}

function rect(world: World, x0: number, x1: number, y0: number, y1: number): void {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) carve(world, x, y);
}

function surface(seed = 5): World {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
  world.autoJourney = true;
  world.autoCombat = true;
  return world;
}

describe('journeyTo', () => {
  it('walks to a destination a few squares away, a turn at a time', async () => {
    const world = surface();
    world.x = 10;
    world.y = 10;
    const io = new FakeIO(world.resources);
    const redrawsBefore = io.redraws;
    expect(await journeyTo(world, io, { x: 13, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([13, 10]);
    expect(world.party.moves).toBeGreaterThan(0); // turns really passed (endTurn ran)
    expect(io.redraws - redrawsBefore).toBeGreaterThanOrEqual(3); // each step repaints (the frozen-view live bug)
  });

  it('stops mid-game when turned off, and resumes after manual play', async () => {
    const world = surface();
    world.x = 10;
    world.y = 10;
    const io = new FakeIO(world.resources);
    let checks = 0;
    const result = await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io), {
      shouldStop: () => ++checks > 2,
    });
    expect(result).toBe('stopped');
    expect(world.x).toBe(12); // stopped between turns, party left standing there
    // Manual play resumes exactly there:
    world.autoJourney = false;
    await move(world, io, 'east');
    expect(world.x).toBe(13);
    // And turning it back on resumes the journey from there:
    world.autoJourney = true;
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([16, 10]);
  });

  it('reports dead instead of walking a corpse party onward', async () => {
    const world = surface();
    world.x = 10;
    world.y = 10;
    for (let m = 0; m < 4; m++) {
      world.member(m).status = 'D';
      world.member(m).hitPoints = 0;
    }
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 13, y: 10 }, hooks(world, io))).toBe('dead');
  });

  it('stops hurt instead of chaining into the next fight at low HP', async () => {
    const world = surface();
    world.x = 10;
    world.y = 10;
    world.member(0).hitPoints = 40; // of 100: below the 50% hurt line
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 13, y: 10 }, hooks(world, io), { stopWhenHurtBelow: 50 })).toBe('hurt');
    expect([world.x, world.y]).toEqual([10, 10]); // never took the first step toward the next fight
  });

  it('disengages on severe surface attrition (multi-low HP, caster mana broken) even without hurt-stop', async () => {
    const world = surface();
    world.x = 10;
    world.y = 10;
    // Seed-6 shape: back-to-back fights left most of the party critically low and the wizard drained.
    world.member(0).hitPoints = 25;
    world.member(1).hitPoints = 13;
    world.member(2).hitPoints = 26;
    world.member(3).hitPoints = 82;
    // Drain the wizard's mana (mana is the record field; manaOf reads it).
    for (let m = 0; m < 4; m++) world.member(m).mana = 0;
    const io = new FakeIO(world.resources);
    // No stopWhenHurtBelow: the attrition guard must still disengage.
    expect(await journeyTo(world, io, { x: 13, y: 10 }, hooks(world, io))).toBe('hurt');
    expect([world.x, world.y]).toEqual([10, 10]);
  });

  it('disengages on severe surface attrition after drain-fights (wounded party, no push-through)', async () => {
    const world = surface();
    world.x = 10;
    world.y = 10;
    // Seed-14 shape: 6 zombie fights left party depleted before the next fight.
    world.member(0).hitPoints = 20;
    world.member(1).hitPoints = 12;
    world.member(2).hitPoints = 55;
    world.member(3).hitPoints = 28;
    for (let m = 0; m < 4; m++) world.member(m).mana = 0;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 13, y: 10 }, hooks(world, io))).toBe('hurt');
    expect([world.x, world.y]).toEqual([10, 10]);
  });

  it('refuses to start inside a fight', async () => {
    const world = surface();
    world.combat = {} as unknown as World['combat'];
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 13, y: 10 }, hooks(world, io))).toBe('stopped');
  });

  it('stops when a step leaves the town (the map changed under it)', async () => {
    const { world, io } = townScene();
    world.autoJourney = true;
    world.returnX = 44;
    world.returnY = 20;
    const result = await journeyTo(world, io, { x: 0, y: 32 }, hooks(world, io));
    expect(result).toBe('stopped');
    expect(world.onSurface).toBe(true);
  });
});

describe('journeyToPlace', () => {
  it('travels to Britain and enters it', async () => {
    const world = newWorld(5);
    world.monsters.bytes.fill(0);
    world.x = 44;
    world.y = 20;
    world.autoJourney = true;
    world.autoCombat = true;
    const io = new FakeIO(world.resources);
    const out = await journeyToPlace(world, io, 'lcb', hooks(world, io)); // the town's map name is "LCB Towne"
    expect(out.result).toBe('arrived');
    expect(out.entered).toBe('town');
    expect(world.party.location).toBe(Location.Town);
  });

  it('is already arrived when starting inside the destination town', async () => {
    const { world, io } = townScene();
    world.autoJourney = true;
    const out = await journeyToPlace(world, io, 'lcb', hooks(world, io));
    expect(out.result).toBe('arrived');
    expect(out.entered).toBe('town');
    expect([world.x, world.y]).toEqual([5, 32]);
  });
});

/** A synthetic town: counters for grocer(1), healer(2), weapons(3), armour(4) and guild(5) along y=33..37. */
function townScene(): { world: World; io: FakeIO } {
  const world = newWorld(5);
  world.enterMap(MapId.FirstTown);
  world.party.location = Location.Town;
  world.current.tiles.fill(MapValue.Water);
  world.monsters.bytes.fill(0);
  rect(world, 0, 15, 30, 40);
  [33, 34, 35, 36, 37].forEach((y, i) => {
    world.current.tiles[y * world.current.size + 11] = MapValue.Wall2;
    world.current.tiles[y * world.current.size + 12] = MapValue.Merchant;
    const m = world.monsters;
    m.setType(i, MapValue.Merchant);
    m.setPosition(i, 12, y);
    m.setHp(i, 0);
  });
  world.x = 5;
  world.y = 32;
  const io = new FakeIO(world.resources);
  return { world, io };
}

function party(world: World, specs: [string, number, number][]): void {
  specs.forEach(([career, weapon, armour], m) => {
    const p = world.member(m);
    p.bytes[23] = career.charCodeAt(0);
    p.bytes[48] = weapon;
    p.bytes[40] = armour;
    p.status = 'G';
    p.hitPoints = p.maxHitPoints;
  });
}

describe('transport: frigates and the whirlpool', () => {
  /** Two shores with water between, a frigate at the east end of the home shore. */
  function coast(seed = 5): World {
    const world = surface(seed);
    world.current.tiles.fill(MapValue.Water);
    rect(world, 2, 6, 10, 10);
    rect(world, 18, 22, 10, 10);
    world.current.tiles[10 * world.current.size + 6] = MapValue.Frigate;
    world.windEnabled = false;
    world.x = 3;
    world.y = 10;
    return world;
  }

  it('boards a frigate, sails across, disembarks and walks ashore', async () => {
    const world = coast();
    const io = new FakeIO(world.resources);
    expect(await journeyByShip(world, io, { x: 20, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([20, 10]);
    expect(world.party.shape).toBe(0x7e); // on foot again; the frigate waits at the beach square
    expect([...world.current.tiles]).toContain(MapValue.Frigate);
  });

  it('sails through the whirlpool to Ambrosia', async () => {
    const world = coast();
    world.current.tiles[10 * world.current.size + 12] = MapValue.Whirlpool;
    world.whirlpool = { x: 12, y: 10, dx: 1, dy: 0 };
    const io = new FakeIO(world.resources);
    const h = hooks(world, io);
    h.goWhirlpool = async () => {
      world.enterMap(421);
      world.party.location = Location.Ambrosia;
      world.party.shape = 0x7e;
      world.x = 32;
      world.y = 54;
    };
    expect(await sailWhirlpool(world, io, h)).toBe('arrived');
    expect(world.party.location).toBe(Location.Ambrosia);
  });

  it('sails to a beach inland destinations can be walked to from', async () => {
    const world = surface();
    world.current.tiles.fill(MapValue.Water);
    rect(world, 2, 6, 10, 10);
    rect(world, 18, 24, 8, 12); // a land block: its centre is not beside water
    world.current.tiles[10 * world.current.size + 6] = MapValue.Frigate;
    world.windEnabled = false;
    world.x = 3;
    world.y = 10;
    const io = new FakeIO(world.resources);
    expect(await journeyByShip(world, io, { x: 21, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([21, 10]);
  });

  it('sails to the whirlpool by its square when no whirlpool tile is drawn', async () => {
    const world = coast();
    world.whirlpool = { x: 12, y: 10, dx: 1, dy: 0 }; // coords only: the tile is drawn by idle ticks, which a driver never waits through
    const io = new FakeIO(world.resources);
    const h = hooks(world, io);
    h.goWhirlpool = async () => {
      world.enterMap(421);
      world.party.location = Location.Ambrosia;
      world.party.shape = 0x7e;
      world.x = 32;
      world.y = 54;
    };
    expect(await sailWhirlpool(world, io, h)).toBe('arrived');
    expect(world.party.location).toBe(Location.Ambrosia);
  });

  it('captures an Ambrosian pirate to sail home through its whirlpool', async () => {
    const world = newWorld(5);
    world.enterMap(421);
    world.party.location = Location.Ambrosia;
    world.current.tiles.fill(MapValue.Water);
    rect(world, 28, 36, 50, 56); // the arrival island
    world.current.tiles[58 * world.current.size + 32] = MapValue.Whirlpool;
    world.monsters.bytes.fill(0);
    const m = world.monsters;
    m.setType(0, MapValue.Pirate);
    m.setTileUnder(0, MapValue.Water);
    m.setPosition(0, 38, 58);
    m.setHp(0, 0xc0); // Attack behaviour, as Ambrosia's pirates come
    world.current.tiles[58 * world.current.size + 38] = MapValue.Pirate;
    world.x = 32;
    world.y = 54;
    for (let i = 0; i < 4; i++) {
      const p = world.member(i);
      p.bytes[28] = 1;
      p.bytes[29] = 0x90;
      p.hitPoints = 400;
      p.bytes[48] = 6;
      p.bytes[40] = 4;
      p.status = 'G';
    }
    world.autoJourney = true;
    world.autoCombat = true;
    const io = new FakeIO(world.resources);
    const h = hooks(world, io);
    h.goWhirlpool = async () => {
      world.returnToSurface();
      world.party.location = Location.Sosaria;
      world.party.shape = 0x16;
    };
    expect(await sailWhirlpool(world, io, h)).toBe('arrived');
    expect(world.party.location).toBe(Location.Sosaria);
    expect(world.party.shape).toBe(0x16);
  });

  it('waits out a headwind and sails on when the wind shifts', async () => {
    const world = surface();
    world.current.tiles.fill(MapValue.Water);
    rect(world, 2, 6, 8, 12); // home shore
    rect(world, 18, 22, 8, 12); // far shore
    rect(world, 7, 16, 9, 9); // channel walls: no room to tack, and no walkway to the far shore
    rect(world, 7, 16, 11, 11);
    world.current.tiles[10 * world.current.size + 7] = MapValue.Frigate; // in the channel mouth: east is the only way out
    world.x = 3;
    world.y = 10;
    world.windEnabled = true;
    world.windDirection = 2; // east wind: the eastward crossing is against it...
    world.windTimer = 45; // ...past one attempt's patience, inside the retry wait
    const io = new FakeIO(world.resources);
    expect(await journeyByShip(world, io, { x: 20, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([20, 10]);
  });

  it('beaches by a door-walled shrine and unlocks in', async () => {
    const world = surface();
    world.current.tiles.fill(MapValue.Water);
    rect(world, 2, 6, 8, 12);
    rect(world, 18, 24, 8, 12);
    for (let y = 8; y <= 12; y++) {
      world.current.tiles[y * world.current.size + 21] = MapValue.Wall2;
      world.current.tiles[y * world.current.size + 25] = MapValue.Wall2;
    }
    for (let x = 21; x <= 25; x++) {
      world.current.tiles[7 * world.current.size + x] = MapValue.Wall2;
      world.current.tiles[13 * world.current.size + x] = MapValue.Wall2;
    }
    world.current.tiles[10 * world.current.size + 21] = MapValue.LetterI; // the shrine room's only door
    world.current.tiles[10 * world.current.size + 6] = MapValue.Frigate;
    world.windEnabled = false;
    world.party.keys = 1;
    world.x = 3;
    world.y = 10;
    const io = new FakeIO(world.resources);
    expect(await journeyByShip(world, io, { x: 23, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([23, 10]);
  });

  it('captures a pirate frigate when no unmanned frigate lies on Sosaria', async () => {
    const world = coast();
    world.current.tiles[10 * world.current.size + 6] = MapValue.Grass; // no frigate tile anywhere
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 1;
      p.bytes[29] = 0x90; // 400 max HP: ship help sends a pirate only past 150
      p.hitPoints = 400;
      p.bytes[48] = 6;
      p.bytes[40] = 4;
      p.status = 'G';
    }
    const io = new FakeIO(world.resources);
    expect(await boardFrigate(world, io, hooks(world, io))).toBe('arrived');
    expect(world.party.shape).toBe(0x16); // aboard the captured pirate's frigate
  });

  it('with a destHint, captures the frigate near the destination water, not beside the party', async () => {
    // Canonical Ambrosia entries (12/40 pooled, 0 cards banked): the party
    // boards at the NE coast beside the prepare town, then sails ~99 steps
    // to the whirlpool at (2,62) through trailing-pirate volleys and
    // hurt-stops mid-ocean every attempt. With a destination hint the
    // capture spots must order by distance to the destination instead:
    // walk to the west shore, capture there, short sail. Old ordering
    // (nearest pirate to the party) captures beside the party in the east.
    const world = surface(5);
    for (let y = 0; y < 20; y++) for (let x = 44; x < 64; x++) world.current.tiles[y * world.current.size + x] = MapValue.Water; // NE ocean
    for (let y = 57; y < 64; y++) for (let x = 0; x < 6; x++) world.current.tiles[y * world.current.size + x] = MapValue.Water; // SW ocean incl. whirlpool (2,62)
    world.windEnabled = false;
    world.x = 40;
    world.y = 10;
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 2;
      p.bytes[29] = 0x58; // 600 max HP (ambrosia-gate party): ship help sends a pirate only past 150
      p.hitPoints = 600;
      p.bytes[48] = 15; // exotics, as at the real ambrosia gate
      p.bytes[40] = 7;
      p.status = 'G';
    }
    const io = new FakeIO(world.resources);
    expect(await boardFrigate(world, io, hooks(world, io), { destHint: { x: 2, y: 62 } })).toBe('arrived');
    expect(world.party.shape).toBe(0x16); // aboard the captured pirate's frigate
    expect(world.x).toBeLessThan(10); // captured at the WEST shore, beside the whirlpool
    expect(world.y).toBeGreaterThan(50);
  }, 180000);

  it('sails with the wind simulated: calm and following winds cross, a headwind gives up', async () => {
    for (const [wind, arrived] of [
      [0, true], // calm
      [4, true], // west wind: east runs before it
      [2, false], // east wind: dead ahead, the crossing is given up aboard
    ] as const) {
      const world = coast();
      world.windEnabled = true;
      world.windDirection = wind;
      world.windTimer = 100000; // hold the wind for the crossing
      const io = new FakeIO(world.resources);
      const result = await journeyByShip(world, io, { x: 20, y: 10 }, hooks(world, io));
      if (arrived) {
        expect(result).toBe('arrived');
        expect([world.x, world.y]).toEqual([20, 10]);
        expect(world.party.shape).toBe(0x7e); // ashore on the far beach, on foot
      } else {
        expect(result).toBe('unreachable');
        expect(world.party.shape).toBe(0x16); // still aboard the frigate she boarded
      }
    }
  }, 60000); // the held-headwind case now waits out six sail attempts (wind retries)

  it('chases a whirlpool that drifts between turns, and is carried through when caught', async () => {
    const world = coast();
    world.current.tiles[10 * world.current.size + 12] = MapValue.Whirlpool;
    world.whirlpool = { x: 12, y: 10, dx: 1, dy: 0 };
    world.whirlpoolTimer = 1; // the first idle tick between turns moves it
    const io = new FakeIO(world.resources);
    const h = hooks(world, io);
    h.goWhirlpool = async () => {
      world.enterMap(421);
      world.party.location = Location.Ambrosia;
      world.party.shape = 0x7e;
      world.x = 32;
      world.y = 54;
    };
    // The idle ticks of a real game drift the whirlpool between commands:
    // stand in for them at each turn's ageing, as game.ts's waits do.
    let farthest = 12;
    const updateStats = io.updateStats.bind(io);
    io.updateStats = () => {
      updateStats();
      void whirlpoolTick(world, io, h);
      farthest = Math.max(farthest, world.whirlpool.x);
    };
    expect(await sailWhirlpool(world, io, h)).toBe('arrived');
    expect(farthest).toBeGreaterThan(12); // the goal moved while the ship sailed for it
    expect(world.party.location).toBe(Location.Ambrosia);
  });
});

describe('capture spot ordering', () => {
  const wrap64 = (from: number, to: number) => {
    let d = to - from;
    if (d > 32) d -= 64;
    if (d < -32) d += 64;
    return d;
  };
  // Two waiting coasts: one beside the pirate, one beside the destination.
  const order = (
    destHint: { x: number; y: number },
    destIsWater: boolean,
    near: { x: number; y: number }[] = [{ x: 10, y: 3 }],
    destComp: Set<string> | null = new Set(['10,3', '10,6', '50,6']),
  ) => {
    const spots = [
      { x: 10, y: 6, walk: 4 },
      { x: 50, y: 6, walk: 40 },
    ];
    orderCaptureSpots(spots, near, { destHint, destComp, destIsWater, wrapDelta: wrap64 });
    return spots.map((s) => s.x);
  };

  it('water destination (the whirlpool entry sail): orders by destination distance, not pirate proximity', () => {
    expect(order({ x: 50, y: 3 }, true)).toEqual([50, 10]);
  });

  // The dig-capture guard: both exotic sites are LAND destinations, and
  // ordering them by destination instead of pirate proximity failed the
  // A/B seeds (2/3 exotics).
  it('land destination (a dig site): keeps pirate proximity', () => {
    expect(order({ x: 0x13, y: 0x2c }, false)).toEqual([10, 50]); // armour site (19,44)
    expect(order({ x: 0x21, y: 0x03 }, false)).toEqual([10, 50]); // weapon site (33,3)
  });

  it('land destination with no pirate out: falls back to walking distance', () => {
    expect(order({ x: 0x13, y: 0x2c }, false, [])).toEqual([10, 50]);
  });

  it('a pirate outside the destination water is not waited for', () => {
    // In-lake pirate at 50,3 vs out-of-lake one at 10,3: the near shore of
    // the out-of-lake pirate must sort last, or the capture happens on a lake
    // the crossing cannot use.
    expect(
      order(
        { x: 50, y: 20 },
        false,
        [
          { x: 10, y: 3 },
          { x: 50, y: 3 },
        ],
        new Set(['50,3', '50,6']),
      ),
    ).toEqual([50, 10]);
  });

  it('a drawn whirlpool tile or a left frigate still counts as a water destination', () => {
    // On Ambrosia the whirlpool is a map tile (MapValue.Whirlpool), not open
    // water: a Water-only check would silently drop the destination ordering
    // on the homeward sail.
    const world = surface();
    const at = (v: number) => {
      world.current.tiles[5 * world.current.size + 5] = v;
      return isWaterDest(world, { x: 5, y: 5 });
    };
    expect(at(MapValue.Water)).toBe(true);
    expect(at(MapValue.Whirlpool)).toBe(true);
    expect(at(MapValue.Frigate)).toBe(true);
    expect(at(MapValue.Grass)).toBe(false);
    expect(isWaterDest(world, undefined)).toBe(false);
  });
});

describe('townRoutine', () => {
  it('finds the real LCB healer stand (its counter tile is Wall, not Wall2)', () => {
    const world = newWorld(5);
    world.enterMap(MapId.FirstTown);
    world.party.location = Location.Town;
    expect(findCounterStand(world, 2)).toMatchObject({ x: 17, y: 10, dx: 0, dy: 1 });
  });

  it('keeps a resurrection reserve: no guild, food or upgrades while a raising is unaffordable', async () => {
    const { world, io } = townScene();
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.member(3).status = 'D';
    world.member(3).hitPoints = 0;
    world.autoJourney = true;
    world.resurrectionReserveMode = 'auto'; // pin the legacy reserve explicitly (default is now off)
    world.party.gold = 300; // resurrection costs 500: not yet affordable
    world.party.keys = 0;
    world.party.torches = 0;
    world.party.food = 150; // fed enough that the reserve (not hunger) governs the grocer
    const result = await townRoutine(world, io, hooks(world, io));
    expect(result.stopped).toBe(false);
    expect(world.party.gold).toBe(300); // nothing spent the reserve away
    expect(result.actions).not.toContain('guild supplies');
    expect(result.actions).not.toContain('bought food');
    expect(result.actions.join(' ')).not.toContain('auto-upgraded');
  });

  it('reserve off (default): the same dead-member purse buys guild supplies instead of holding back', async () => {
    const { world, io } = townScene();
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.member(3).status = 'D';
    world.member(3).hitPoints = 0;
    world.autoJourney = true; // resurrectionReserveMode defaults to 'off'
    world.party.gold = 300;
    world.party.keys = 0;
    world.party.torches = 0;
    world.party.food = 150;
    const result = await townRoutine(world, io, hooks(world, io));
    expect(result.stopped).toBe(false);
    expect(result.actions).toContain('guild supplies');
    expect(world.party.keys).toBeGreaterThan(0);
  });

  it('post-exotics liquidation: swaps, sells to keepers, gold delta exact, labelled', async () => {
    const { world, io } = townScene();
    party(world, [
      ['T', 6, 3],
      ['F', 5, 3],
      ['C', 15, 7],
      ['W', 15, 7],
    ]);
    world.autoJourney = true;
    world.party.surfaceX = 37; // Dawn full stock for the sell loops
    world.party.setWeapons(15, 2);
    world.party.setArmour(7, 2);
    world.party.setWeapons(6, 3);
    world.party.setWeapons(1, 7);
    world.party.setArmour(2, 3);
    world.party.gold = 2000;
    world.party.food = 400;
    world.party.keys = 5;
    world.party.torches = 10;
    // Expected proceeds: swaps first (idempotent when the routine re-runs them).
    postExoticsEquipSwaps(world);
    const expected = [...autoSellPlan(world, true), ...autoSellPlan(world, false)].reduce((s, x) => s + x.proceeds, 0);
    expect(expected).toBeGreaterThan(0);
    const goldBefore = world.party.gold;
    const result = await townRoutine(world, io, hooks(world, io), {
      foodTarget: 400,
      keysTarget: 5,
      torchesTarget: 10,
      powdersTarget: 0,
      gemsTarget: 0,
    });
    expect(result.stopped).toBe(false);
    expect(result.actions.some((a) => a.startsWith('post-exotics liquidation'))).toBe(true);
    expect(world.party.gold).toBe(goldBefore + expected); // nothing else spent: targets met, nobody hurt, no upgrades past exotic
    expect(world.party.gear(true, 6)).toBe(0); // swords all sold
    expect(world.party.gear(false, 2)).toBe(0); // leather all sold
    expect(world.party.gear(true, 1)).toBeLessThanOrEqual(4); // daggers kept <= 4
    for (let m = 0; m < 4; m++) expect(world.member(m).bytes[40]).toBe(7);
  }, 180000);

  it('heals even when the healer merchant has wandered off his counter', async () => {
    const { world, io } = townScene();
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.member(0).hitPoints = Math.floor(world.member(0).maxHitPoints * 0.3); // badly hurt: healerNeed '2'
    world.party.gold = 1000;
    world.party.food = 500;
    world.autoJourney = true;
    world.autoCombat = true;
    // Displace the healer merchant (slot 1, home (12,34)) a few tiles away
    // and let him wander: merchant-relative stand finding loses him, and a
    // routine that gives up at the first failed attempt never heals.
    const m = world.monsters;
    world.putXYVal(MapValue.Floor, 12, 34);
    m.setPosition(1, 14, 32);
    m.setTileUnder(1, MapValue.Floor);
    m.setHp(1, 0x40); // Wander
    world.putXYVal(MapValue.Merchant, 14, 32);
    expect(findCounterStand(world, 2)).toBeNull();
    const result = await townRoutine(world, io, hooks(world, io));
    expect(result.stopped).toBe(false);
    expect(result.actions).toContain('healer');
    expect(world.member(0).hitPoints).toBeGreaterThan(world.member(0).maxHitPoints * 0.9);
  }, 120000);

  it('finds the counter stands by shop number', () => {
    const { world } = townScene();
    expect(findCounterStand(world, 3)).toMatchObject({ x: 10, y: 35, dx: 1, dy: 0 });
    expect(findCounterStand(world, 1)).toMatchObject({ x: 10, y: 33 });
    expect(findCounterStand(world, 6)).toBeNull();
  });

  it('sells spares, heals, stocks up, feeds and upgrades, from wherever the party stands', async () => {
    const { world, io } = townScene();
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.member(3).status = 'P';
    world.party.gold = 1000;
    world.party.food = 10;
    world.party.setWeapons(6, 3);
    world.autoJourney = true;
    world.autoCombat = true;

    const result = await townRoutine(world, io, hooks(world, io));
    expect(result.stopped).toBe(false);
    expect(result.actions).toContain('sold spare weapons');
    expect(result.actions).toContain('healer');
    expect(result.actions).toContain('guild supplies');
    expect(result.actions).toContain('bought food');
    expect(result.actions).toContain('auto-upgraded weapons');
    expect(world.member(3).status).toBe('G'); // the healer cured the poison
    expect(world.member(0).bytes[48]).toBe(7); // fighters readied the 2-H sword
    expect(world.member(1).bytes[48]).toBe(7);
    expect(world.party.food).toBeGreaterThanOrEqual(90);
    expect(world.party.keys).toBeGreaterThanOrEqual(5);
    expect(world.party.gold).toBeGreaterThanOrEqual(0);
    expect(world.party.location).toBe(Location.Town); // never wandered out mid-routine

    // Re-running after manual play re-derives needs: weapons are done (no-op there),
    // while armour continues once the now-surplus swords have been sold.
    const again = await townRoutine(world, io, hooks(world, io));
    expect(again.actions.filter((a) => a.includes('auto-upgraded weapons'))).toEqual([]);
  });

  it('refuses to run outside a town, or inside a fight', async () => {
    const { world, io } = townScene();
    world.party.location = Location.Sosaria;
    world.autoJourney = true;
    expect((await townRoutine(world, io, hooks(world, io))).stopped).toBe(true);
  });

  it('takes Lord British’s level-ups in his castle', async () => {
    const world = newWorld(5);
    world.enterMap(MapId.LordBritishCastle);
    world.party.location = Location.Castle;
    world.current.tiles.fill(MapValue.Water);
    world.monsters.bytes.fill(0);
    rect(world, 0, 15, 28, 36);
    const m = world.monsters;
    m.setType(0, MapValue.LordBritish);
    m.setPosition(0, 12, 32);
    m.setHp(0, 0);
    world.x = 5;
    world.y = 32;
    party(world, [
      ['F', 7, 4],
      ['W', 0, 4],
      ['W', 0, 4],
      ['W', 0, 4],
    ]);
    for (let i = 1; i <= 15; i++) world.party.setWeapons(i, 0);
    for (let i = 1; i <= 7; i++) world.party.setArmour(i, 0);
    const p = world.member(0);
    p.bytes[28] = 0;
    p.bytes[29] = 100; // 100 max hit points
    p.hitPoints = 100;
    p.bytes[30] = 1; // level 2 on paper: due a level at Lord British
    world.party.food = 100;
    world.party.gold = 0;
    world.autoJourney = true;
    const io = new FakeIO(world.resources);
    const result = await townRoutine(world, io, hooks(world, io));
    expect(result.actions).toContain('Lord British: level raised');
    expect(world.member(0).maxHitPoints).toBe(200);
  });

  it('runs from the Game loop while the flag is on, then hands back to manual play', async () => {
    const { world, io } = townScene();
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.party.gold = 1000;
    world.party.food = 10;
    world.party.setWeapons(6, 3);
    world.autoJourney = true;
    world.autoJourneyDestination = { kind: 'town' };
    io.keyProvider = () => {
      world.done = true;
      return ' ';
    };
    await new Game(world, io, { save: () => true }).run();
    expect(world.autoJourney).toBe(false);
    expect(world.autoJourneyDestination).toBeNull();
    expect(world.member(0).bytes[48]).toBe(7);
    expect(io.output).toMatch(/Town routine\s+done\./); // wrapped at the message area's 16 columns
  });
});

describe('journey bumps, wind and doors', () => {
  it('detours around a homing monster in open field instead of bump-fighting it (avoidance)', async () => {
    const world = surface();
    world.x = 10;
    world.y = 10;
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 0x01;
      p.bytes[29] = 0x90;
      p.hitPoints = 400;
      p.bytes[48] = 6;
      p.bytes[40] = 4;
    }
    const mon = world.monsters;
    mon.setType(0, MapValue.Orc);
    mon.setPosition(0, 12, 10);
    mon.setHp(0, 0xc0);
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 14, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([14, 10]);
    expect(io.output).not.toContain('VICTORY'); // avoided contact entirely (bump fights remain covered by the harvest tests)
    expect(mon.type(0)).toBe(MapValue.Orc); // the orc lives: detoured around, not fought
  });

  it('gives up at a keyless door instead of bumping it forever', async () => {
    const world = surface();
    for (let y = 0; y < 64; y++) world.current.tiles[y * world.current.size + 5] = MapValue.Water;
    world.current.tiles[10 * world.current.size + 5] = MapValue.LetterI;
    world.party.keys = 0;
    world.x = 3;
    world.y = 10;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 5, y: 10 }, hooks(world, io))).toBe('unreachable');
    expect([world.x, world.y]).toEqual([4, 10]);
  });

  it('walks through a locked door on the way (keys permitting)', async () => {
    const world = surface();
    for (let y = 0; y < 64; y++) {
      world.current.tiles[y * world.current.size + 5] = MapValue.Water;
      world.current.tiles[y * world.current.size + 10] = MapValue.Water;
    }
    world.current.tiles[10 * world.current.size + 5] = MapValue.LetterI; // the only way into x6..9
    world.party.keys = 1;
    world.x = 3;
    world.y = 10;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 8, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([8, 10]);
    expect(world.party.keys).toBe(0); // the door took the key
  });

  it('detours to loot the chest a bumped monster leaves behind', async () => {
    const world = surface();
    party(world, [
      ['F', 6, 4],
      ['F', 6, 4],
      ['C', 2, 4],
      ['W', 1, 4],
    ]);
    for (let x = 0; x < 64; x++) {
      world.current.tiles[9 * world.current.size + x] = MapValue.Water; // a one-wide corridor
      world.current.tiles[11 * world.current.size + x] = MapValue.Water;
    }
    for (let y = 0; y < 64; y++) world.current.tiles[y * world.current.size + 5] = MapValue.Water; // no wrap-around escape
    const m = world.monsters;
    m.setType(0, MapValue.Orc);
    m.setTileUnder(0, MapValue.Grass);
    m.setPosition(0, 13, 10);
    m.setHp(0, 0xc0);
    world.x = 12;
    world.y = 10;
    world.member(2).mana = 50; // cleric can cast Safe Chest (Appar Unem)
    const goldBefore = world.party.gold;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    expect([world.x, world.y]).toEqual([16, 10]);
    const left = world.getXYVal(13, 10);
    expect(left < MapValue.Chest || left > MapValue.Chest + 3).toBe(true); // the chest was opened
    expect(world.party.gold).toBeGreaterThan(goldBefore); // and looted (>=30 gold; a bomb trap is seed-dependent but rare)
  });

  it('loots a chest tile stepped on along the way', async () => {
    const world = surface();
    party(world, [
      ['F', 6, 4],
      ['F', 6, 4],
      ['C', 2, 4],
      ['W', 1, 4],
    ]);
    world.current.tiles[10 * world.current.size + 13] = MapValue.Chest;
    world.x = 10;
    world.y = 10;
    world.member(2).mana = 50; // cleric can cast Safe Chest (Appar Unem)
    const goldBefore = world.party.gold;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    const left = world.getXYVal(13, 10);
    expect(left < MapValue.Chest || left > MapValue.Chest + 3).toBe(true);
    expect(world.party.gold).toBeGreaterThan(goldBefore);
  });

  it('skips a chest nobody can Safe-Chest and the party cannot survive opening', async () => {
    const world = surface();
    party(world, [
      ['F', 6, 4],
      ['F', 6, 4],
      ['C', 2, 4],
      ['W', 1, 4],
    ]);
    for (let m = 0; m < 4; m++) world.member(m).mana = 0; // no Safe Chest caster
    world.member(0).hitPoints = 50; // everyone at/below the max bomb roll (127 on the surface)
    world.current.tiles[10 * world.current.size + 13] = MapValue.Chest;
    world.x = 10;
    world.y = 10;
    const goldBefore = world.party.gold;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    expect(world.getXYVal(13, 10)).toBe(MapValue.Chest); // left shut for a later, healthier visit
    expect(world.party.gold).toBe(goldBefore);
    expect(world.member(0).hitPoints).toBe(50); // untouched: no trap was rolled
  });

  /** A chest on the east path with the given classes/HP/mana; journey target past it. */
  function chestPathScene(specs: [string, number, number][], hp: number, mana: number) {
    const world = surface();
    party(world, specs);
    for (let m = 0; m < 4; m++) {
      world.member(m).hitPoints = hp;
      world.member(m).mana = mana;
    }
    world.current.tiles[10 * world.current.size + 13] = MapValue.Chest;
    world.x = 10;
    world.y = 10;
    return world;
  }

  it('Safe Chest path: cleric casts Appar Unem (mana spent, no trap damage, gold gained)', async () => {
    const world = chestPathScene(
      [
        ['F', 6, 4],
        ['F', 6, 4],
        ['C', 2, 4],
        ['W', 1, 4],
      ],
      100,
      50,
    );
    world.rng.range = (_min: number, max: number) => max; // Appar roll succeeds; loot roll maxes
    const goldBefore = world.party.gold;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    expect(world.getXYVal(13, 10)).not.toBe(MapValue.Chest);
    expect(world.party.gold).toBeGreaterThan(goldBefore);
    expect(world.member(2).mana).toBe(45); // Appar Unem paid 5 — the safe path was taken
    for (let m = 0; m < 4; m++) expect(world.member(m).hitPoints).toBe(100); // no trap damage
  });

  it('Safe Chest fizzle retries: first Appar fizzles, the retry opens (mana 5 per attempt)', async () => {
    const world = chestPathScene(
      [
        ['F', 6, 4],
        ['F', 6, 4],
        ['C', 2, 4],
        ['W', 1, 4],
      ],
      100,
      50,
    );
    let fizzled = false;
    world.rng.range = (min: number, max: number) => {
      if (min === 0 && max === 255 && !fizzled) {
        fizzled = true;
        return 0; // first Appar Unem roll: (0 & 3) === 0 -> fizzle, chest intact
      }
      return max;
    };
    const goldBefore = world.party.gold;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    expect(world.getXYVal(13, 10)).not.toBe(MapValue.Chest);
    expect(world.party.gold).toBeGreaterThan(goldBefore);
    expect(world.member(2).mana).toBe(40); // two attempts paid
  });

  it('no cleric but everyone above the max bomb roll: normal open proceeds', async () => {
    const world = chestPathScene(
      [
        ['F', 6, 4],
        ['F', 6, 4],
        ['F', 6, 4],
        ['W', 1, 4],
      ],
      200,
      0,
    );
    world.rng.range = (_min: number, max: number) => max;
    const goldBefore = world.party.gold;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    expect(world.getXYVal(13, 10)).not.toBe(MapValue.Chest);
    expect(world.party.gold).toBeGreaterThan(goldBefore);
  });

  it('FULLMP cleric with 0 mana still casts Safe Chest (manaOf gate)', async () => {
    const world = chestPathScene(
      [
        ['F', 6, 4],
        ['F', 6, 4],
        ['C', 2, 4],
        ['W', 1, 4],
      ],
      100,
      0,
    );
    world.cheats.fullMp = true;
    world.rng.range = (_min: number, max: number) => max;
    const goldBefore = world.party.gold;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 16, y: 10 }, hooks(world, io))).toBe('arrived');
    expect(world.getXYVal(13, 10)).not.toBe(MapValue.Chest);
    expect(world.party.gold).toBeGreaterThan(goldBefore);
    expect(world.member(2).mana).toBe(94); // FULLMP topped to 99, Appar paid 5
  });

  it('cannot sail east into an east wind', async () => {
    const world = surface();
    world.current.tiles.fill(MapValue.Water);
    world.party.shape = 0x16;
    world.windEnabled = true;
    world.windDirection = 2; // east
    world.windTimer = 100000;
    world.x = 5;
    world.y = 10;
    const io = new FakeIO(world.resources);
    expect(await journeyTo(world, io, { x: 10, y: 10 }, hooks(world, io), { maxSteps: 300 })).toBe('unreachable');
  });
});

describe('town policy helpers', () => {
  it('healerNeed follows ashes > dead > poisoned > badly hurt', () => {
    const world = newWorld(5);
    for (let m = 0; m < 4; m++) world.member(m).status = 'G';
    world.member(0).status = 'P';
    world.member(1).status = 'D';
    world.member(2).status = 'A';
    world.member(3).hitPoints = 1;
    expect(healerNeed(world)).toBe('4');
    world.member(2).status = 'G';
    expect(healerNeed(world)).toBe('3');
    world.member(1).status = 'G';
    expect(healerNeed(world)).toBe('1');
    world.member(0).status = 'G';
    expect(healerNeed(world)).toBe('2');
    world.member(3).hitPoints = Math.floor(world.member(3).maxHitPoints * 0.6); // below the 70% heal line
    expect(healerNeed(world)).toBe('2');
    world.member(3).hitPoints = Math.floor(world.member(3).maxHitPoints * 0.8); // above it: no mend owed
    expect(healerNeed(world)).toBeNull();
    world.member(3).hitPoints = world.member(3).maxHitPoints;
    expect(healerNeed(world)).toBeNull();
  });

  it('grocerAmount is capped by need, gold and room', () => {
    const world = newWorld(5);
    world.party.food = 10;
    world.party.gold = 50;
    expect(grocerAmount(world, 100)).toBe(50);
    world.party.gold = 1000;
    expect(grocerAmount(world, 100)).toBe(90);
    expect(grocerAmount(world, 5)).toBe(0);
  });
});

describe('picker selection and takeover', () => {
  const places = [{ name: 'Britain' }, { name: 'Yew' }];
  it('maps indices with and without the town entry, and cancel to null', () => {
    expect(autoJourneySelection(-1, true, places)).toBeNull();
    expect(autoJourneySelection(0, true, places)).toEqual({ kind: 'off' });
    expect(autoJourneySelection(1, true, places)).toEqual({ kind: 'autoplay' });
    expect(autoJourneySelection(2, true, places)).toEqual({ kind: 'town' });
    expect(autoJourneySelection(3, true, places)).toEqual({ kind: 'place', name: 'Britain' });
    expect(autoJourneySelection(2, false, places)).toEqual({ kind: 'place', name: 'Britain' });
    expect(autoJourneySelection(9, false, places)).toBeNull();
  });

  it('auto speed cycles through strictly faster paces back to the start, defaulting to normal', () => {
    let speed: (typeof AUTO_SPEEDS)[number] = 'slow';
    const seen: string[] = [speed];
    for (let i = 0; i < AUTO_SPEEDS.length; i++) {
      speed = nextAutoSpeed(speed);
      seen.push(speed);
    }
    expect(seen).toEqual(['slow', 'normal', 'fast', 'instant', 'slow']);
    const paces = AUTO_SPEEDS.map((s) => AUTO_PACE_MS[s]);
    expect(paces).toEqual([400, 160, 40, 0]);
    expect(paces[0]).toBeGreaterThan(paces[1]);
    expect(paces[1]).toBeGreaterThan(paces[2]);
    expect(paces[2]).toBeGreaterThan(paces[3]);
    expect(autoSpeedLabel('instant')).toBe('Instant');
    const world = newWorld(5);
    expect(world.autoSpeed).toBe('normal'); // session default: a resumed game starts manual-paced
    expect(AUTO_PACE_MS[world.autoSpeed]).toBe(160); // the pace Game.runAutoJourney reads
  });

  it('live [ ] keys adjust speed only while running and not in combat', () => {
    const world = newWorld(5);
    expect(prevAutoSpeed('slow')).toBe('instant');
    expect(adjustAutoSpeed(world, ']')).toBe(false); // not running: ordinary keys
    expect(world.autoSpeed).toBe('normal');
    world.autoJourneyRunning = true;
    expect(adjustAutoSpeed(world, ']')).toBe(true);
    expect(world.autoSpeed).toBe('fast');
    expect(adjustAutoSpeed(world, '[')).toBe(true);
    expect(world.autoSpeed).toBe('normal');
    expect(adjustAutoSpeed(world, '8')).toBe(false); // movement keys still take over elsewhere
    expect(world.autoSpeed).toBe('normal');
    world.combat = {} as unknown as World['combat'];
    expect(adjustAutoSpeed(world, ']')).toBe(false); // in combat [ ] are snap-target shoulders
    expect(world.autoSpeed).toBe('normal');
  });

  it('takeover clears the flag and the callback exactly once, only while running', () => {
    const world = newWorld(5);
    let calls = 0;
    world.onAutoJourneyChange = () => calls++;
    expect(takeOverAutoJourney(world)).toBe(false);
    world.autoJourney = true; // armed from the Pause picker, menu still open: not a journey yet
    expect(takeOverAutoJourney(world)).toBe(false);
    expect(world.autoJourney).toBe(true);
    expect(calls).toBe(0);
    world.autoJourneyRunning = true; // Game.runAutoJourney is driving now
    expect(takeOverAutoJourney(world)).toBe(true);
    expect(world.autoJourney).toBe(false);
    expect(calls).toBe(1);
    expect(takeOverAutoJourney(world)).toBe(false);
    expect(calls).toBe(1);
  });

  it('a picker-armed journey survives menu keypresses, runs marked, and unmarks after', async () => {
    const { world, io } = townScene();
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.member(3).status = 'P'; // poisoned: the healer stage journeys (and paces) for certain
    world.party.gold = 1000;
    world.party.food = 10;
    world.autoJourney = true;
    world.autoJourneyDestination = { kind: 'town' };
    expect(world.autoJourneyRunning).toBe(false);
    expect(takeOverAutoJourney(world)).toBe(false); // the picker's own keypresses: not a takeover
    expect(world.autoJourney).toBe(true);
    let sawRunning = false;
    let tookOver = false;
    const pause = io.pause.bind(io);
    io.pause = async () => {
      sawRunning ||= world.autoJourneyRunning;
      if (!tookOver) tookOver = takeOverAutoJourney(world); // a real mid-journey keypress
      await pause();
    };
    const game = new Game(world, io);
    await (game as unknown as { runAutoJourney(): Promise<void> }).runAutoJourney();
    expect(sawRunning).toBe(true); // marked running while driving
    expect(tookOver).toBe(true); // and a keypress then does take over
    expect(world.autoJourneyRunning).toBe(false); // unmarked when the run ends
  });
});

describe('pre-contact hold tactic', () => {
  function corridorScene(hp: number) {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    const size = world.current.size;
    // Sealed pocket (west/north/south walls): the only way east is the x=20
    // gap row, where the dragon sits — no detour exists, so the path's next
    // step must enter the dragon's ring-1 (cost 52) or the party holds.
    for (let y = 0; y < size; y++) world.current.tiles[y * size + 4] = MapValue.Mountains;
    for (let x = 4; x <= 36; x++) {
      world.current.tiles[18 * size + x] = MapValue.Mountains;
      world.current.tiles[22 * size + x] = MapValue.Mountains;
    }
    for (let y = 0; y < size; y++) if (y < 19 || y > 21) world.current.tiles[y * size + 20] = MapValue.Mountains;
    world.monsters.bytes.fill(0);
    const m = world.monsters;
    m.setType(0, MapValue.Dragon); // land shooter, ring cost 28 >= HOLD_DANGER_COST: holds fire below the 70% line
    m.setTileUnder(0, MapValue.Grass);
    m.setPosition(0, 20, 20);
    m.setHp(0, 0xc0);
    world.x = 12;
    world.y = 20;
    world.autoJourney = true;
    world.autoCombat = true;
    for (let i = 0; i < 4; i++) {
      const p = world.member(i);
      p.bytes[28] = 1;
      p.bytes[29] = 0x90; // 400 maxHP
      p.hitPoints = hp;
      p.bytes[48] = 15;
      p.bytes[40] = 7;
      p.status = 'G';
    }
    return { world, io: new FakeIO(world.resources) };
  }

  it('below the 70% line the party holds instead of stepping into the dragon ring, then proceeds', async () => {
    const { world, io } = corridorScene(279); // 69.75% of 400: just under the hold line, survivable dragon contact
    expect(await journeyTo(world, io, { x: 28, y: 20 }, hooks(world, io), {})).toBe('arrived');
    expect(world.journeyStats.passes).toBeGreaterThanOrEqual(1); // holds (path existed via the gaps, so pass-branch stays 0)
    expect(world.stallLog).toHaveLength(0);
  }, 180000);

  it('at full HP the same corridor is walked without holding', async () => {
    const { world, io } = corridorScene(400);
    expect(await journeyTo(world, io, { x: 28, y: 20 }, hooks(world, io), {})).toBe('arrived');
    expect(world.journeyStats.passes).toBe(0);
    expect(world.stallLog).toHaveLength(0);
  }, 180000);
});

describe('horse diagnostic purchase + board/dismount (A/B harness)', () => {
  /** A Yes-answering IO for the emporium's Y/N (the batch IO does the same). */
  class YesIO extends FakeIO {
    override async chooseOption(options: { key: string; disabled?: boolean }[]): Promise<string> {
      if (options.some((o) => o.key === 'Y')) return 'Y';
      return options.find((o) => !o.disabled)?.key ?? '';
    }
  }

  /** townScene extended with a shop-7 (emporium) counter row: y=39 is 39&7=7. */
  function horseTownScene(withEmporium: boolean): { world: World; io: YesIO } {
    const world = newWorld(5);
    world.enterMap(MapId.FirstTown);
    world.party.location = Location.Town;
    world.current.tiles.fill(MapValue.Water);
    world.monsters.bytes.fill(0);
    rect(world, 0, 15, 30, 42);
    const rows = withEmporium ? [33, 34, 35, 36, 37, 39] : [33, 34, 35, 36, 37];
    rows.forEach((y, i) => {
      world.current.tiles[y * world.current.size + 11] = MapValue.Wall2;
      world.current.tiles[y * world.current.size + 12] = MapValue.Merchant;
      const m = world.monsters;
      m.setType(i, MapValue.Merchant);
      m.setPosition(i, 12, y);
      m.setHp(i, 0);
    });
    world.x = 5;
    world.y = 39;
    world.autoJourney = true;
    world.party.gold = 2000;
    return { world, io: new YesIO(world.resources) };
  }

  it('cheat-funds one emporium purchase, restores the purse, turns infinite gold back off', async () => {
    const { world, io } = horseTownScene(true);
    expect(await buyHorsesAtEmporium(world, io, hooks(world, io))).toBe(true);
    expect(world.party.shape).toBe(PartyShape.Horse);
    expect(world.cheats.infiniteGold).toBe(false);
    expect(world.party.infiniteGold).toBe(false);
    expect(() => assertNoCheats(world)).not.toThrow();
    expect(world.party.gold).toBe(2000); // cost excluded from the run economy, pin left no free purse
    expect(world.party.goldSpent).toBe(0); // diagnostic setup excluded from run counters
    expect(world.party.goldEarned).toBe(0);
  }, 180000);

  it('restores the purse and stays on foot when no emporium counter exists', async () => {
    const { world, io } = horseTownScene(false);
    expect(await buyHorsesAtEmporium(world, io, hooks(world, io))).toBe(false);
    expect(world.party.shape).toBe(PartyShape.OnFoot);
    expect(world.cheats.infiniteGold).toBe(false);
    expect(world.party.gold).toBe(2000);
  }, 180000);

  it('board/exit track the riderless horse tile; journey wrapper mounts en route', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 10;
    world.y = 10;
    world.autoJourney = true;
    const io = new FakeIO(world.resources);
    // Not standing on a horse: journey stays on foot.
    expect(await journeyToGoal(world, io, (x, y) => x === 14 && y === 10, hooks(world, io), { horses: true })).toBe('arrived');
    expect(world.party.shape).toBe(PartyShape.OnFoot);
    // Standing on the horse tile: wrapper boards, leg arrives mounted.
    world.x = 10;
    world.y = 10;
    world.current.tiles[10 * world.current.size + 10] = MapValue.Horse;
    expect(await journeyToGoal(world, io, (x, y) => x === 14 && y === 10, hooks(world, io), { horses: true })).toBe('arrived');
    expect(world.party.shape).toBe(PartyShape.Horse);
    expect(world.horseAt).toBeNull();
    // Dismount on grass leaves the horse set behind, tracked.
    exitCraft(world, io);
    expect(world.party.shape).toBe(PartyShape.OnFoot);
    expect(world.getXYVal(world.x, world.y)).toBe(MapValue.Horse);
    expect(world.horseAt).toEqual({ map: world.current.id, x: 14, y: 10 });
    // board() again picks it up.
    board(world, io);
    expect(world.party.shape).toBe(PartyShape.Horse);
    expect(world.horseAt).toBeNull();
  }, 180000);
});
