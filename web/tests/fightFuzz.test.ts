// Seeded headless fight matrix (after py-exodus's batch idea, on this port's
// own Quick-fight machinery): whole fights played by auto-combat alone in a
// trial copy (trialWorld/UnseenIO, quickFights.ts), across monster shapes,
// Balanced XP on and off, diagonals on and off, and aboard ship -- asserting
// every fight terminates (won, wiped, or given up only at a wipe's prompt)
// and that no session cheat toggle is on (cheats.ts assertNoCheats), so a
// cheated run can never pass as a clean one.
import { describe, expect, it } from 'vitest';
import { newWorld } from './helpers.ts';
import { combat } from '../src/game/combat.ts';
import { UnseenIO, trialWorld } from '../src/game/quickFights.ts';
import { assertNoCheats } from '../src/game/cheats.ts';
import { MapValue } from '../src/game/tiles.ts';
import { PartyShape } from '../src/game/commands.ts';
import type { World } from '../src/game/world.ts';

interface Scenario {
  name: string;
  seed: number;
  shape: number;
  balancedXp: boolean;
  diagonals: boolean;
  aboard: boolean;
  levels?: number[];
  weapons?: number[];
  exoticBow?: boolean;
}

const SCENARIOS: Scenario[] = [
  { name: 'orcs, Balanced XP, classic steps', seed: 11, shape: MapValue.Orc >> 1, balancedXp: true, diagonals: false, aboard: false },
  { name: 'orcs, Classic XP rules, classic steps', seed: 12, shape: MapValue.Orc >> 1, balancedXp: false, diagonals: false, aboard: false },
  { name: 'skeletons, Balanced XP, diagonals', seed: 13, shape: MapValue.Skeleton >> 1, balancedXp: true, diagonals: true, aboard: false },
  {
    name: 'dragons, Classic XP rules, classic steps',
    seed: 14,
    shape: MapValue.Dragon >> 1,
    balancedXp: false,
    diagonals: false,
    aboard: false,
  },
  { name: 'a serpent aboard ship, Balanced XP', seed: 15, shape: 0x1a, balancedXp: true, diagonals: false, aboard: true },
  { name: 'a man-o-war aboard ship, Classic XP rules', seed: 16, shape: 0x1c, balancedXp: false, diagonals: false, aboard: true },
  {
    name: 'orcs, Classic XP level spread (lagging + training branches)',
    seed: 17,
    shape: MapValue.Orc >> 1,
    balancedXp: false,
    diagonals: false,
    aboard: false,
    levels: [25, 10, 5, 10],
  },
  {
    name: 'an Exotic holder with a spare bow in the bag',
    seed: 18,
    shape: MapValue.Orc >> 1,
    balancedXp: true,
    diagonals: false,
    aboard: false,
    weapons: [15, 6, 6, 6],
    exoticBow: true,
  },
];

/** A strong mixed party on Sosaria's grass (or aboard a frigate), ready for a seeded fight. */
function scene(s: Scenario): World {
  const world = newWorld(s.seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.x = world.y = 32;
  if (s.aboard) world.party.shape = PartyShape.Frigate;
  world.setDiagonalMoves(s.diagonals);
  world.balancedXp = s.balancedXp;
  const classes = ['F', 'C', 'W', 'T'];
  const weapons = s.weapons ?? [6, 2, 0, 3]; // sword, mace, Mittar wizard, sling
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    p.bytes[23] = classes[m].charCodeAt(0);
    p.bytes[48] = weapons[m];
    p.bytes[18] = p.bytes[19] = 60; // strength, dexterity
    p.bytes[28] = 0x01;
    p.bytes[29] = 0x90; // 400 hit points at most
    p.hitPoints = 400;
    p.mana = 99;
    p.status = 'G';
    if (s.levels) p.bytes[30] = s.levels[m] - 1;
  }
  if (s.exoticBow) world.party.setWeapons(5, 1);
  return world;
}

describe('the seeded fight matrix', () => {
  for (const s of SCENARIOS) {
    it(`terminates cleanly: ${s.name}`, async () => {
      const world = scene(s);
      assertNoCheats(world);
      const xpOf = (w: World) => [0, 1, 2, 3].map((m) => w.member(m).bytes[30] * 100 + w.member(m).bytes[31]);
      const beforeXp = xpOf(world);
      const trial = trialWorld(world);
      assertNoCheats(trial);
      const io = new UnseenIO(20_000);
      const holder: { combat: World['combat'] } = { combat: null };
      const redraw = io.redrawMap.bind(io);
      io.redrawMap = () => {
        holder.combat ??= trial.combat;
        redraw();
      };
      let thrown: unknown = null;
      try {
        await combat(trial, io, s.shape, 0);
      } catch (e) {
        thrown = e;
      }
      // Classify the ending exactly: victory (foes down, XP gained), a wipe
      // the unseen IO could not answer (GivenUp at checkAllDead's prompt),
      // or a resurrection return. Anything else is a failure, not a pass.
      // ('asked' is that unanswered prompt; 'bound' is 20,000 waits with
      // no termination — either counts only with every member dead.)
      let outcome: string;
      if (thrown) {
        expect(['asked', 'bound']).toContain((thrown as Error).message);
        expect([0, 1, 2, 3].every((m) => !trial.memberAlive(m))).toBe(true);
        outcome = 'wipe-given-up';
      } else if (trial.resurrecting) {
        outcome = 'resurrect';
      } else {
        expect(holder.combat).not.toBeNull();
        expect(holder.combat!.monsters.every((m) => m.hp <= 0)).toBe(true);
        expect(xpOf(trial).some((xp, m) => xp > beforeXp[m])).toBe(true);
        outcome = 'victory';
      }
      expect(['victory', 'wipe-given-up', 'resurrect']).toContain(outcome);
      // The trial fought in a copy: the real party is untouched, cheats still off.
      expect(world.member(0).hitPoints).toBe(400);
      assertNoCheats(world);
      assertNoCheats(trial);
    });
  }

  it('keeps a trial’s cheat toggles its own, and refuses a cheated run', () => {
    const world = newWorld(7);
    expect(() => assertNoCheats(world)).not.toThrow();
    const trial = trialWorld(world);
    trial.cheats.noFight = true;
    expect(world.cheats.noFight).toBe(false);
    expect(() => assertNoCheats(trial)).toThrow(/cheats are on/);
  });
});
