// Tombstones: per-character death log (who / why / how old / where).
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO, makeHooks } from './helpers.ts';
import { moveMonsters } from '../src/game/monsters.ts';
import { bombTrap } from '../src/game/actions.ts';
import { MapId } from '../src/data/resources.ts';
import { Location } from '../src/game/party.ts';
import { validDir } from '../src/game/commands.ts';
import { combat } from '../src/game/combat.ts';
import { ageChars } from '../src/game/turn.ts';
import { processMagic } from '../src/game/spells.ts';
import { serialize, restore } from '../src/game/save.ts';
import { MapValue } from '../src/game/tiles.ts';
import { aggregateAreaDanger } from '../src/game/world.ts';
import { endTurn } from '../src/game/turn.ts';
import { shop } from '../src/game/shops.ts';
import { trialWorld } from '../src/game/quickFights.ts';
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
    expect(world.deathLog[1].revivedCount).toBe(1);
    expect(world.deathLog[1].revivalMethod).toBe('Surmandum');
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

  it('surface shooter fireballs attribute to the shooter, not a generic bomb trap', async () => {
    for (const [type, name] of [
      [MapValue.Pirate, 'Pirate'],
      [MapValue.Dragon, 'Dragon'],
    ] as const) {
      const world = surfaceWorld(5);
      const io = new FakeIO(world.resources);
      for (let m = 1; m < 4; m++) world.member(m).status = 'D'; // solo target
      world.member(0).hitPoints = 10;
      const mon = world.monsters;
      mon.setType(0, type);
      mon.setTileUnder(0, MapValue.Grass);
      // Pirate shoots from range 3 before closing; Dragon closes to melee —
      // either way the tombstone must name the shooter, not a generic trap.
      mon.setPosition(0, type === MapValue.Dragon ? 38 : 35, 32);
      mon.setHp(0, 0xc0);
      world.putXYVal(type, mon.x(0), 32);
      const hooks = makeHooks(world, io);
      try {
        for (let t = 0; t < 16 && world.deathLog.length === 0; t++) await moveMonsters(world, io, hooks);
      } catch {
        // Dragon melee combat can outrun the fake key queue; the tombstone lands first.
      }
      expect(world.deathLog).toHaveLength(1);
      expect(world.deathLog[0].killer).toBe(name);
      if (name === 'Pirate') expect(world.deathLog[0].cause).toBe('fireball');
    }
  });

  it('dungeon trap-cell deaths stay killer Bomb trap; castle fireballs name the castle', async () => {
    const world = surfaceWorld();
    const io = new FakeIO(world.resources);
    world.enterDungeon(MapId.FirstDungeon);
    world.party.location = Location.Dungeon;
    for (let m = 0; m < 4; m++) world.member(m).hitPoints = 1; // any bomb roll kills
    await bombTrap(world, io); // direct trap-cell call shape (dungeon.ts site)
    expect(world.deathLog.length).toBeGreaterThan(0);
    expect(world.deathLog[0].killer).toBe('Bomb trap');

    const castle = surfaceWorld();
    castle.enterMap(MapId.ExodusCastle);
    castle.party.location = Location.Castle;
    castle.member(0).hitPoints = 5;
    const hooks = makeHooks(castle, new FakeIO(castle.resources));
    await hooks.bombTrap({ killer: 'Exodus castle fireball', cause: 'fireball' });
    const t = castle.deathLog.at(-1);
    expect(t?.killer).toBe('Exodus castle fireball');
    expect(t?.cause).toBe('fireball');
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
  describe('area danger exposure', () => {
    it('endTurn increments moves per area distinctly (surface vs town)', async () => {
      const world = surfaceWorld();
      const io = new FakeIO(world.resources);
      const hooks = makeHooks(world, io);
      await endTurn(world, io, hooks);
      await endTurn(world, io, hooks);
      expect(world.areaStats['map:420']?.moves).toBe(2);
      world.enterMap(MapId.FirstTown);
      world.party.location = Location.Town;
      world.x = 1;
      world.y = 32;
      await endTurn(world, io, hooks);
      expect(world.areaStats['map:402']?.moves).toBe(1);
      expect(world.areaStats['map:420']?.moves).toBe(2); // untouched by the town turn
    });

    it('combat start increments fights for the dungeon areaKey', async () => {
      const world = surfaceWorld(42);
      world.enterDungeon(MapId.FirstDungeon);
      world.party.location = Location.Dungeon;
      world.autoCombat = true;
      for (let m = 0; m < 4; m++) {
        world.member(m).hitPoints = 400;
        world.member(m).bytes[48] = 2;
      }
      const io = new FakeIO(world.resources);
      await combat(world, io, MapValue.Orc >> 1, 0);
      expect(world.areaStats['dungeon:412:L0']?.fights).toBe(1);
      expect(world.areaStats['dungeon:412:L0']?.moves ?? 0).toBeGreaterThan(0); // combat rounds count as moves there
    });

    it('a death increments deaths for its tombstone areaKey', () => {
      const world = surfaceWorld();
      world.enterMap(MapId.FirstTown);
      world.party.location = Location.Town;
      world.x = 1;
      world.y = 32;
      world.hurt(world.member(0), 9999, 'Lava');
      expect(world.deathLog[0].areaKey).toBe('map:402');
      expect(world.areaStats['map:402']?.deaths).toBe(1);
    });

    it('aggregate computes clean rates and excludes cheat deaths from the headline', () => {
      const t = (areaKey: string, level: number, ageMoves: number, cheatsActive: string[] = []) =>
        ({
          slot: 0,
          name: 'X',
          classLetter: 'F',
          race: 'H',
          level,
          maxHitPoints: 100,
          cause: 'Lava',
          killer: 'Lava',
          accomplishment: 'No great deeds',
          accomplishments: [],
          mapId: 420,
          place: 'Sosaria',
          areaKey,
          x: 1,
          y: 1,
          inCombatMonsterShape: null,
          movesAtDeath: ageMoves,
          ageMoves,
          lifeNumber: 1,
          cheatsActive,
          revivedCount: 0,
          revivalMethod: null,
        }) as never;
      const rows = aggregateAreaDanger([
        {
          seed: 1,
          tombstones: [t('map:420', 3, 100), t('map:420', 7, 300), t('map:420', 7, 500, ['Infinite gold']), t('dungeon:412:L0', 12, 50)],
          areaStats: { 'map:420': { moves: 10000, fights: 40, deaths: 3 }, 'dungeon:412:L0': { moves: 2000, fights: 10, deaths: 1 } },
        },
      ]);
      const surf = rows.find((r) => r.areaKey === 'map:420')!;
      expect(surf.deaths).toBe(2); // clean only
      expect(surf.cheatDeaths).toBe(1);
      expect(surf.deathsPer1000Moves).toBeCloseTo(0.2);
      expect(surf.deathsPer100Fights).toBeCloseTo(5);
      expect(surf.avgAgeMoves).toBe(200); // clean ages (100, 300)
      expect(surf.bands['1-4']).toEqual({ deaths: 1, avgAgeMoves: 100 });
      expect(surf.bands['5-9']).toEqual({ deaths: 1, avgAgeMoves: 300 });
      const dg = rows.find((r) => r.areaKey === 'dungeon:412:L0')!;
      expect(dg.deathsPer1000Moves).toBeCloseTo(0.5);
      expect(rows[0].areaKey).toBe('dungeon:412:L0'); // sorted by rate desc
    });

    it('trial copies do not pollute the real areaStats', () => {
      const world = surfaceWorld();
      const trial = trialWorld(world);
      trial.noteAreaMove();
      trial.noteAreaMove();
      expect(world.areaStats['map:420']).toBeUndefined();
      expect(trial.areaStats['map:420']?.moves).toBe(2);
    });
  });

  describe('cheats snapshot + revival tracking', () => {
    it('records active cheats per tombstone; clean deaths record []', () => {
      const world = surfaceWorld();
      world.hurt(world.member(0), 9999, 'Lava');
      expect(world.deathLog[0].cheatsActive).toEqual([]);
      world.cheats.infiniteGold = true;
      world.hurt(world.member(1), 9999, 'Lava');
      expect(world.deathLog[1].cheatsActive).toEqual(['Infinite gold']);
      expect(world.deathLog[0].cheatsActive).toEqual([]); // earlier tombstone unchanged
    });

    it('healer recall of ashes records revivalMethod Healer: Recalling', async () => {
      const world = surfaceWorld();
      world.enterMap(MapId.FirstTown);
      world.party.location = Location.Town;
      world.hurt(world.member(0), 9999, 'Lava'); // first death (life 1)
      world.member(0).status = 'A'; // a failed Surmandum left ashes
      world.party.gold = 2000;
      const io = new FakeIO(world.resources);
      io.keys = ['4', 'Y', '1']; // Recalling (900gp), confirm, whom = member 1
      await shop(world, io, 2, 2); // healer, payer member 2
      expect(world.member(0).status).toBe('G');
      world.hurt(world.member(0), 9999, 'Lava');
      const t = world.deathLog.at(-1)!;
      expect(t.revivalMethod).toBe('Healer: Recalling');
      expect(t.revivedCount).toBe(1);
      expect(t.lifeNumber).toBe(2);
    });
  });
});
