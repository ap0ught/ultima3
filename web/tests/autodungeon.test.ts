// Dungeon driving (autodungeon.ts): the real runDungeon loop under a policy IO.
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { runAutoDungeon } from '../src/game/autodungeon.ts';
import { DungeonCell } from '../src/game/world.ts';
import { Location } from '../src/game/party.ts';
import { MapId } from '../src/data/resources.ts';
import type { World } from '../src/game/world.ts';

/** A one-level dungeon: ladder up at (1,1), a chest at (3,1) on the east route, a mark at (5,2). */
function dungeon(seed = 5): { world: World; io: FakeIO } {
  const world = newWorld(seed);
  world.enterDungeon(MapId.FirstDungeon);
  world.party.location = Location.Dungeon;
  world.dungeon.tiles.fill(DungeonCell.Wall);
  for (let y = 1; y <= 3; y++) for (let x = 1; x <= 6; x++) world.dungeon.tiles[y * 16 + x] = DungeonCell.Open;
  world.dungeon.tiles[1 * 16 + 1] = DungeonCell.LadderUp;
  world.dungeon.tiles[1 * 16 + 3] = DungeonCell.Chest;
  world.dungeon.tiles[2 * 16 + 5] = DungeonCell.Mark;
  world.dungeon.level = 0;
  world.dungeon.heading = 1;
  world.dungeon.torch = 0;
  world.x = 1;
  world.y = 1;
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    p.bytes[28] = 0x01;
    p.bytes[29] = 0x90;
    p.hitPoints = 400;
    p.bytes[48] = 6;
    p.bytes[40] = 4;
    p.status = 'G';
  }
  world.party.gold = 100;
  world.party.torches = 3;
  world.autoJourney = true;
  return { world, io: new FakeIO(world.resources) };
}

describe('runAutoDungeon', () => {
  it('refuses to run outside a dungeon', async () => {
    const world = newWorld(5);
    world.autoJourney = true;
    expect(await runAutoDungeon(world, new FakeIO(world.resources))).toBe('stopped');
  });

  it('drives to a target cell, looting the chest on the way, then climbs out', async () => {
    const { world, io } = dungeon();
    const outcome = await runAutoDungeon(world, io, { target: { level: 0, x: 6, y: 2 } });
    expect(outcome).toBe('goal');
    expect(world.party.gold).toBeGreaterThan(100); // the chest at (3,1) was opened on the way
    expect(world.party.torches).toBe(2); // one torch lit for the trip
    expect(world.mapMode).toBe('off'); // the player's view mode restored
    expect(world.autoCombat).toBe(false); // as found (the driver enabled it only inside)
  });

  it('retries a chest whose first opening was a bomb trap, until it loots (seed 1006)', async () => {
    // Seed 1006's first 'G' on the (3,1) chest rolls the bomb trap: getChest
    // clears the cell, bombs the party and returns before the loot, so gold
    // stays 100. The driver must notice the missing loot and retry instead of
    // walking away from an unlooted chest.
    const { world, io } = dungeon(1006);
    expect(await runAutoDungeon(world, io, { mark: true, markAll: true })).toBe('mark');
    expect(world.party.gold).toBeGreaterThan(100);
  });

  it('skips a chest nobody can Safe-Chest when the party cannot survive the max bomb roll', async () => {
    const { world, io } = dungeon();
    for (let m = 0; m < 4; m++) {
      world.member(m).hitPoints = 100; // max bomb roll at level 0 is 127: nobody survives it whole
      world.member(m).mana = 0; // no Safe Chest caster (Appar Unem needs 5)
    }
    expect(await runAutoDungeon(world, io, { target: { level: 0, x: 6, y: 2 } })).toBe('goal');
    expect(world.party.gold).toBe(100); // chest left shut, gold untouched
    expect(world.dungeon.tiles[1 * 16 + 3] & DungeonCell.Chest).not.toBe(0); // still there for a stronger visit
    for (let m = 0; m < 4; m++) expect(world.member(m).hitPoints).toBe(100); // no trap rolled
  });

  it('takes the mark and climbs out', async () => {
    const { world, io } = dungeon();
    const outcome = await runAutoDungeon(world, io, { mark: true });
    expect(outcome).toBe('mark');
    expect([0, 1, 2, 3].some((m) => (world.member(m).marks & (1 << ((5 & 3) + 4))) !== 0)).toBe(true);
  });

  it('brands every living member with markAll, in one visit', async () => {
    const { world, io } = dungeon();
    expect(await runAutoDungeon(world, io, { mark: true, markAll: true })).toBe('mark');
    expect([0, 1, 2, 3].every((m) => (world.member(m).marks & (1 << ((5 & 3) + 4))) !== 0)).toBe(true);
  });

  it('markAll alone still goes for the mark (the planner passes only markAll)', async () => {
    const { world, io } = dungeon();
    expect(await runAutoDungeon(world, io, { markAll: true })).toBe('mark');
    expect([0, 1, 2, 3].every((m) => (world.member(m).marks & (1 << ((5 & 3) + 4))) !== 0)).toBe(true);
  });

  it('heals an unmarked member past the rod burn before branding (the 1‑HP stall)', async () => {
    const { world, io } = dungeon();
    const bit = 1 << ((5 & 3) + 4);
    for (let m = 1; m < 4; m++) world.member(m).bytes[14] |= bit; // only member 0 lacks the mark
    world.member(0).hitPoints = 1; // below ROD_BURN (50): the rod will not touch them
    world.member(0).status = 'P'; // poisoned: regen creep is pinned by poison damage (the batch stall)
    world.member(2).mana = 25; // the Cleric can Sanctu them back over the line
    world.member(2).hitPoints = 400;
    expect(await runAutoDungeon(world, io, { mark: true, markAll: true })).toBe('mark');
    expect((world.member(0).marks & bit) !== 0).toBe(true);
  }, 15000);

  it('climbs out unreachable instead of branding forever when no heal is possible', async () => {
    const { world, io } = dungeon();
    const bit = 1 << ((5 & 3) + 4);
    for (let m = 1; m < 4; m++) world.member(m).bytes[14] |= bit;
    world.member(0).hitPoints = 1;
    world.member(0).status = 'P';
    world.member(2).status = 'D'; // the Cleric is dead: nobody can heal member 0 over the burn
    world.member(2).hitPoints = 0;
    expect(await runAutoDungeon(world, io, { mark: true, markAll: true })).toBe('unreachable');
  }, 15000);

  it('steers to the wanted mark bit past a nearer decoy mark cell', async () => {
    const { world, io } = dungeon();
    world.dungeon.tiles[2 * 16 + 2] = DungeonCell.Mark; // decoy: bit 0x40, two steps away
    expect(await runAutoDungeon(world, io, { mark: true, markAll: true, markBit: 0x20 })).toBe('mark');
    expect([0, 1, 2, 3].every((m) => (world.member(m).marks & 0x20) !== 0)).toBe(true);
  });

  it('climbs straight out when no goal is set', async () => {
    const { world, io } = dungeon();
    world.x = 3;
    world.y = 2;
    expect(await runAutoDungeon(world, io)).toBe('exited');
  });

  it('hands manual control back inside the dungeon when stopped, and resumes when turned back on', async () => {
    const { world, io } = dungeon();
    world.x = 4; // east of the chest: policy steps west onto it, opens it, then the stop lands
    let checks = 0;
    io.keys = ['4', '4', 'K']; // manual: west, west to the ladder, then klimb out
    const outcome = await runAutoDungeon(world, io, { shouldStop: () => ++checks > 2 });
    expect(outcome).toBe('stopped');
  });

  it("after a manual takeover, follow-up prompts read the player's keys, not the policy's", async () => {
    const { world, io } = dungeon();
    world.x = 4;
    let checks = 0;
    const before = [0, 1, 2, 3].map((m) => world.party.memberRosterNumber(m));
    // Manual: Order, swap members 2 and 3, then west, west to the ladder, klimb out.
    // The policy would cancel a bare "Who?" without consuming a key, so the
    // roster swap proves chooseMember handed the prompts to the player.
    io.keys = ['M', '2', '3', '4', '4', 'K'];
    const outcome = await runAutoDungeon(world, io, { shouldStop: () => ++checks > 2 });
    expect(outcome).toBe('stopped');
    const after = [0, 1, 2, 3].map((m) => world.party.memberRosterNumber(m));
    expect(after[1]).toBe(before[2]);
    expect(after[2]).toBe(before[1]);
  });

  it('routes around a Bomb trap floor tile instead of stepping on it (dungeon 415 L0 (7,7) class)', async () => {
    const { world, io } = dungeon();
    // A trap sits on the direct east route (3,1); a clear detour runs south.
    world.dungeon.tiles[1 * 16 + 3] = DungeonCell.Trap; // was a chest in the base layout
    // Open a detour row so the target is still reachable without the trap.
    for (let x = 1; x <= 6; x++) world.dungeon.tiles[2 * 16 + x] = DungeonCell.Open;
    const outcome = await runAutoDungeon(world, io, { target: { level: 0, x: 6, y: 1 } });
    expect(outcome).toBe('goal');
    // The trap must never have been stepped on (stepping clears it to Open and
    // rolls the disarm/bomb); routing around leaves it intact and the party unharmed.
    expect(world.dungeon.tiles[1 * 16 + 3]).toBe(DungeonCell.Trap);
    for (let m = 0; m < 4; m++) expect(world.member(m).hitPoints).toBe(400);
  });
});
it('wind cell on the route: moves off first instead of ignite-looping (Fires (12,11) stall)', async () => {
  const { world, io } = dungeon();
  world.dungeon.tiles[1 * 16 + 2] = DungeonCell.Wind; // east route passes over wind
  world.dungeon.torch = 1; // expires on the step into the wind cell
  world.party.torches = 5;
  const outcome = await runAutoDungeon(world, io, { target: { level: 0, x: 6, y: 2 } });
  expect(outcome).toBe('goal');
  // Ignites: dungeon entry, after the chest, and at the ladder on the way
  // out (the exit route re-crosses the wind cell, which blows the torch
  // out again — that one is legitimate). The pre-fix driver instead
  // re-ignited ON the wind cell until the whole stack (5) burned out.
  expect(world.party.torches).toBe(2);
}, 180000);

it('sealed pocket: no-progress bound reports stalled instead of ending the game', async () => {
  const { world, io } = dungeon();
  world.dungeon.tiles.fill(DungeonCell.Wall);
  world.dungeon.tiles[1 * 16 + 1] = DungeonCell.Writing; // one sealed cell, no ladders, no encounters
  world.x = 1;
  world.y = 1;
  world.dungeon.level = 0;
  world.dungeon.heading = 1;
  // Batch semantics (handOff false): a terminal give-up must return promptly
  // with its own outcome instead of setting world.done or waiting forever for
  // a player who is not there.
  const outcome = await runAutoDungeon(world, io, { target: { level: 0, x: 5, y: 5 }, handOff: false });
  expect(outcome).toBe('stalled');
  expect(world.done).toBe(false);
  expect(world.dungeon.exit).toBe(true);
}, 180000);

it('raid: loots every reachable level-0 chest, then climbs out with goal', async () => {
  const { world, io } = dungeon();
  world.dungeon.tiles[3 * 16 + 6] = DungeonCell.Chest; // second chest off the east route
  const gold0 = world.party.gold;
  const outcome = await runAutoDungeon(world, io, { raid: true });
  expect(outcome).toBe('goal');
  expect(world.party.gold).toBeGreaterThan(gold0 + 30); // at least the (3,1) chest looted
  expect(world.dungeon.tiles[1 * 16 + 3] & DungeonCell.Chest).toBe(0);
  expect(world.dungeon.tiles[3 * 16 + 6] & DungeonCell.Chest).toBe(0);
}, 180000);
