// Milestone checkpoint saves: capture at completed milestones, restore, cheat guard.
import { describe, expect, it, afterAll } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { newWorld, FakeIO, makeHooks } from './helpers.ts';
import {
  captureMilestone,
  clearMilestonesAfter,
  milestoneAchieved,
  milestoneByKey,
  restoreMilestoneSave,
  runAutoplay,
} from '../src/game/autoplay.ts';
import { exportSaveData, parseExport, restore, restoreExported } from '../src/game/save.ts';
import { playSeed } from '../tools/sim/seeded-run.ts';
import { MapValue } from '../src/game/tiles.ts';

function kingsWorld() {
  const world = newWorld(5);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  for (let m = 0; m < 4; m++) world.member(m).bytes[14] |= 0x80; // Mark of Kings for all
  world.party.gold = 777;
  return world;
}

describe('milestone checkpoints', () => {
  it('captures kings with a gold/marks snapshot; restore brings both back after mutation', () => {
    const world = kingsWorld();
    const cap = captureMilestone(world);
    expect(cap?.id).toBe('kings');
    expect(world.milestoneSaves.kings).toBeDefined();
    // Mutate: spend gold, kill member 0.
    world.party.gold = 0;
    world.hurt(world.member(0), 9999, 'test blow');
    expect(world.member(0).status).toBe('D');
    expect(restoreMilestoneSave(world, 'kings')).toBe(true);
    expect(world.party.gold).toBe(777);
    expect(world.member(0).status).toBe('G');
    expect(world.member(0).marks & 0x80).toBe(0x80);
  });

  it('is idempotent and captures the next milestone on the following call', () => {
    const world = kingsWorld();
    expect(captureMilestone(world)?.id).toBe('kings');
    expect(captureMilestone(world)).toBeNull(); // nothing new achieved
    world.party.setWeapons(15, 4);
    world.party.setArmour(7, 4);
    expect(milestoneAchieved(world, 'exotics')).toBe(true);
    expect(captureMilestone(world)?.id).toBe('exotics');
  });

  it('restore clears later milestones (session mirror + captured set)', () => {
    const world = kingsWorld();
    captureMilestone(world);
    world.party.setWeapons(15, 4);
    world.party.setArmour(7, 4);
    captureMilestone(world); // exotics
    expect(world.milestoneSaves.exotics).toBeDefined();
    expect(restoreMilestoneSave(world, 'kings')).toBe(true);
    expect(world.milestoneSaves.exotics).toBeUndefined();
    expect(world.milestoneCaptured.has('exotics')).toBe(false);
    expect(world.milestoneCaptured.has('kings')).toBe(true);
    clearMilestonesAfter(world, 'kings'); // idempotent no-op shape
    expect(world.milestoneCaptured.has('kings')).toBe(true);
  });

  it('cheat guard: no capture while any cheat toggle is on', () => {
    const world = kingsWorld();
    world.setInfiniteGold(true);
    expect(captureMilestone(world)).toBeNull();
    expect(world.milestoneSaves.kings).toBeUndefined();
    world.setInfiniteGold(false);
    world.cheats.noHurt = true;
    expect(captureMilestone(world)).toBeNull();
    world.cheats.noHurt = false;
    expect(captureMilestone(world)?.id).toBe('kings');
  });

  it('export JSON round-trips through parseExport/restoreExported', () => {
    const world = kingsWorld();
    const cap = captureMilestone(world)!;
    const text = exportSaveData(cap.data);
    const parsed = parseExport(text);
    const fresh = newWorld(9);
    expect(restoreExported(fresh, parsed)).toBe(true);
    expect(fresh.member(0).marks & 0x80).toBe(0x80);
    expect(fresh.party.gold).toBe(777);
    // And plain restore() of the captured SaveData works too.
    const fresh2 = newWorld(10);
    expect(restore(fresh2, cap.data)).toBe(true);
  });

  it('milestoneByKey maps digits to the listed captured order', () => {
    expect(milestoneByKey(['kings', 'exotics'], '1')).toBe('kings');
    expect(milestoneByKey(['kings', 'exotics'], '2')).toBe('exotics');
    expect(milestoneByKey(['kings'], '2')).toBeNull();
    expect(milestoneByKey(['kings'], 'x')).toBeNull();
    expect(milestoneByKey(['kings'], '')).toBeNull();
  });

  it('runAutoplay loop-top captures a milestone completed during manual play', async () => {
    const world = kingsWorld();
    world.autoJourney = true;
    const io = new FakeIO(world.resources);
    const result = await runAutoplay(world, io, makeHooks(world, io), { shouldStop: () => true });
    expect(result.outcome).toBe('stopped');
    expect(world.milestoneSaves.kings).toBeDefined();
    expect(io.output).toContain('Milestone saved:'); // printGoal wraps at 16 cols: "Milestone saved:\nMark of Kings"
    expect(io.output).toContain('Mark of Kings');
  }, 180000);

  describe('batch fixture writing', () => {
    const dir = join(process.cwd(), 'tools/sim/milestone-saves', `test-tmp-${process.pid}`);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('playSeed writes <seed>-kings.json export fixtures parseable by parseExport', async () => {
      const outcome = await playSeed(1, {
        rules: 'modern',
        party: 'standard',
        cheats: [],
        faithful: false,
        horses: false,
        reserve: 'off',
        maxMoves: 400_000,
        maxMs: 120_000,
        milestoneDir: dir,
      });
      expect(outcome.milestoneFiles).toContain('1-kings.json');
      const path = join(dir, '1-kings.json');
      expect(existsSync(path)).toBe(true);
      const parsed = parseExport(readFileSync(path, 'utf8'));
      const fresh = newWorld(3);
      expect(restoreExported(fresh, parsed)).toBe(true);
      expect(fresh.member(0).marks & 0x80).toBe(0x80); // kings checkpoint state
    }, 300000);
  });
});
