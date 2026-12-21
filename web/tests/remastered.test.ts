// The Remastered rules preset: the New Exodus XP bonus plus the remaster's power from level-ups
// (Fox Cunning's NES "Ultima Exodus Remastered" v2.06 tables - see remastered.ts).
import { describe, expect, it } from 'vitest';
import { newWorld, savedCopy, FakeIO } from './helpers.ts';
import { restore } from '../src/game/save.ts';
import { chooseRules } from '../src/game/menu.ts';
import { addExperience } from '../src/game/actions.ts';
import { grantRemasteredLevel } from '../src/game/remastered.ts';
import { PlayerOffset } from '../src/game/player.ts';
import { statLimit } from '../src/game/interact.ts';
import type { MenuOption } from '../src/game/io.ts';

/** Records the Rules menu it was shown, then answers like the plain fake. */
class RulesIO extends FakeIO {
  offered: MenuOption[] = [];
  override async chooseFromList(options: MenuOption[]): Promise<string> {
    this.offered = options;
    return super.chooseFromList(options);
  }
}

describe('Remastered rules preset', () => {
  it('is a visible Rules choice that turns on the XP bonus and Modern gentleness', async () => {
    const world = newWorld(5);
    world.party.rulesPending = true;
    const io = new RulesIO(world.resources);
    io.keys.push('R');
    expect(await chooseRules(world, io)).toBe(true);
    expect(world).toMatchObject({
      rules: 'remastered',
      xpBonus: true,
      poisonKills: false,
      starvation: 'mild',
      balancedXp: true,
      timer: 'slow',
      shipHelp: true,
    });
    expect(world.party.rulesPending).toBe(false);
    // A visible Rules option, not a hidden cheat.
    expect(io.offered.map((o) => o.key)).toEqual(['M', 'C', 'S', 'R']);
    expect(io.offered.find((o) => o.key === 'R')?.label).toContain('Remastered');
  });

  it('the other presets do not turn the bonus on', async () => {
    for (const [key, rules] of [
      ['M', 'modern'],
      ['C', 'classic'],
      ['S', 'story'],
    ] as const) {
      const world = newWorld(5);
      const io = new FakeIO(world.resources);
      io.keys.push(key);
      expect(await chooseRules(world, io)).toBe(true);
      expect(world.rules).toBe(rules);
      expect(world.xpBonus).toBe(false);
    }
  });

  it('comes back Remastered - and only Remastered keeps the bonus - when a game is resumed', () => {
    const world = newWorld();
    world.rules = 'remastered';
    world.xpBonus = true;
    const device = newWorld();
    device.xpBonus = false;
    expect(restore(device, savedCopy(world))).toBe(true);
    expect(device.rules).toBe('remastered');
    expect(device.xpBonus).toBe(true);
    // A non-Remastered save does not inherit the previous game's bonus.
    const modern = newWorld();
    modern.rules = 'modern';
    expect(restore(device, savedCopy(modern))).toBe(true);
    expect(device.rules).toBe('modern');
    expect(device.xpBonus).toBe(false);
  });
});

describe('Remastered level-up power', () => {
  // The notes' tables, restated here independently of the implementation.
  const notes: [string, number, Record<number, number>][] = [
    ['F', 125, { 0: 2 }],
    ['C', 85, { 3: 2 }],
    ['W', 50, { 2: 2 }],
    ['T', 75, { 1: 2 }],
    ['P', 110, { 0: 1, 3: 1 }],
    ['B', 150, { 0: 1, 1: 1 }],
    ['L', 65, { 0: 1, 2: 1 }],
    ['I', 55, { 1: 1, 3: 1 }],
    ['D', 80, { 2: 1, 3: 1 }],
    ['A', 60, { 1: 1, 2: 1 }],
    ['R', 100, { 1: 1, 3: 1 }],
  ];

  it('grants every profession its HP and its main attribute points', () => {
    for (const [cls, hp, stats] of notes) {
      const world = newWorld(5);
      const p = world.member(0);
      p.bytes[PlayerOffset.Class] = cls.charCodeAt(0);
      p.bytes[PlayerOffset.Race] = 'H'.charCodeAt(0); // Human: cap 75 in every stat
      for (let s = 0; s < 4; s++) p.bytes[PlayerOffset.Strength + s] = 10;
      const maxBefore = p.maxHitPoints;
      p.hitPoints = 1;
      grantRemasteredLevel(world, 0);
      expect(p.maxHitPoints, cls).toBe(maxBefore + hp);
      expect(p.hitPoints, cls).toBe(1 + hp); // healed the same amount it gained
      for (let s = 0; s < 4; s++) expect(p.bytes[PlayerOffset.Strength + s], `${cls} stat ${s}`).toBe(10 + (stats[s] ?? 0));
    }
  });

  it('caps attribute gains by race and max HP by the game ceiling', () => {
    const world = newWorld(5);
    const p = world.member(0);
    p.bytes[PlayerOffset.Class] = 'F'.charCodeAt(0);
    p.bytes[PlayerOffset.Race] = 'H'.charCodeAt(0);
    p.bytes[PlayerOffset.Strength] = statLimit(0, 0); // at the racial limit
    const max = 9940;
    p.bytes[PlayerOffset.MaxHitPointsHi] = Math.floor(max / 256);
    p.bytes[PlayerOffset.MaxHitPointsLo] = max % 256;
    grantRemasteredLevel(world, 0);
    expect(p.bytes[PlayerOffset.Strength]).toBe(statLimit(0, 0));
    expect(p.maxHitPoints).toBe(9950); // the ceiling, not 9940 + 125
  });

  it('is applied once per level crossed, and only under the Remastered rules', () => {
    const world = newWorld(5);
    const io = new FakeIO(world.resources);
    const p = world.member(0);
    p.bytes[PlayerOffset.Class] = 'F'.charCodeAt(0);
    p.bytes[30] = 0;
    p.bytes[31] = 90;
    const maxBefore = p.maxHitPoints;
    world.rules = 'modern';
    addExperience(world, io, 0, 20); // one level, but not Remastered
    expect(p.bytes[30]).toBe(1);
    expect(p.maxHitPoints).toBe(maxBefore);
    world.rules = 'remastered';
    addExperience(world, io, 0, 200); // level 1 -> 3: two levels
    expect(p.bytes[30]).toBe(3);
    expect(p.maxHitPoints).toBe(maxBefore + 2 * 125);
  });
});
