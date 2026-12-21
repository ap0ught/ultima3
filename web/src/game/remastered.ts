/**
 * remastered.ts
 *
 * The "Remastered" rules preset (this port): the New Exodus experience bonus
 * (World.xpBonus: dangerous areas pay more, growing totals pay less) plus real
 * power from every level-up. Modelled on Fox Cunning's NES "Ultima Exodus
 * Remastered" v2.06 release notes: on a level rise a character gains hit
 * points by profession and attribute points in its profession's main stats,
 * each attribute capped by race.
 *
 * Only the gains are taken from the remaster here; its starting HP, MP table,
 * spell changes and gear changes are not part of this preset (the base game's
 * rules stay as they were). Everything is opt-in: with any other rules set,
 * addExperience (actions.ts) never calls into this module.
 *
 * The tables are keyed by class letter, the same letters the career table uses
 * (F C W T P B L I D A R - see resources.misc.careerTable).
 */

import type { World } from './world.ts';
import { PlayerOffset } from './player.ts';
import { statLimit } from './interact.ts';

/**
 * Hit points gained per level, by profession: Fighter 125, Cleric 85,
 * Wizard 50, Thief 75, Paladin 110, Barbarian 150, Lark 65, Illusionist 55,
 * Druid 80, Alchemist 60, Ranger 100.
 */
export const REMASTERED_HP_PER_LEVEL: Readonly<Record<string, number>> = {
  F: 125,
  C: 85,
  W: 50,
  T: 75,
  P: 110,
  B: 150,
  L: 65,
  I: 55,
  D: 80,
  A: 60,
  R: 100,
};

/** Attribute indices as PlayerOffset orders them: 0 STR, 1 DEX, 2 INT, 3 WIS. */
const STAT_OFFSETS = [PlayerOffset.Strength, PlayerOffset.Dexterity, PlayerOffset.Intelligence, PlayerOffset.Wisdom] as const;

/**
 * Attribute points gained per level, by profession, as [stat, points] with
 * stat 0 STR, 1 DEX, 2 INT, 3 WIS: Fighter 2 STR; Cleric 2 WIS; Wizard 2 INT;
 * Paladin 1 STR + 1 WIS; Thief 2 DEX; Barbarian 1 STR + 1 DEX; Lark 1 STR +
 * 1 INT; Illusionist 1 DEX + 1 WIS; Druid 1 INT + 1 WIS; Alchemist 1 DEX +
 * 1 INT; Ranger 1 DEX + 1 WIS.
 */
export const REMASTERED_STAT_GAINS: Readonly<Record<string, readonly (readonly [number, number])[]>> = {
  F: [[0, 2]],
  C: [[3, 2]],
  W: [[2, 2]],
  P: [
    [0, 1],
    [3, 1],
  ],
  T: [[1, 2]],
  B: [
    [0, 1],
    [1, 1],
  ],
  L: [
    [0, 1],
    [2, 1],
  ],
  I: [
    [1, 1],
    [3, 1],
  ],
  D: [
    [2, 1],
    [3, 1],
  ],
  A: [
    [1, 1],
    [2, 1],
  ],
  R: [
    [1, 1],
    [3, 1],
  ],
};

/** The game's ceiling on a member's maximum hit points (Lord British's own, interact.ts). */
const MAX_HP_CAP = 9950;

/**
 * One level's remastered power for a member: raise max HP by the profession's
 * gain (capped) and heal the same amount, then add the profession's attribute
 * points up to each stat's racial limit (statLimit, the shrines' own cap).
 * Called once per level gained, so a jump of several levels grants each.
 */
export function grantRemasteredLevel(world: World, member: number): void {
  const p = world.member(member);
  const hpGain = REMASTERED_HP_PER_LEVEL[p.classLetter] ?? 0;
  if (hpGain > 0) {
    const newMax = Math.min(MAX_HP_CAP, p.maxHitPoints + hpGain);
    const gained = newMax - p.maxHitPoints;
    p.bytes[PlayerOffset.MaxHitPointsHi] = Math.floor(newMax / 256);
    p.bytes[PlayerOffset.MaxHitPointsLo] = newMax % 256;
    world.healActual(p, gained);
  }
  const race = Math.max(
    0,
    world.resources.strings.Races.findIndex((r) => r[0] === p.race),
  );
  for (const [stat, points] of REMASTERED_STAT_GAINS[p.classLetter] ?? []) {
    const offset = STAT_OFFSETS[stat];
    p.bytes[offset] = Math.min(statLimit(race, stat), p.bytes[offset] + points);
  }
}
