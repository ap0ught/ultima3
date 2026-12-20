// A game's own settings go with its save (save.ts SavedSettings), after the Ultima IV port: a Classic game stays
// Classic on another device. "Try again from last save" keeps the player's choices since.
import { describe, expect, it } from 'vitest';
import { newWorld, savedCopy, FakeIO } from './helpers.ts';
import { restore } from '../src/game/save.ts';
import { validDir } from '../src/game/commands.ts';
import { MapValue } from '../src/game/tiles.ts';

describe("a save's own settings", () => {
  it('are kept with it and taken up when it is resumed or imported', () => {
    const classic = newWorld();
    Object.assign(classic, {
      rules: 'classic',
      poisonKills: true,
      starvation: 'classic',
      balancedXp: false,
      shipHelp: false,
      timer: 'fast',
    });
    const save = savedCopy(classic);

    const device = newWorld(); // Modern's settings
    let told = 0;
    device.onRulesChange = () => told++;
    expect(restore(device, save)).toBe(true);
    expect(device).toMatchObject({
      rules: 'classic',
      poisonKills: true,
      starvation: 'classic',
      balancedXp: false,
      shipHelp: false,
      timer: 'fast',
    });
    expect(told).toBe(1); // so the page remembers them
  });

  it('are left as the player set them on Try again, and by a save from before them', () => {
    const classic = newWorld();
    classic.rules = 'classic';
    classic.poisonKills = true;
    const save = savedCopy(classic);

    const device = newWorld();
    expect(restore(device, save, false)).toBe(true);
    expect(device.rules).toBe('modern');
    expect(device.poisonKills).toBe(false);

    delete save.settings;
    expect(restore(device, save)).toBe(true);
    expect(device.rules).toBe('modern');

    save.settings = { rules: 'nonsense' as never, timer: 'off', snapTargets: 'yes' as never, saveAtDeath: 'yes' as never };
    expect(restore(device, save)).toBe(true);
    expect(device).toMatchObject({ rules: 'modern', timer: 'off', snapTargets: true });
  });
});

describe('Save at a death', () => {
  it('goes with the save, off by default', () => {
    const world = newWorld();
    expect(world.saveAtDeath).toBe(false);
    world.saveAtDeath = true;
    const other = newWorld();
    expect(restore(other, savedCopy(world))).toBe(true);
    expect(other.saveAtDeath).toBe(true);
  });

  it('saves at a member’s death, but never at a wipe', () => {
    const world = newWorld();
    let saves = 0;
    world.onMemberDeath = () => saves++;
    expect(world.hurt(world.member(0), 9999)).toBe(true);
    expect(saves).toBe(0); // off by default: nothing saved
    world.saveAtDeath = true;
    expect(world.hurt(world.member(1), 9999)).toBe(true);
    expect(saves).toBe(1);
    expect(world.hurt(world.member(2), 9999)).toBe(true);
    expect(saves).toBe(2);
    expect(world.hurt(world.member(3), 9999)).toBe(true); // the wipe: "Try again" keeps its save
    expect(saves).toBe(2);
    expect(world.hurt(world.member(0), 10)).toBe(false); // a corpse takes no second death blow (no double save)
    expect(saves).toBe(2);
  });

  it('defers a multi-member damage effect to its end, saving once and never at a wipe', () => {
    const world = newWorld();
    let saves = 0;
    world.onMemberDeath = () => saves++;
    world.saveAtDeath = true;
    world.beginDamageEffect();
    world.hurt(world.member(0), 9999);
    world.hurt(world.member(1), 9999);
    world.hurt(world.member(2), 9999);
    expect(saves).toBe(0); // no half-dead party's save over the door save
    world.endDamageEffect();
    expect(saves).toBe(1); // once, with the survivor left
    // The same effect wiping everyone saves nothing: "Try again" keeps its save.
    world.beginDamageEffect();
    world.hurt(world.member(3), 9999);
    world.endDamageEffect();
    expect(saves).toBe(1);
  });

  it('defers a real multi-member lava step: one save with a survivor, none at a wipe', async () => {
    // All four unmarked against lava (marks & 0x20 clear), each at a chosen hp.
    const lavaScene = (hp: number[]) => {
      const world = newWorld();
      for (let m = 0; m < 4; m++) {
        const p = world.member(m);
        p.bytes[28] = 0x01;
        p.bytes[29] = 0x90; // 400 hp at most
        p.hitPoints = hp[m];
        p.bytes[14] &= ~0x20; // no Mark of Fire
        p.status = 'G';
      }
      return { world, io: new FakeIO(world.resources) };
    };

    // Three members at exactly lava damage (50) die in one step while the fourth survives.
    // Without batching each death fires the save over the door save: one at the end, not three.
    const { world, io } = lavaScene([50, 50, 50, 400]);
    let saves = 0;
    world.onMemberDeath = () => saves++;
    world.saveAtDeath = true;
    expect(await validDir(world, io, MapValue.Lava)).toBe(true);
    expect([0, 1, 2].map((m) => world.member(m).status)).toEqual(['D', 'D', 'D']);
    expect(world.member(3).alive).toBe(true);
    expect(saves).toBe(1);

    // The same step wiping all four saves nothing: "Try again" keeps its save.
    const wipe = lavaScene([50, 50, 50, 50]);
    let wipeSaves = 0;
    wipe.world.onMemberDeath = () => wipeSaves++;
    wipe.world.saveAtDeath = true;
    await validDir(wipe.world, wipe.io, MapValue.Lava);
    expect([0, 1, 2, 3].every((m) => wipe.world.member(m).status === 'D')).toBe(true);
    expect(wipeSaves).toBe(0);
  });

  it('saves at a lava death — a non-combat site — exactly once, and not at a lava wipe', async () => {
    // Every member unmarked against lava (marks & 0x20 clear) and sturdily built;
    // member 0 is exactly lava-damage (50) from death.
    const lavaScene = (hp0: number) => {
      const world = newWorld();
      for (let m = 0; m < 4; m++) {
        const p = world.member(m);
        p.bytes[28] = 0x01;
        p.bytes[29] = 0x90; // 400 hp at most
        p.hitPoints = 400;
        p.bytes[14] &= ~0x20; // no Mark of Fire
        p.status = 'G';
      }
      world.member(0).hitPoints = hp0;
      const io = new FakeIO(world.resources);
      return { world, io };
    };

    // A member at exactly 50 hp dies to the lava step: one save callback.
    // Stepping again hurts the living but never re-saves for the corpse.
    const { world, io } = lavaScene(50);
    let saves = 0;
    world.onMemberDeath = () => saves++;
    world.saveAtDeath = true;
    expect(await validDir(world, io, MapValue.Lava)).toBe(true); // lava is a steppable, hurting square
    expect(world.member(0).status).toBe('D');
    expect(saves).toBe(1);
    await validDir(world, io, MapValue.Lava);
    expect(saves).toBe(1); // no second death blow, no second save

    // One hit point above the damage: survives at 1 hp, nothing saved.
    const tough = lavaScene(51);
    let toughSaves = 0;
    tough.world.onMemberDeath = () => toughSaves++;
    tough.world.saveAtDeath = true;
    await validDir(tough.world, tough.io, MapValue.Lava);
    expect(tough.world.member(0).hitPoints).toBe(1);
    expect(toughSaves).toBe(0);

    // Dying to lava with Save at a death off: the death happens, no callback.
    const off = lavaScene(50);
    let offSaves = 0;
    off.world.onMemberDeath = () => offSaves++;
    await validDir(off.world, off.io, MapValue.Lava);
    expect(off.world.member(0).status).toBe('D');
    expect(offSaves).toBe(0);

    // A lava wipe: everyone else already dead, so member 0's lava death saves nothing
    // (the wipe keeps the unspoiled door save for "Try again").
    const wipe = lavaScene(50);
    for (const m of [1, 2, 3]) wipe.world.hurt(wipe.world.member(m), 9999);
    let wipeSaves = 0;
    wipe.world.onMemberDeath = () => wipeSaves++;
    wipe.world.saveAtDeath = true;
    await validDir(wipe.world, wipe.io, MapValue.Lava);
    expect(wipe.world.member(0).status).toBe('D');
    expect(wipeSaves).toBe(0);
  });
});
