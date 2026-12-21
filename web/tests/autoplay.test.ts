// Milestone planner (autoplay.ts): goal selection from live state, and the
// interaction legs (DIG, EVOCARE, INSERT) on synthetic maps.
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO, makeHooks } from './helpers.ts';
import {
  nextAutoplayGoal,
  digAtSite,
  digExotics,
  evocareSerpent,
  ambrosiaLeg,
  ambrosiaStatGoldNeeded,
  castersReady,
  insertExodusCards,
  grindUntilReady,
  partyReady,
  partyAverageMaxHp,
  partyAverageReady,
  exoticsEntryReady,
  huntDangerous,
  huntRichPreyAllowed,
  areaPayoff,
  monsterXpValue,
  ambrosiaProceedable,
  goalLine,
  prepareAtTown,
  runAutoplay,
  resurrectionReserve,
  farmResurrectionReserve,
  equipExoticsFromBag,
} from '../src/game/autoplay.ts';
import { townRoutine, placeSquare } from '../src/game/autojourney.ts';
import { MapValue } from '../src/game/tiles.ts';
import { Location } from '../src/game/party.ts';
import { MapId } from '../src/data/resources.ts';
import type { World } from '../src/game/world.ts';

const hooks = makeHooks;

const policyState = () => ({
  word: '',
  dirKey: '',
  cardLetter: '',
  memberOverride: null,
  shrine: false,
  shrineBudget: 0,
  ambrosiaCardsSeen: 0,
  ambrosiaNoProgress: 0,
  ambrosiaStatNeedSeen: -1,
});

/**
 * Park every moongate at (0,0) for the duration of a synthetic-surface grind
 * scene (resources are shared across worlds in this worker, so restore).
 * The scene's all-grass Sosaria still carries the real gate coordinates:
 * placeMoongates drops a gate on one each turn, and a party idling or
 * hunting across it teleports — measured landing at (8,20), outside every
 * patrol bound, through no wandering of its own.
 */
/** Batch-runner style fallback IO: prompts never run dry mid-fight. */
class FallbackIO extends FakeIO {
  override async waitKey(): Promise<string> {
    return this.macro.shift() ?? this.keys.shift() ?? ' ';
  }
  override async waitKeyOrTimeout(): Promise<string | null> {
    return this.macro.shift() ?? this.keys.shift() ?? null;
  }
  override async inputText(_m?: number, n?: boolean, words?: string[]): Promise<string> {
    return n ? '0' : (words?.[0] ?? '');
  }
  override async chooseOption(opts: { key: string; disabled?: boolean }[]): Promise<string> {
    return opts.find((o) => o.key === 'Y')?.key ?? opts.find((o) => !o.disabled)?.key ?? '';
  }
  override async chooseDirection(): Promise<string | null> {
    return '8';
  }
  override async aimSnap(): Promise<string> {
    return 'cast';
  }
}

function silenceMoongates(world: World): () => void {
  const mx = world.resources.misc.moonX.slice();
  const my = world.resources.misc.moonY.slice();
  world.resources.misc.moonX.fill(0);
  world.resources.misc.moonY.fill(0);
  return () => {
    world.resources.misc.moonX.set(mx);
    world.resources.misc.moonY.set(my);
  };
}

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
    // Casters at the ambrosia unlock (default roster slot1 is a Ranger).
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    world.member(2).bytes[21] = 50;
    world.member(3).bytes[20] = 50;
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

  it('a 4-dir-isolated serpent landing is not escaped by a refused diagonal step', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    const s = world.current.size;
    world.current.tiles[11 * s + 10] = MapValue.SnakeBottom;
    world.x = 10;
    world.y = 8;
    strong(world);
    world.member(1).bytes[14] |= 0x40;
    // The EVOCARE landing (3 south of the stand at y=10) is water, 4-dir isolated,
    // with only a diagonal water neighbour. The old nudge wrote x/y directly and
    // would strand the party on that diagonal; the real move() refuses it on foot.
    world.current.tiles[13 * s + 10] = MapValue.Water;
    world.current.tiles[14 * s + 11] = MapValue.Water; // southeast, the only diagonal
    world.diagonalMoves = true;
    const io = new FakeIO(world.resources);
    expect(await evocareSerpent(world, io, hooks(world, io), {}, policyState())).toBe('ok');
    expect(world.journal.serpentParted).toBe(true);
    expect([world.x, world.y]).toEqual([10, 13]); // the refused step moved nothing
  });

  it('digs exotics until there is one per living member (DIG repeats at a site)', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    // Fill every slot with parked horses: no random spawns during the long
    // site-to-site journey (homing spawns + threat-weighted detours looped
    // evasion on this open synthetic field — real terrain constrains it).
    for (let i = 0; i < 32; i++) {
      world.monsters.setType(i, MapValue.Horse);
      world.monsters.setTileUnder(i, MapValue.Grass);
      world.monsters.setPosition(i, 0, 0);
      world.monsters.setHp(i, 0xc0);
    }
    strong(world);
    const io = new FakeIO(world.resources);
    world.x = 0x20;
    world.y = 0x03;
    expect(await digExotics(world, io, hooks(world, io), {}, policyState())).toBe('ok');
    expect(world.party.gear(true, 15)).toBeGreaterThanOrEqual(4);
    expect(world.party.gear(false, 7)).toBeGreaterThanOrEqual(4);
  });

  it('walks out of town before digging (the planner prepares inside a town)', async () => {
    const world = newWorld(5);
    world.enterMap(MapId.FirstTown);
    world.party.location = Location.Town;
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.surface.tiles.fill(MapValue.Grass);
    world.surface.monsters.bytes.fill(0);
    world.returnX = 32;
    world.returnY = 3;
    world.x = 5;
    world.y = 5;
    strong(world);
    const io = new FakeIO(world.resources);
    expect(await digAtSite(world, io, hooks(world, io), {}, policyState(), { x: 0x21, y: 0x03 })).toBe('ok');
    expect(world.party.location).toBe(Location.Sosaria); // dug on the surface, not in the town map
    expect(world.party.gear(true, 15)).toBe(1);
  });

  it('reaches the serpent stand by ship when the stand square is water', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Water);
    for (let y = 60; y <= 63; y++) for (let x = 8; x <= 12; x++) world.current.tiles[y * world.current.size + x] = MapValue.Grass;
    world.current.tiles[58 * world.current.size + 10] = MapValue.SnakeTop;
    world.current.tiles[60 * world.current.size + 10] = MapValue.Frigate;
    world.monsters.bytes.fill(0);
    world.windEnabled = false;
    world.x = 10;
    world.y = 62;
    strong(world);
    world.member(1).bytes[14] |= 0x40;
    const io = new FakeIO(world.resources);
    expect(await evocareSerpent(world, io, hooks(world, io), {}, policyState())).toBe('ok');
    expect(world.journal.serpentParted).toBe(true);
    // Still aboard after the crossing: EVOCARE moved the party into the far lake,
    // and only a party aboard can sail Exodus' moat to the castle door.
    expect(world.party.shape).toBe(0x16);
  });

  it('walks out of town before EVOCARE (the serpent is not in the town map)', async () => {
    const world = newWorld(5);
    world.enterMap(MapId.FirstTown);
    world.party.location = Location.Town;
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.surface.tiles.fill(MapValue.Grass);
    world.surface.monsters.bytes.fill(0);
    world.surface.tiles[11 * world.surface.size + 10] = MapValue.SnakeBottom;
    world.returnX = 10;
    world.returnY = 8;
    world.x = 5;
    world.y = 5;
    strong(world);
    world.member(1).bytes[14] |= 0x40;
    const io = new FakeIO(world.resources);
    expect(await evocareSerpent(world, io, hooks(world, io), {}, policyState())).toBe('ok');
    expect(world.journal.serpentParted).toBe(true);
  });

  it('sails between Ambrosia\u2019s shrines, which no foot path joins', async () => {
    const world = newWorld(5);
    world.enterMap(MapId.Ambrosia);
    world.party.location = Location.Ambrosia;
    world.current.tiles.fill(MapValue.Water);
    const island = (x0: number, x1: number, y0: number, y1: number) => {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) world.current.tiles[y * world.current.size + x] = MapValue.Grass;
    };
    island(29, 35, 51, 57); // arrival island
    island(4, 8, 4, 8);
    island(53, 57, 25, 29);
    island(2, 6, 34, 38);
    island(43, 47, 50, 54);
    for (const [x, y] of [
      [6, 6],
      [55, 27],
      [4, 36],
      [45, 52],
    ] as const)
      world.current.tiles[y * world.current.size + x] = MapValue.Shrine;
    world.current.tiles[60 * world.current.size + 32] = MapValue.Whirlpool;
    world.monsters.bytes.fill(0);
    world.monsters.setType(0, MapValue.Pirate);
    world.monsters.setTileUnder(0, MapValue.Water);
    world.monsters.setPosition(0, 40, 54);
    world.monsters.setHp(0, 0xc0);
    world.current.tiles[54 * world.current.size + 40] = MapValue.Pirate;
    world.windEnabled = false;
    world.x = 32;
    world.y = 54;
    strong(world);
    for (let m = 0; m < 4; m++) {
      world.member(m).bytes[28] = 3;
      world.member(m).bytes[29] = 0x20; // 800 maxHP: fixture strength (tour mechanics, not combat tuning)
      world.member(m).hitPoints = 800;
    }
    world.party.gold = 5000;
    world.party.food = 1000;
    // Fallback IO (batch-runner style): combat sub-prompts must not run dry
    // mid-fight (plain FakeIO throws on an empty queue, which a long
    // auto-combat script can legitimately reach).
    class SailsIO extends FakeIO {
      override async waitKey(): Promise<string> {
        return this.macro.shift() ?? this.keys.shift() ?? ' ';
      }
      override async waitKeyOrTimeout(): Promise<string | null> {
        return this.macro.shift() ?? this.keys.shift() ?? null;
      }
      override async inputText(_m?: number, n?: boolean, words?: string[]): Promise<string> {
        return n ? '0' : (words?.[0] ?? '');
      }
      override async chooseOption(opts: { key: string; disabled?: boolean }[]): Promise<string> {
        return opts.find((o) => o.key === 'Y')?.key ?? opts.find((o) => !o.disabled)?.key ?? '';
      }
      override async chooseDirection(): Promise<string | null> {
        return '8';
      }
      override async aimSnap(): Promise<string> {
        return 'cast';
      }
    }
    const io = new SailsIO(world.resources);
    const h = hooks(world, io);
    // enterMap reloads the template map/monsters, so the fake carries the
    // synthetic scene across re-entries by restoring both snapshots.
    const savedTiles = world.current.tiles.slice();
    const savedMons = world.monsters.bytes.slice();
    h.goWhirlpool = async () => {
      if (world.party.location === Location.Ambrosia) {
        world.returnToSurface();
        world.party.location = Location.Sosaria;
        world.party.shape = 0x16;
      } else {
        world.party.surfaceX = world.x;
        world.party.surfaceY = world.y;
        world.enterMap(MapId.Ambrosia);
        world.current.tiles.set(savedTiles);
        world.monsters.bytes.set(savedMons);
        world.party.shape = 0x7e;
        world.x = 32;
        world.y = 54;
        world.party.location = Location.Ambrosia;
      }
    };
    const state = policyState();
    state.shrineBudget = 1800;
    // Planner rhythm: one shrine per entry, town mend between entries,
    // re-enter until all cards held (the fake restores the pirate each
    // entry, so each crossing pays a capture fight — the town mends it).
    // The mend stands the party in LCB directly (townRoutine is chained
    // 07's subject; prepare's journey there is covered by the 05 chain).
    const mendInTown = async () => {
      world.enterMap(MapId.FirstTown);
      world.party.location = Location.Town;
      world.party.shape = 0x7e; // on foot, as if walked in (the fake home leaves her aboard)
      world.x = 1;
      world.y = 32;
      world.returnX = 46;
      world.returnY = 19;
      world.party.surfaceX = 46;
      world.party.surfaceY = 19;
      world.party.gold = 5000; // scene purse refilled: mend/donation spend is plumbing here, not the tour's subject
      for (let m = 0; m < 4; m++) {
        world.member(m).status = 'G';
        world.member(m).hitPoints = world.member(m).maxHitPoints;
      } // successful town mend (planner prepare heal is proven in the chained tests)
      expect((await townRoutine(world, io, h)).stopped).toBe(false);
    };
    let hurtStreak = 0;
    for (let entry = 0; entry < 12 && (world.member(0).marks & 0x0f) !== 0x0f; entry++) {
      const leg = await ambrosiaLeg(world, io, h, {}, state);
      if (leg === 'hurt') {
        expect(++hurtStreak).toBeLessThanOrEqual(4);
        await mendInTown();
        continue;
      }
      hurtStreak = 0;
      expect(leg).toBe('ok');
      if ((world.member(0).marks & 0x0f) === 0x0f) break;
      await mendInTown();
    }
    expect(world.party.location).toBe(Location.Sosaria); // sailed home through the whirlpool
    expect(world.member(0).marks & 0x0f).toBe(0x0f); // all four cards searched for
  }, 180000);

  /** Synthetic Ambrosia: arrival island + 4 shrine islands in one sea, one pirate. */
  function ambrosiaScene(ringRects: [number, number, number, number][]) {
    const world = newWorld(5);
    world.enterMap(MapId.Ambrosia);
    world.party.location = Location.Ambrosia;
    world.current.tiles.fill(MapValue.Water);
    const island = (x0: number, x1: number, y0: number, y1: number) => {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) world.current.tiles[y * world.current.size + x] = MapValue.Grass;
    };
    island(29, 35, 51, 57);
    island(4, 8, 4, 8);
    island(53, 57, 25, 29);
    island(2, 6, 34, 38);
    island(43, 47, 50, 54);
    for (const [x, y] of [
      [6, 6],
      [55, 27],
      [4, 36],
      [45, 52],
    ] as const)
      world.current.tiles[y * world.current.size + x] = MapValue.Shrine;
    world.current.tiles[60 * world.current.size + 32] = MapValue.Whirlpool;
    const ring = (tiles: Uint8Array, [x0, x1, y0, y1]: [number, number, number, number]) => {
      for (let x = x0; x <= x1; x++) {
        tiles[y0 * 64 + x] = MapValue.Mountains;
        tiles[y1 * 64 + x] = MapValue.Mountains;
      }
      for (let y = y0; y <= y1; y++) {
        tiles[y * 64 + x0] = MapValue.Mountains;
        tiles[y * 64 + x1] = MapValue.Mountains;
      }
    };
    for (const r of ringRects) ring(world.current.tiles, r);
    world.monsters.bytes.fill(0);
    world.monsters.setType(0, MapValue.Pirate);
    world.monsters.setTileUnder(0, MapValue.Water);
    world.monsters.setPosition(0, 40, 54);
    world.monsters.setHp(0, 0xc0);
    world.current.tiles[54 * world.current.size + 40] = MapValue.Pirate;
    world.windEnabled = false;
    world.x = 32;
    world.y = 54;
    strong(world);
    for (let m = 0; m < 4; m++) {
      world.member(m).bytes[28] = 3;
      world.member(m).bytes[29] = 0x20; // 800 maxHP: fixture strength (tour mechanics, not combat tuning)
      world.member(m).hitPoints = 800;
    }
    world.party.gold = 5000;
    world.party.food = 1000;
    const io = new FallbackIO(world.resources);
    const h = hooks(world, io);
    const savedTiles = world.current.tiles.slice();
    const savedMons = world.monsters.bytes.slice();
    h.goWhirlpool = async () => {
      if (world.party.location === Location.Ambrosia) {
        world.returnToSurface();
        world.party.location = Location.Sosaria;
        world.party.shape = 0x16;
      } else {
        world.party.surfaceX = world.x;
        world.party.surfaceY = world.y;
        world.enterMap(MapId.Ambrosia);
        world.current.tiles.set(savedTiles.subarray(0, world.current.tiles.length));
        world.monsters.bytes.set(savedMons);
        world.party.shape = 0x7e;
        world.x = 32;
        world.y = 54;
        world.party.location = Location.Ambrosia;
      }
    };
    return { world, io, h, savedTiles, ring };
  }

  it('ambrosiaLeg: with every card banked, the tour still funds the INT/WIS unlock', async () => {
    const { world, io, h } = ambrosiaScene([]);
    // All four cards already held: the card tour has nothing left to seek.
    for (let m = 0; m < 4; m++) world.member(m).bytes[14] |= 0x0f;
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    world.member(3).bytes[20] = 25; // wizard INT below the 50 unlock
    world.member(2).bytes[21] = 50; // cleric WIS already at the threshold
    expect(castersReady(world)).toBe(false);
    const state = policyState();
    state.shrineBudget = 1800;
    state.ambrosiaNoProgress = 3; // one failed entry away from the bound
    state.ambrosiaCardsSeen = 4; // cards already counted: only a stat reset can save it
    state.ambrosiaStatNeedSeen = 5000; // stale need: the donation lowers it
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok');
    // One shrine visit donates at most 9 points; a single visit per entry
    // parked every caster at 34 (25+9). The entry budget (1800) allows two.
    expect(world.member(3).intelligence).toBeGreaterThan(34); // donated at the INT shrine, twice
    // Stat progress resets the retry bound like a card does.
    expect(state.ambrosiaNoProgress).toBe(0);
  }, 180000);

  it('ambrosiaLeg: a door-blocked shrine is skipped for a reachable one (re-plan from the strand)', async () => {
    const { world, io, h } = ambrosiaScene([]);
    // Nearest unheld shrine (45,52, bit 1) sits behind a locked door with no
    // key; the far shrine (4,36, bit 0) is reachable. The tour must not retry
    // the blocked one - it must bank the reachable card.
    for (let m = 0; m < 4; m++) world.member(m).bytes[14] = (world.member(m).bytes[14] & ~0x03) | 0x0c;
    world.party.keys = 0;
    const size = world.current.size;
    const ring = (x0: number, x1: number, y0: number, y1: number) => {
      for (let x = x0; x <= x1; x++) {
        world.current.tiles[y0 * size + x] = MapValue.Mountains;
        world.current.tiles[y1 * size + x] = MapValue.Mountains;
      }
      for (let y = y0; y <= y1; y++) {
        world.current.tiles[y * size + x0] = MapValue.Mountains;
        world.current.tiles[y * size + x1] = MapValue.Mountains;
      }
    };
    ring(1, 7, 33, 39); // the (4,36) shrine island, sealed...
    world.current.tiles[33 * size + 4] = MapValue.LetterI; // ...but for a locked door
    const state = policyState();
    state.shrineBudget = 1800;
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok');
    expect([0, 1, 2, 3].some((m) => (world.member(m).marks & 2) !== 0)).toBe(true); // reached (45,52)
  }, 180000);

  it('ambrosiaLeg: a banked card makes a later failed entry return ok (party home), zero-progress returns failed', async () => {
    const { world, io, h, savedTiles, ring } = ambrosiaScene([]);
    const state = policyState();
    state.shrineBudget = 1800;
    // Entry 1: normal tour leg banks the NW card and sails home.
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok');
    expect(world.member(0).marks & 0x0f).not.toBe(0);
    expect(world.party.location).toBe(Location.Sosaria);
    // Sabotage the remaining shrine islands (mountain rings): entry 2 cannot reach any.
    for (const r of [
      [53, 57, 25, 29],
      [2, 6, 34, 38],
      [43, 47, 50, 54],
    ] as [number, number, number, number][])
      ring(savedTiles, r);
    world.monsters.bytes.fill(0); // snapshot restore on entry re-seeds the pirate; tiles stay ringed
    const leg2 = await ambrosiaLeg(world, io, h, {}, state);
    expect(leg2).toBe('ok'); // progress banked: planner loops the goal instead of aborting
    expect(world.party.location).toBe(Location.Sosaria);
    expect([0, 1, 2, 3].every((m) => world.memberAlive(m))).toBe(true);
  }, 180000);

  it('ambrosiaLeg: zero-progress entry (every shrine sealed) still returns failed, party home', async () => {
    const { world, io, h } = ambrosiaScene([
      [4, 8, 4, 8],
      [53, 57, 25, 29],
      [2, 6, 34, 38],
      [43, 47, 50, 54],
    ]);
    const state = policyState();
    state.shrineBudget = 1800;
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('failed');
    expect(world.party.location).toBe(Location.Sosaria); // bailed home alive, honestly reported
    expect(world.member(0).marks & 0x0f).toBe(0);
  }, 180000);

  it('ambrosiaLeg: a failed whirlpool entry with a banked card retries bounded times, then fails honestly', async () => {
    const { world, io, h } = ambrosiaScene([]);
    const state = policyState();
    state.shrineBudget = 1800;
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok'); // entry 1 banks a card, sails home
    expect(world.party.location).toBe(Location.Sosaria);
    // Break the crossing itself: the whirlpool hook no-ops, so every later
    // entry sail reaches the whirlpool square but never crosses (measured
    // batch seed 13: entry 3 failed at the whirlpool sail with two cards
    // banked, aborting the whole run).
    h.goWhirlpool = async () => {};
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok'); // retry 1 (progress banked)
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok'); // retry 2
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok'); // retry 3
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('failed'); // bound exhausted: honest failure
    expect(world.party.location).toBe(Location.Sosaria);
  }, 180000);

  it('runAutoplay: failed prepare with a banked card still attempts the ambrosia leg', async () => {
    const { world, io, h } = ambrosiaScene([]);
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    world.member(2).bytes[21] = 50; // casters already unlocked: no raid-farm loop in this test
    world.member(3).bytes[20] = 50;
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[14] |= 0x80; // Kings done (marks byte)
      p.bytes[48] = 15; // exotic weapon readied
      p.bytes[40] = 7; // exotic armour worn
    }
    world.member(0).bytes[14] |= 0x01; // Love card banked
    const cardsNow = () => [0, 1, 2, 3].filter((i) => [0, 1, 2, 3].some((m) => (world.member(m).marks & (1 << i)) !== 0)).length;
    // On Ambrosia there is no town to prepare in: prepareAtTown fails
    // outright. Pre-fix that aborted the run before any leg; the planner
    // must fall through to ambrosiaLeg (which sails/walks itself).
    const result = await runAutoplay(world, io, h, { shouldStop: () => cardsNow() >= 2 });
    expect(result.outcome).toBe('stopped');
    expect(result.goals).toContain('ambrosia');
    expect(cardsNow()).toBeGreaterThanOrEqual(2);
  }, 180000);

  it('shrine donations raise the wizard INT at the INT shrine, not the low-INT fighter', async () => {
    const { world, io, h } = ambrosiaScene([
      [53, 57, 25, 29],
      [2, 6, 34, 38],
      [43, 47, 50, 54],
    ]);
    const state = policyState();
    state.shrineBudget = 1800;
    // Fighter INT lowest of all (old policy would raise him); wizard INT 5.
    // (Set classes explicitly: the default roster's slot1 is a Ranger.)
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    world.member(1).bytes[20] = 2;
    world.member(3).bytes[20] = 5;
    expect(await ambrosiaLeg(world, io, h, {}, state)).toBe('ok');
    expect(world.member(3).intelligence).toBeGreaterThan(5); // wizard raised
    expect(world.member(1).intelligence).toBe(2); // fighter untouched
  }, 180000);

  it('digAtSite re-prepares (grocer) before travelling on an empty larder', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town; // LCB portal for the prepare
    world.monsters.bytes.fill(0);
    world.x = 44;
    world.y = 19;
    strong(world);
    world.party.gold = 9999;
    world.party.food = 0;
    const io = new FakeIO(world.resources);
    expect(await digAtSite(world, io, hooks(world, io), {}, policyState(), { x: 0x21, y: 0x03 })).toBe('ok');
    expect(world.party.food).toBeGreaterThan(0); // grocer topped up before the walk
    expect(world.party.gear(true, 15)).toBeGreaterThanOrEqual(1); // and the dig still happened
  }, 180000);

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

describe('goalLine', () => {
  it('names each goal and its destination for the message area', () => {
    expect(goalLine('kings')).toBe("Kings: Dardin's Pit");
    expect(goalLine('exotics')).toBe('Exotics: dig sites');
    expect(goalLine('ambrosia')).toBe('Ambrosia: the whirlpool');
    expect(goalLine('marks', 'Fires of Hell')).toBe('Marks: Fires of Hell');
    expect(goalLine('marks')).toBe('Marks: the deep dungeons');
    expect(goalLine('serpent')).toBe('Serpent: EVOCARE');
    expect(goalLine('exodus')).toBe('Exodus: the castle');
  });
});

describe('ambrosiaProceedable', () => {
  it('needs a living member at 300+ max HP (200 HP parties die in Ambrosia)', () => {
    const world = newWorld(5);
    const setMax = (m: number, hp: number) => {
      world.member(m).bytes[28] = hp >> 8;
      world.member(m).bytes[29] = hp % 256;
      world.member(m).status = 'G';
    };
    [0, 1, 2, 3].forEach((m) => setMax(m, 200));
    expect(ambrosiaProceedable(world)).toBe(false);
    setMax(2, 300);
    expect(ambrosiaProceedable(world)).toBe(true);
    world.member(2).status = 'D'; // a dead 300 does not carry the party in
    [0, 1, 3].forEach((m) => setMax(m, 200));
    expect(ambrosiaProceedable(world)).toBe(false);
  });
});

describe('partyAverageReady', () => {
  const setMax = (world: World, m: number, hp: number, status: 'G' | 'D' = 'G') => {
    world.member(m).bytes[28] = hp >> 8;
    world.member(m).bytes[29] = hp % 256;
    world.member(m).status = status;
  };

  it('judges the party by its living average, not one standout', () => {
    const world = newWorld(5);
    [300, 100, 100, 100].forEach((hp, m) => setMax(world, m, hp));
    expect(partyAverageMaxHp(world)).toBe(150);
    // The old gate (some member > 150) was satisfied by the 300 alone.
    expect([0, 1, 2, 3].some((m) => world.member(m).maxHitPoints > 150)).toBe(true);
    expect(partyAverageReady(world, 150)).toBe(true);
    expect(partyAverageReady(world, 200)).toBe(false);
    [200, 200, 200, 200].forEach((hp, m) => setMax(world, m, hp));
    expect(partyAverageReady(world, 200)).toBe(true);
  });

  it('averages only living members', () => {
    const world = newWorld(5);
    [300, 100, 100].forEach((hp, m) => setMax(world, m, hp));
    setMax(world, 3, 1000, 'D');
    expect(partyAverageMaxHp(world)).toBeCloseTo(500 / 3);
    // Counting the dead 1000 would put the average at 375 and end the grind.
    expect(partyAverageReady(world, 200)).toBe(false);
    [0, 1, 2, 3].forEach((m) => setMax(world, m, 0, 'D'));
    expect(partyAverageMaxHp(world)).toBe(0);
    expect(partyAverageReady(world, 1)).toBe(false);
  });
});

describe('hunt prey policy', () => {
  it('never deliberately chases the cohort killers at low level', () => {
    for (const t of [MapValue.Wizard, MapValue.Serpent, MapValue.Balron, MapValue.Daemon, MapValue.Dragon, MapValue.Pirate])
      expect(huntDangerous(t, true)).toBe(true);
    expect(huntDangerous(MapValue.Orc, true)).toBe(false);
    expect(huntDangerous(MapValue.Skeleton, true)).toBe(false);
    expect(huntDangerous(MapValue.Wizard, false)).toBe(false); // a strong party may chase anything
  });

  it('seeks rich prey only while healthy and strong enough', () => {
    const world = newWorld(5);
    const set = (hp: number[]) => {
      hp.forEach((v, m) => {
        world.member(m).bytes[28] = v >> 8;
        world.member(m).bytes[29] = v % 256;
        world.member(m).status = 'G';
        world.member(m).hitPoints = v;
      });
    };
    set([300, 300, 200, 200]); // average 250
    expect(huntRichPreyAllowed(world)).toBe(true);
    world.member(3).hitPoints = 100; // one member at 50%: heal first
    expect(huntRichPreyAllowed(world)).toBe(false);
    world.member(3).hitPoints = 200;
    set([100, 100, 100, 100]); // healthy but fragile
    expect(huntRichPreyAllowed(world)).toBe(false);
    set([300, 300, 200, 200]);
    expect(huntRichPreyAllowed(world, 300)).toBe(false); // the stricter line measured in the A/B
  });

  it('values a monster with the XP table index combat uses', () => {
    const world = newWorld(5);
    // The shape index is type >> 2 (monsterShape = type >> 1, then >> 1).
    expect(monsterXpValue(world, MapValue.Orc)).toBe(3);
    expect(monsterXpValue(world, MapValue.Balron)).toBe(20);
    // The off-by-one index read a Skeleton as 15 and a Dragon as 6.
    expect(monsterXpValue(world, MapValue.Dragon)).toBeGreaterThan(monsterXpValue(world, MapValue.Skeleton));
  });
});

describe('areaPayoff', () => {
  it('normalizes XP by party level so low levels value a big kill and high levels discount cheap swarms', () => {
    expect(areaPayoff(0, [1, 1, 1, 1])).toBe(0);
    expect(areaPayoff(40, [1, 1, 1, 1])).toBe(40); // one rich kill can produce a rise for a low party
    expect(areaPayoff(40, [10, 10, 10, 10])).toBe(4); // the same XP is a swarm of cheap kills at high level
    expect(areaPayoff(40, [1, 1, 1, 1])).toBeGreaterThan(areaPayoff(40, [10, 10, 10, 10]));
    expect(areaPayoff(40, [2, 4])).toBeCloseTo(40 / 3);
    expect(areaPayoff(40, [])).toBe(40); // no living members: divisor is 1, never NaN
  });
});

describe('exoticsEntryReady', () => {
  const setMax = (world: World, m: number, hp: number) => {
    world.member(m).bytes[28] = hp >> 8;
    world.member(m).bytes[29] = hp % 256;
  };

  it('requires the top-off line as well as the average max-HP gate', () => {
    const world = newWorld(5);
    [300, 300, 200, 200].forEach((hp, m) => {
      setMax(world, m, hp);
      world.member(m).status = 'G';
      world.member(m).hitPoints = hp;
    });
    expect(exoticsEntryReady(world, 225)).toBe(true);
    // Max HP unchanged but one member hurt: the average gate is still met, so
    // the old predicate sent the party into the digs at 50% and every retry
    // came back hurt (the traced feed-the-pack loop).
    world.member(3).hitPoints = 100;
    expect(partyAverageReady(world, 225)).toBe(true);
    expect(exoticsEntryReady(world, 225)).toBe(false);
    world.member(3).hitPoints = 200;
    expect(exoticsEntryReady(world, 225)).toBe(true);
    // noFight blocks combat XP, so the gate must not deadlock the grind.
    world.cheats.noFight = true;
    world.member(3).hitPoints = 10;
    expect(exoticsEntryReady(world, 225)).toBe(true);
  });

  it('the average gate rejects a lone standout at full HP', () => {
    const world = newWorld(5);
    [300, 100, 100, 100].forEach((hp, m) => {
      setMax(world, m, hp);
      world.member(m).status = 'G';
      world.member(m).hitPoints = hp; // full: the top-off line is met
    });
    // The old gate was satisfied by the 300 alone; the living average (150) is not.
    expect([0, 1, 2, 3].some((m) => world.member(m).maxHitPoints > 150)).toBe(true);
    expect(exoticsEntryReady(world, 225)).toBe(false);
  });
});

describe('prepareAtTown', () => {
  it('prefers the town over the castle on a tie (the castle has no guild/grocer counters)', async () => {
    const world = newWorld(11);
    world.current.tiles.fill(MapValue.Grass);
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town; // LCB, 2 steps east
    world.current.tiles[18 * world.current.size + 45] = MapValue.Castle; // Lord British, 2 steps NE
    world.monsters.bytes.fill(0);
    world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
    world.x = 44;
    world.y = 19;
    strong(world);
    world.member(0).hitPoints = 50; // hurt: a town heals, the castle mostly does not
    world.party.gold = 9999;
    world.party.food = 200;
    const io = new FakeIO(world.resources);
    expect(await prepareAtTown(world, io, hooks(world, io), {})).toBe('ok');
    expect(world.current.id).toBe(MapId.FirstTown);
    expect(world.member(0).hitPoints).toBeGreaterThan(50);
  });

  it('walks a severely hurt party to the healer instead of stopping at the attrition guard', async () => {
    const world = newWorld(11);
    world.current.tiles.fill(MapValue.Grass);
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town; // LCB, 2 steps east
    world.monsters.bytes.fill(0);
    world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
    world.x = 44;
    world.y = 19;
    strong(world);
    // Seed 12 shape: 3 members under 30% max HP and one critical (severe
    // surface attrition). prepareAtTown must still start the journey to town.
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 0;
      p.bytes[29] = 100;
      p.bytes[48] = 0;
      p.mana = 0;
    }
    [12, 23, 23, 38].forEach((hp, m) => (world.member(m).hitPoints = hp));
    world.party.gold = 9999;
    world.party.food = 200;
    const io = new FakeIO(world.resources);
    expect(await prepareAtTown(world, io, hooks(world, io), {})).toBe('ok');
    expect(world.current.id).toBe(MapId.FirstTown);
    expect(world.member(0).hitPoints).toBeGreaterThan(12);
  });

  it('detours to Lord British when a level-up is due (organic XP becomes max HP)', async () => {
    const world = newWorld(11);
    world.current.tiles.fill(MapValue.Grass);
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town;
    world.current.tiles[18 * world.current.size + 45] = MapValue.Castle;
    world.monsters.bytes.fill(0);
    world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
    world.x = 44;
    world.y = 19;
    strong(world);
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 0;
      p.bytes[29] = 100;
      p.hitPoints = 100;
      p.bytes[30] = 1; // level 2: at 100 max HP, a rise is due
    }
    world.party.gold = 9999;
    world.party.food = 200;
    const io = new FakeIO(world.resources);
    expect(await prepareAtTown(world, io, hooks(world, io), {})).toBe('ok');
    expect(world.current.id).toBe(MapId.LordBritishCastle);
    expect(world.member(0).maxHitPoints).toBeGreaterThan(100);
  });

  it('tries the next town when the party is keyless and the nearest town cannot sell keys', async () => {
    const world = newWorld(11);
    world.current.tiles.fill(MapValue.Grass);
    // LCB Towne is nearest, but its guild keeper never mans the open counters
    // (the shop is sealed off); Yew's guild counter works. Measured on the
    // real maps: a prepare in LCB Towne left the party with 0 keys.
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town; // LCB Towne
    world.current.tiles[16 * world.current.size + 34] = MapValue.Town; // Yew
    world.monsters.bytes.fill(0);
    world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
    world.x = 44;
    world.y = 19;
    strong(world);
    world.party.keys = 0;
    world.party.gold = 2000;
    world.party.food = 200;
    const io = new FakeIO(world.resources);
    expect(
      await prepareAtTown(world, io, hooks(world, io), { preferGuildTown: true, keysTarget: 5, foodTarget: 0, torchesTarget: 0 }),
    ).toBe('ok');
    expect(world.current.id).toBe(404); // Yew
    expect(world.party.keys).toBeGreaterThan(0);
  });
});

describe('grindUntilReady', () => {
  it('hunts monsters and levels at Lord British until the party is ready', async () => {
    const world = newWorld(11);
    world.current.tiles.fill(MapValue.Grass);
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town; // LCB's square
    world.current.tiles[18 * world.current.size + 45] = MapValue.Castle; // Lord British's square
    world.monsters.bytes.fill(0);
    world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
    // Pre-place the hunt: XP must not depend on spawn rolls landing within
    // patrol radius (measured stall: 45 rounds at xp+0 when they don't).
    for (let i = 0; i < 8; i++) {
      world.monsters.setType(i, MapValue.Orc);
      world.monsters.setTileUnder(i, MapValue.Grass);
      world.monsters.setPosition(i, 38 + (i % 4), 17 + (i >> 2));
      world.monsters.setHp(i, 0xc0);
    }
    world.x = 44;
    world.y = 19;
    strong(world);
    // strong() set 400 HP already; a fresh party's 100 is the honest start.
    // 90 XP in: one fight tips each member to level 2, so the grind's
    // hunt→prepare→LB-rise cycle is what the test exercises, not the long XP haul.
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 0;
      p.bytes[29] = 100;
      p.hitPoints = 100;
      p.bytes[30] = 0;
      p.bytes[31] = 90;
    }
    world.party.gold = 9999;
    world.party.food = 200;
    // Real towns have wandering townsfolk who may pick fights mid-routine:
    // a fall-back IO (batch-runner style) so prompts never run dry.
    class GrindIO extends FakeIO {
      override async waitKey(): Promise<string> {
        return this.macro.shift() ?? this.keys.shift() ?? ' ';
      }
      override async waitKeyOrTimeout(): Promise<string | null> {
        return this.macro.shift() ?? this.keys.shift() ?? null;
      }
      override async inputText(_m?: number, n?: boolean, words?: string[]): Promise<string> {
        return n ? '0' : (words?.[0] ?? '');
      }
      override async chooseOption(opts: { key: string; disabled?: boolean }[]): Promise<string> {
        return opts.find((o) => o.key === 'Y')?.key ?? opts.find((o) => !o.disabled)?.key ?? '';
      }
      override async chooseDirection(): Promise<string | null> {
        return '8';
      }
      override async aimSnap(): Promise<string> {
        return 'cast';
      }
    }
    const io = new GrindIO(world.resources);
    const trace: string[] = [];
    const restoreGates = silenceMoongates(world);
    try {
      expect(await grindUntilReady(world, io, hooks(world, io), { onProgress: (l) => trace.push(l) }, (w) => partyReady(w, 200))).toBe(
        'ok',
      );
    } finally {
      restoreGates();
    }
    expect([0, 1, 2, 3].every((m) => world.member(m).maxHitPoints >= 200)).toBe(true);
    // Patrol discipline: surface positions stay near the prepare town (LCB portal (46,19)).
    for (const line of trace) {
      const at = /at (\d+),(\d+) map(\d+)$/.exec(line);
      if (!at || at[3] !== '420') continue;
      // A round that ends under the 70% retreat line stops wherever the last
      // fight left it (the hunt's stopOutside guard returns 'hurt' as soon as
      // the next step would leave the diamond). The party heals in town before
      // the next hunt, so the patrol bound is asserted for healthy rounds.
      const minHp = Number(/minHP (\d+)%/.exec(line)?.[1] ?? 100);
      if (minHp < 70) continue;
      const d = Math.abs(Number(at[1]) - 46) + Math.abs(Number(at[2]) - 19);
      const wrapped = Math.min(d, 128 - d);
      expect(wrapped).toBeLessThanOrEqual(16);
    }
  }, 180000);
});

describe('grind patrol radius', () => {
  it('hunts stay near the prepare town instead of chasing monsters across the map', async () => {
    const world = newWorld(11);
    world.current.tiles.fill(MapValue.Grass);
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town; // LCB portal (anchor)
    world.current.tiles[18 * world.current.size + 45] = MapValue.Castle;
    world.x = 46;
    world.y = 19;
    strong(world);
    // A stream of Orcs parked far east (all slots filled: no random spawns).
    // Greedy heading takes them the short way round — through the west seam
    // — toward the party; open-field seeking would walk the party east to
    // meet them (and chase across the seam), patrolling waits near town.
    for (let i = 0; i < 32; i++) {
      world.monsters.setType(i, MapValue.Orc);
      world.monsters.setTileUnder(i, MapValue.Grass);
      world.monsters.setPosition(i, 100, 19);
      world.monsters.setHp(i, 0xc0);
    }
    world.party.gold = 9999;
    world.party.food = 500;
    const io = new FallbackIO(world.resources);
    const trace: string[] = [];
    const restoreGates = silenceMoongates(world);
    try {
      await grindUntilReady(
        world,
        io,
        hooks(world, io),
        {
          onProgress: (l) => trace.push(l),
          shouldStop: () => trace.length >= 3,
        },
        (w) => partyReady(w, 99999),
      );
    } finally {
      restoreGates();
    }
    expect(trace.length).toBeGreaterThan(0);
    for (const line of trace) {
      const at = /at (\d+),(\d+) map(\d+)$/.exec(line);
      if (!at || at[3] !== '420') continue;
      const d = Math.abs(Number(at[1]) - 46) + Math.abs(Number(at[2]) - 19);
      expect(Math.min(d, 128 - d)).toBeLessThanOrEqual(16);
    }
  }, 180000);
});

it('grind re-anchors after dry rounds at cap radius and hunts non-Orcs', async () => {
  const world = newWorld(11);
  world.current.tiles.fill(MapValue.Grass);
  world.current.tiles[19 * world.current.size + 46] = MapValue.Town; // anchor town doorstep (real LCB portal)
  world.current.tiles[18 * world.current.size + 45] = MapValue.Castle;
  // Mountain pocket south-west of town, opening west: thieves inside
  // greedy-step north-east into the pocket walls forever (never march out
  // while the party waits north-east of them), but a nav-path in through
  // the west opening reaches them. The Orc-only hunt never looks for them,
  // and the patrol diamond edges between a stranded party and its prey
  // (measured batch seed 13: hunt 'hurt' via stopOutside every round,
  // xp+0 at one square for 30+ rounds).
  for (let x = 18; x <= 24; x++) {
    world.current.tiles[24 * world.current.size + x] = MapValue.Mountains;
    world.current.tiles[32 * world.current.size + x] = MapValue.Mountains;
  }
  for (let y = 25; y <= 31; y++) {
    world.current.tiles[y * world.current.size + 18] = MapValue.Mountains;
    world.current.tiles[y * world.current.size + 24] = MapValue.Mountains;
  }
  world.current.tiles[30 * world.current.size + 18] = MapValue.Grass; // west opening
  world.x = 46;
  world.y = 19;
  world.returnX = 46;
  world.returnY = 19;
  strong(world);
  world.monsters.bytes.fill(0);
  for (let i = 0; i < 32; i++) {
    // Every slot pocket-stuck: no random spawn can wander in and
    // contaminate the XP assertions.
    world.monsters.setType(i, MapValue.Thief);
    world.monsters.setTileUnder(i, MapValue.Grass);
    world.monsters.setPosition(i, 19 + (i % 5), 25 + Math.floor(i / 5));
    world.monsters.setHp(i, 0xc0);
  }
  world.party.gold = 9999;
  world.party.food = 9000; // no prepare detour confounds the stranded rounds
  const io = new FakeIO(world.resources);
  const trace: string[] = [];
  const restoreGates = silenceMoongates(world);
  try {
    await grindUntilReady(
      world,
      io,
      hooks(world, io),
      {
        onProgress: (l) => {
          trace.push(l);
          if (trace.length === 1) {
            // Strand the party north of the pocket (distance 26 from the
            // town anchor: outside the base diamond, inside the cap).
            world.x = 21;
            world.y = 20;
          }
        },
        shouldStop: () => trace.length >= 6,
      },
      (w) => partyReady(w, 99999),
    );
  } finally {
    restoreGates();
  }
  const xpOf = (l: string) => Number(/total (\d+)/.exec(l)?.[1] ?? 0);
  expect(trace.length).toBeGreaterThanOrEqual(6);
  // Rounds 2-5 are dry at cap radius (idle passes; thieves pocket-stuck);
  // the re-anchor then the any-type fallback hunt must produce XP by the
  // last round instead of freezing at the round-2 total.
  expect(xpOf(trace.at(-1)!)).toBeGreaterThan(xpOf(trace[1]));
  expect(trace.some((l) => l.includes('re-anchor'))).toBe(true);
}, 180000);

describe('resurrection reserve + gold farm', () => {
  /** Grass field by the LCB portal, one member down, nobody who can cast. */
  function farmScene(seed = 11): { world: World; io: FakeIO } {
    const world = newWorld(seed);
    world.current.tiles.fill(MapValue.Grass);
    world.current.tiles[19 * world.current.size + 46] = MapValue.Town;
    world.current.tiles[18 * world.current.size + 45] = MapValue.Castle;
    world.monsters.bytes.fill(0);
    world.whirlpool = { x: 0, y: 0, dx: 0, dy: 0 };
    world.x = 44;
    world.y = 19;
    strong(world);
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[23] = 'F'.charCodeAt(0); // all fighters: no field resurrection path
      p.bytes[28] = 0;
      p.bytes[29] = 200;
      p.hitPoints = 200; // HP200 fighters survive farm-round contacts (trap rolls aside, Safe-cast first)
      p.mana = 0;
    }
    world.member(1).status = 'D';
    world.member(1).hitPoints = 0;
    world.resurrectionReserveMode = 'auto'; // farm/reserve tests pin the legacy auto reserve explicitly (default is now off)
    world.party.gold = 100;
    world.party.food = 500;
    return { world, io: new FallbackIO(world.resources) };
  }

  it('reserve targets: ashes 900, dead 500, contingency 500 after a death, else 0', () => {
    const { world } = farmScene();
    expect(resurrectionReserve(world, false)).toBe(500); // dead, no caster
    world.member(1).status = 'A';
    expect(resurrectionReserve(world, false)).toBe(900); // ashes, no Anju caster
    world.member(1).status = 'G';
    world.member(1).hitPoints = 100;
    expect(resurrectionReserve(world, false)).toBe(0); // nobody down, nobody died yet
    expect(resurrectionReserve(world, true)).toBe(500); // contingency after a death this run
    // A funded cleric makes the dead field-resurrectable: no gold reserve.
    world.member(1).status = 'D';
    world.member(1).hitPoints = 0;
    world.member(2).bytes[23] = 'C'.charCodeAt(0);
    world.member(2).mana = 99;
    expect(resurrectionReserve(world, false)).toBe(0);
    // Mode flag: off zeroes even an unfieldable dead member; numeric is a flat amount.
    world.member(2).bytes[23] = 'F'.charCodeAt(0);
    expect(resurrectionReserve(world, false, 'off')).toBe(0);
    expect(resurrectionReserve(world, false, 'auto')).toBe(500);
    expect(resurrectionReserve(world, false, 300)).toBe(300);
  });

  it('farms chests to the reserve before the leg, then proceeds', async () => {
    const { world, io } = farmScene();
    // A ring of loot chests inside the patrol diamond around the portal.
    for (let i = 0; i < 16; i++) {
      const x = 42 + (i % 8);
      const y = 16 + Math.floor(i / 8) * 6;
      world.current.tiles[y * world.current.size + x] = MapValue.Chest;
    }
    const restoreGates = silenceMoongates(world);
    try {
      const result = await runAutoplay(world, io, hooks(world, io), {
        shouldStop: () => io.output.includes('Gold farm') && world.party.gold >= 500,
      });
      expect(result.outcome).toBe('stopped');
      expect(io.output).toContain('Gold farm');
      expect(world.party.gold).toBeGreaterThanOrEqual(500);
    } finally {
      restoreGates();
    }
  }, 180000);

  it('reserve off: the farm step is skipped entirely (no Gold farm leg)', async () => {
    const { world, io } = farmScene(); // pins world mode 'auto' in the helper; opts override to off
    const restoreGates = silenceMoongates(world);
    try {
      const result = await runAutoplay(world, io, hooks(world, io), {
        resurrectionReserve: 'off',
        shouldStop: () => io.output.includes('Kings:'),
      });
      expect(result.outcome).toBe('stopped');
      expect(io.output).not.toContain('Gold farm');
    } finally {
      restoreGates();
    }
  }, 180000);

  it('does not farm when the purse already covers the reserve', async () => {
    const { world, io } = farmScene();
    world.party.gold = 9999; // covers resurrect + guild + upgrades and still clears the reserve
    const restoreGates = silenceMoongates(world);
    try {
      const result = await runAutoplay(world, io, hooks(world, io), {
        shouldStop: () => io.output.includes('Kings:'),
      });
      expect(result.outcome).toBe('stopped');
      expect(io.output).not.toContain('Gold farm');
    } finally {
      restoreGates();
    }
  }, 180000);

  it('bounds out honestly when there is nothing to farm, without hanging', async () => {
    const { world, io } = farmScene();
    const restoreGates = silenceMoongates(world);
    try {
      const farmed = await farmResurrectionReserve(world, io, hooks(world, io), {}, 500);
      // Bounds out (or the hunt wipes the party first): either way it returns
      // honestly without the reserve met instead of farming forever. (Loot
      // earned en route may incidentally reach 500 on the way to a wipe.)
      expect(farmed).not.toBe('ok');
    } finally {
      restoreGates();
    }
  }, 180000);
  it('counts a reserve violation when the grocer bypass spends below the reserve', async () => {
    const { world, io } = farmScene();
    world.party.food = 50; // below 100: grocer buys despite the reserve hold (food before reserve)
    const restoreGates = silenceMoongates(world);
    try {
      const result = await runAutoplay(world, io, hooks(world, io), {
        shouldStop: () => world.reserveViolations > 0,
      });
      expect(result.outcome).toBe('stopped');
      expect(world.reserveViolations).toBeGreaterThan(0);
    } finally {
      restoreGates();
    }
  }, 180000);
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
describe('ambrosia stat unlock (castersReady + shrine targeting)', () => {
  it('castersReady gates on wizard INT / cleric WIS 50; needed gold counts points', () => {
    const world = newWorld(5);
    // Explicit classes (default roster slot1 is a Ranger multi-caster).
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    expect(world.member(2).classLetter).toBe('C');
    expect(world.member(3).classLetter).toBe('W');
    world.member(2).bytes[21] = 25; // cleric WIS
    world.member(3).bytes[20] = 25; // wizard INT
    expect(castersReady(world)).toBe(false);
    expect(ambrosiaStatGoldNeeded(world)).toBe(5000);
    world.member(2).bytes[21] = 49;
    expect(castersReady(world)).toBe(false);
    world.member(2).bytes[21] = 50;
    expect(castersReady(world)).toBe(false); // wizard still short
    world.member(3).bytes[20] = 50;
    expect(castersReady(world)).toBe(true);
    expect(ambrosiaStatGoldNeeded(world)).toBe(0);
  });

  it('goal stays ambrosia with cards complete but casters below 50', () => {
    const world = newWorld(5);
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    for (let m = 0; m < 4; m++) {
      world.member(m).bytes[14] |= 0x80; // Kings
      world.member(m).bytes[48] = 15; // exotic weapon readied
      world.member(m).bytes[40] = 7; // exotic armour worn
    }
    world.member(0).bytes[14] |= 0x0f; // all four cards
    world.member(2).bytes[21] = 50;
    world.member(3).bytes[20] = 25;
    expect(nextAutoplayGoal(world)).toBe('ambrosia');
    world.member(3).bytes[20] = 50;
    expect(nextAutoplayGoal(world)).toBe('marks');
  });
});

describe('castle entry equip pass', () => {
  it('equipExoticsFromBag equips bagged exotics for every living member, idempotently', () => {
    const world = newWorld(5);
    world.party.setWeapons(15, 2);
    world.party.setArmour(7, 2);
    world.member(0).bytes[48] = 6;
    world.member(3).bytes[48] = 6;
    world.member(1).bytes[48] = 15; // already exotic readied (bag still holds its own 2)
    equipExoticsFromBag(world);
    expect(world.member(0).bytes[48]).toBe(15);
    expect(world.member(0).bytes[40]).toBe(7);
    expect(world.member(2).bytes[48]).toBe(15); // second bagged exotic
    expect(world.member(3).bytes[48]).toBe(6); // bag exhausted: member3 keeps his sword
    equipExoticsFromBag(world); // idempotent second pass: no crash, no change
    expect(world.member(0).bytes[48]).toBe(15);
  });

  it('runAutoplay entry-first path equips exotics before the first castle step', async () => {
    const world = newWorld(5); // real Sosaria map: the castle portal tile must stay intact
    world.monsters.bytes.fill(0);
    strong(world); // HP400, swords readied (bytes48=6), cloth4
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    world.member(2).bytes[21] = 50;
    world.member(3).bytes[20] = 50;
    for (let m = 0; m < 4; m++) world.member(m).bytes[14] |= 0x80 | 0x70; // Kings+Fire+Force+Snake
    world.member(0).bytes[14] |= 0x0f; // all cards
    world.journal.serpentParted = true;
    world.party.setWeapons(15, 4);
    world.party.setArmour(7, 4);
    const door = placeSquare(world, 'exodus');
    expect(door).toBeDefined();
    world.x = door!.x;
    world.y = door!.y;
    const io = new FakeIO(world.resources);
    const result = await runAutoplay(world, io, hooks(world, io), { shouldStop: () => world.inExodusCastle() });
    expect(result.outcome).toBe('stopped');
    expect(world.inExodusCastle()).toBe(true);
    for (let m = 0; m < 4; m++) {
      expect(world.member(m).bytes[48]).toBe(15);
      expect(world.member(m).bytes[40]).toBe(7);
    }
  }, 180000);
});

describe('in-castle Exodus resume (no prepare-exit)', () => {
  /** Synthetic Exodus castle: floor interior, panels on row 5, party at (28,6) with every prior milestone met. */
  function castleScene(seed = 5): World {
    const world = newWorld(seed);
    world.enterMap(MapId.ExodusCastle);
    world.party.location = Location.Castle;
    world.party.surfaceX = world.resources.misc.locationX[1]; // Exodus' castle, not Lord British's (inExodusCastle)
    world.current.tiles.fill(MapValue.Floor);
    world.monsters.bytes.fill(0);
    for (let x = 0x1e; x <= 0x21; x++) world.current.tiles[5 * world.current.size + x] = MapValue.Exodus;
    world.x = 28;
    world.y = 6;
    strong(world); // HP400/400, autos on
    ['T', 'F', 'C', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0)));
    world.member(2).bytes[21] = 50; // cleric WIS 50 (ambrosia unlock)
    world.member(3).bytes[20] = 50; // wizard INT 50
    for (let m = 0; m < 4; m++) {
      world.member(m).bytes[14] |= 0x80 | 0x70; // Kings + Fire/Force/Snake
      world.member(m).bytes[48] = 15; // exotic readied
      world.member(m).bytes[40] = 7; // exotic worn
    }
    world.member(0).bytes[14] |= 0x0f; // all four cards
    world.journal.serpentParted = true;
    return world;
  }

  it('runAutoplay resumes inside the castle from lastCard without a prepare-exit', async () => {
    const world = castleScene();
    expect(world.inExodusCastle()).toBe(true);
    expect(nextAutoplayGoal(world)).toBe('exodus');
    world.lastCard = 0x20; // L and S already inserted before the interruption
    const io = new FakeIO(world.resources);
    const result = await runAutoplay(world, io, hooks(world, io), {});
    expect(result.outcome).toBe('won');
    expect(world.party.bytes[15]).toBe(1); // destroyed by M + D only
    expect(world.lastCard).toBe(0x22);
    expect(world.current.id).toBe(MapId.ExodusCastle); // never prepare-exited to a town
    // No restart at L: re-inserting L/S against lastCard=0x20 is a wrong-card
    // death (interact.ts). Panel tiles cannot prove it post-win — safeExodus
    // floors the whole panel block on victory.
    expect(world.deathLog).toHaveLength(0);
    expect(world.member(0).hitPoints).toBe(400);
  }, 180000);

  it('insertExodusCards field-heal waits for mana regen, then casts to 90%+', async () => {
    const world = castleScene();
    // Holder at 80/100 (below the 90% heal line, above the 50% journey line):
    // the cleric cannot yet afford Sanctu (10), so the old cast-cap loop
    // healed nothing; the bounded loop waits endTurns for regen first.
    world.member(0).bytes[28] = 0;
    world.member(0).bytes[29] = 100;
    world.member(0).hitPoints = 80;
    world.member(2).mana = 8; // < Sanctu cost 10; regen (WIS 50) reaches it within the wait bound
    const io = new FakeIO(world.resources);
    expect(await insertExodusCards(world, io, hooks(world, io), { stopWhenHurtBelow: 50 }, policyState())).toBe('ok');
    expect(world.member(0).hitPoints).toBeGreaterThanOrEqual(90);
    expect(world.party.bytes[15]).toBe(1);
  }, 180000);

  it('insertExodusCards heal terminates at once when nobody can cast (no-cleric party)', async () => {
    const world = castleScene();
    ['T', 'F', 'F', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0))); // no cleric book
    world.member(0).hitPoints = 100; // 25% of 400: under the journey hurt line
    const moves0 = world.party.moves;
    const io = new FakeIO(world.resources);
    expect(await insertExodusCards(world, io, hooks(world, io), { stopWhenHurtBelow: 50 }, policyState())).toBe('hurt');
    expect(world.party.moves).toBe(moves0); // bounded heal burned no turns waiting; journey hurt-stopped at step 0
    expect(world.lastCard).toBe(0x1e);
  }, 180000);

  it('runAutoplay: panel progress resets the hurt streak, no-progress retries still bound at >3', async () => {
    const world = castleScene();
    ['T', 'F', 'F', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0))); // no field heal
    world.member(0).hitPoints = 300; // 75%: journeys run until the wound below
    world.lastCard = 0x1e;
    // Wound the holder once the first card lands (INSERT's ball pauses):
    // iteration 1 advances L then hurt-stops travelling to S. Later
    // iterations hurt-stop with no advance and must fail on the 4th.
    const io = new (class extends FakeIO {
      damaged = false;
      override async pause(): Promise<void> {
        if (!this.damaged && world.lastCard > 0x1e) {
          this.damaged = true;
          world.member(0).hitPoints = 100; // 25%: every later journey hurt-stops at step 0
        }
      }
    })(world.resources);
    const result = await runAutoplay(world, io, hooks(world, io), {});
    expect(io.damaged).toBe(true);
    expect(result.outcome).toBe('failed');
    // 1 advancing hurt (streak reset) + 4 non-advancing hurts (streak 1..4 > 3).
    // Without the reset the run would stop after 4 attempts.
    expect(result.goals).toEqual(['exodus', 'exodus', 'exodus', 'exodus', 'exodus']);
    expect(world.lastCard).toBe(0x1f);
    expect(world.deathLog).toHaveLength(0);
  }, 180000);

  it('runAutoplay: in-castle hurt retries with no panel progress fail honestly after 4 attempts', async () => {
    const world = castleScene();
    ['T', 'F', 'F', 'W'].forEach((c, m) => (world.member(m).bytes[23] = c.charCodeAt(0))); // no field heal
    world.member(0).hitPoints = 100; // 25%: insert journeys hurt-stop at step 0, nothing advances
    const io = new FakeIO(world.resources);
    const result = await runAutoplay(world, io, hooks(world, io), {});
    expect(result.outcome).toBe('failed');
    expect(result.goals).toEqual(['exodus', 'exodus', 'exodus', 'exodus']);
    expect(world.lastCard).toBe(0x1e);
    expect(world.deathLog).toHaveLength(0);
  }, 180000);
});
