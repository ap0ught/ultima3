/**
 * autocombat.ts
 *
 * Auto-combat: a port of LairWare's UltimaAutocombat.c. This is one of the
 * Macintosh additions rather than part of the Apple II game.
 *
 * The idea is the same as the original's: the AI never touches the fight
 * directly. Each turn it decides what the active member should do and
 * returns the keys a player would press to do it. Combat feeds those keys
 * to the normal prompts, so an automatic turn goes through exactly the same
 * code as a manual one. (The C version pushed the keys into its `Macro[]`
 * queue, which `GetKeyMouse` drained before reading the real keyboard.)
 *
 * The decision list, in priority order, per `AutoCombat()`:
 *  1. Nearly dead and in reach of a monster: step somewhere safe.
 *  2. Orcs and a wizard type: cast Repond once. Skeletons and a cleric
 *     type: cast Pontori once. (With Balanced XP off, a lagging caster
 *     may be left the one-shot spell's experience: item 8.)
 *  3. A training caster under Classic XP rules (item 8), then the big
 *     spells when the threat is big: the nameless wizard spell, or the
 *     cleric's ZXKUQYB against a bigger one.
 *  4. A cleric type with someone in real danger: a heal on whoever is
 *     nearest death (this port's rule; see `HEAL_BLOWS`).
 *  5. Spare-bow switching: an Exotic holder readies a plain bow when no
 *     monster can be reached, and the Exotic again when one can.
 *  6. A ranged weapon (or a wizard's Mittar, Fulgar at sea): fire at a
 *     monster in line, else step to a square that lines one up.
 *  7. In a ship fight against swimmers, keep off the squares they can
 *     strike from (the sea stand-off), rather than standing in a gap.
 *  8. A hand weapon: attack an adjacent monster, else step toward the
 *     nearest. With Balanced XP off, kills may be left to a lagging
 *     member (the Classic XP rules).
 *  (Post-combat, not a decision: fieldResurrectAfterCombat raises any
 *  member the fight killed, on the spot — resurrection spells refuse to
 *  work during a fight, so this runs at victory, never inside it. Watch
 *  mode also paces rounds at AUTO_PACE_MS and logs `R<n> Name (Class):`
 *  per member turn — combat.ts, gated to autoCombat.)
 *  There is no distance-maximising flee: item 1 steps one square out of
 *  reach, and a nearly-dead member otherwise passes (if another can
 *  fight) or fights on; it does not retreat to gain distance.
 *
 * Diagnostic cheats and decision fidelity: FULLMP/infinite-gold normally
 * change what the planner sees (99 mana / max gold) — the ladder's faithful
 * mode (World.cheatFaithfulDecisions) judges affordability on raw mana and
 * the shadow purse instead, so the choice set matches legit play while the
 * resources never empty. NOHURT is the irreducible divergence: HP never
 * dropping blinds the nearly-dead/heal logic entirely (batch traces flag
 * fights entered at full HP under NOHURT so peel results stay readable).
 *
 * The original's "no diagonals" preference is the diagonal-moves setting
 * here: with it off, the member neither steps, attacks nor fires diagonally,
 * though it still expects monsters to.
 *
 * Items 3 (training), 5, 6 (the breadth-first line-up step and Fulgar at
 * sea), 7 and 8 (the lagging-member reservation) are adapted from py-exodus
 * (auto_combat.py; Copyright (c) 2026 John B. Fleming, MIT -- see that
 * repository's LICENSE). They are re-based on this port's own rules --
 * the scaled nearly-dead threshold, danger-based healing, the pooled
 * party bag, the diagonal-moves setting and the keystroke interface --
 * rather than py-exodus's flat thresholds and per-member packs. No text
 * or assets were taken.
 */

import { World } from './world.ts';
import { Shape } from './tiles.ts';
import { Key, type GameIO } from './io.ts';
import { monsterAt, heaviestBlow, playerDamageMax } from './combat.ts';
import { processMagic, spellCost, spellBooks } from './spells.ts';
import { delegateIo } from './autojourney.ts';
import { Location } from './party.ts';

const MISSING = 255;
/** The plain bow and the Exotic, by weapon index (actions.ts Ready letters F and P). */
const BOW_WEAPON = 5;
const EXOTIC_WEAPON = 15;
/** Sea-creature shapes that swim up to a ship's hull (tiles.ts Shape). */
const SEA_SWIMMERS = [0x1a, 0x1c]; // Serpent, Man-O-War
const SHIP_SHAPE = 0x16;
/** Classic XP rules: a member this many levels under the party's best may be left kills. */
const LAG_LEVELS = 2;

/**
 * "Nearly dead": under a quarter of maximum hit points, at most 50. The
 * Mac used a flat 50, written for parties with hundreds of hit points; a
 * new character has 100, and would have spent half the fight running.
 * py-exodus keeps the flat line: NEARLY_DEAD_HP = 50 absolute
 * (combat/auto_combat.py), whatever the member's maximum.
 */
function nearlyDeadAt(maxHitPoints: number): number {
  return Math.min(50, Math.max(15, Math.floor(maxHitPoints / 4)));
}
/**
 * A heal is worth a turn when someone is in real danger: under this many of the monsters' heaviest blows from death
 * (a round can bring several), or twice "nearly dead", whichever is more. Not a share of their maximum: Sanctu heals
 * 10 to 30, and a party with a thousand hit points spent its fights on it, a cleric at half healing a few points a
 * turn and never fighting. The Mac healed anyone under 75.
 * py-exodus keeps that Mac rule flat too: Sanctu only (never Sanctu Mani
 * in combat), and only for a member under 75 HP absolute (SANCTU_BELOW_HP).
 */
const HEAL_BLOWS = 4;
/** Sanctu Mani (20 to 100, 50 mana) in place of Sanctu (10 to 30, 10 mana) once the wound is bigger than this. */
const GREAT_HEAL_WOUND = 60;

/** Monster shapes that poison, and so count double as a threat. */
const POISONOUS = [0x1c, 0x3c, 0x38];
const ORCS = 0x30;
const SKELETONS = 0x32;
const DRAGONS = 0x3a;

/** Ranged weapons: sling, bow, +2 bow, +4 bow. */
const RANGED_WEAPONS = [3, 5, 9, 13];
const MAGIC_BOWS = [9, 13];

/** The keypad digit for a step of (dx, dy), or null for no movement. */
function directionKey(dx: number, dy: number): string | null {
  if (dx === -1 && dy === 1) return '1';
  if (dx === 0 && dy === 1) return '2';
  if (dx === 1 && dy === 1) return '3';
  if (dx === -1 && dy === 0) return '4';
  if (dx === 1 && dy === 0) return '6';
  if (dx === -1 && dy === -1) return '7';
  if (dx === 0 && dy === -1) return '8';
  if (dx === 1 && dy === -1) return '9';
  return null;
}

/** The eight neighbouring steps, orthogonal first as the original checked them. */
const NEIGHBOURS: [number, number][] = [
  [0, 1],
  [-1, 1],
  [1, 1],
  [-1, 0],
  [1, 0],
  [0, -1],
  [-1, -1],
  [1, -1],
];

/**
 * The planner for one member's turn. It is a class only so the helpers can
 * share the fight state and the predicted monster positions.
 */
class Planner {
  private readonly c;
  /** Where each monster is expected to be next turn (`futureMonX/Y`). */
  private readonly futureX: number[] = [];
  private readonly futureY: number[] = [];
  /** May this member move, attack and fire diagonally? */
  private readonly diagonals: boolean;

  constructor(
    private readonly world: World,
    private readonly member: number,
  ) {
    this.c = world.combat!;
    this.diagonals = world.diagonalMoves;
    this.setupNow();
  }

  /** Is (dx, dy) a step this member may take? */
  private allowed(dx: number, dy: number): boolean {
    return this.diagonals || dx === 0 || dy === 0;
  }

  /** Which spell books a member's class casts from (spells.ts spellBooks, for one member). */
  private books(m: number): { wizard: boolean; cleric: boolean } {
    const careers = String.fromCharCode(...this.world.resources.misc.careerTable);
    const i = careers.indexOf(this.world.member(m).classLetter);
    const isMulti = i === 8 || i === 10; // Druid, Ranger
    return { wizard: i === 2 || i === 6 || i === 9 || isMulti, cleric: i === 1 || i === 4 || i === 7 || isMulti };
  }

  /** Is this member on the board (placed, not dead or absent)? */
  private placed(m: number): boolean {
    const p = this.c.members[m];
    return !!p && p.x !== MISSING && p.x >= 0 && p.x <= 10;
  }

  private levelOf(m: number): number {
    return this.world.member(m).level;
  }

  /** Total experience: the level byte is also the hundreds of experience (player.ts). */
  private totalExperience(m: number): number {
    const p = this.world.member(m);
    return p.bytes[30] * 100 + p.bytes[31];
  }

  /**
   * Who a cleric's heal is worth a turn on, and whether it wants the great
   * heal: the living member nearest death by the danger rule at the head of
   * this file (HEAL_BLOWS heaviest blows, or twice nearly dead), with
   * Sanctu Mani once the wound is bigger than Sanctu can mend.
   */
  private healPlan(magic: number): { lowest: number; great: boolean } | null {
    const { world } = this;
    let worst = Infinity;
    let lowest = -1;
    for (let m = 0; m < 4; m++) {
      if (!world.memberAlive(m)) continue;
      const q = world.member(m);
      const danger = Math.max(2 * nearlyDeadAt(q.maxHitPoints), HEAL_BLOWS * heaviestBlow(world, m));
      const margin = q.hitPoints / danger;
      if (q.hitPoints < danger && q.hitPoints < q.maxHitPoints && margin < worst) {
        worst = margin;
        lowest = m;
      }
    }
    if (lowest < 0) return null;
    const q = world.member(lowest);
    return { lowest, great: magic >= 50 && q.maxHitPoints - q.hitPoints > GREAT_HEAL_WOUND };
  }

  /** Another living, placed member is not nearly dead, so this one may hold back (py-exodus's last-member guard). */
  private someoneElseCanFight(): boolean {
    return [0, 1, 2, 3].some((m) => m !== this.member && this.world.memberAlive(m) && this.placed(m) && !this.nearlyDead(m));
  }

  /**
   * With Balanced XP off, leave a one-shot Repel spell to another caster who
   * can use its experience better: alive, placed, below level 25, and behind
   * this member. (Repond and Pontori cost no mana, so no mana check.)
   */
  private shouldDeferFreeSpell(wizardBook: boolean): boolean {
    if (this.world.balancedXp) return false;
    const myExp = this.totalExperience(this.member);
    return [0, 1, 2, 3].some(
      (m) =>
        m !== this.member &&
        this.world.memberAlive(m) &&
        this.placed(m) &&
        this.books(m)[wizardBook ? 'wizard' : 'cleric'] &&
        this.levelOf(m) < 25 &&
        this.totalExperience(m) < myExp,
    );
  }

  /** The lagging member for the Classic XP rules, or null: lowest level when at least LAG_LEVELS under the best. */
  private laggingMember(): number | null {
    if (this.world.balancedXp) return null;
    const living = [0, 1, 2, 3].filter((m) => this.world.memberAlive(m) && this.placed(m));
    if (living.length < 2) return null;
    const low = living.reduce((a, b) => (this.levelOf(b) < this.levelOf(a) ? b : a), living[0]);
    const top = Math.max(...living.map((m) => this.levelOf(m)));
    return top - this.levelOf(low) >= LAG_LEVELS ? low : null;
  }

  /**
   * The monsters the lagging member may be left this round: those next to
   * it, and of them those within its best blow. Null when the reservation
   * should not apply at all: it is nearly dead, someone needs a heal, it
   * would not swing a hand weapon (a missile weapon, or Mittar), or the
   * fight is in Exodus' castle where only exotics bite.
   */
  private reservedKills(lag: number): { near: Set<number>; killable: Set<number> } | null {
    const { world, c } = this;
    const lagPos = c.members[lag];
    const lagRecord = world.member(lag);
    const lagWeapon = lagRecord.bytes[48];
    const lagMittar = this.books(lag).wizard && this.world.manaOf(lag) >= 5 && !MAGIC_BOWS.includes(lagWeapon);
    // (No separate nearly-dead gate: healPlan's danger is at least twice the nearly-dead threshold.)
    if (this.healPlan(0) !== null || RANGED_WEAPONS.includes(lagWeapon) || lagMittar || world.inExodusCastle()) return null;
    const near = new Set<number>();
    for (const [dx, dy] of NEIGHBOURS) {
      if (!this.allowed(dx, dy)) continue;
      const slot = monsterAt(c, lagPos.x + dx, lagPos.y + dy);
      if (slot >= 0) near.add(slot);
    }
    const high = playerDamageMax(world, lag);
    return { near, killable: new Set([...near].filter((slot) => c.monsters[slot].hp <= high)) };
  }

  /**
   * The hand-weapon swing for the Classic XP rules, or null for the ordinary
   * adjacent attack: the lagging member itself swings at its weakest
   * neighbour, and a member acting before it strikes a neighbour that is
   * not reserved for it when it has one, else one the lagging member's best
   * blow cannot kill, else passes.
   */
  private meleeChoice(normalDir: string): string[] | null {
    const lag = this.laggingMember();
    if (lag === null) return null;
    const adj = this.adjacentList();
    if (!adj.length) return null;
    if (lag === this.member) {
      const weakest = adj.reduce((a, b) => (this.c.monsters[b.slot].hp < this.c.monsters[a.slot].hp ? b : a), adj[0]);
      return ['A', weakest.dir];
    }
    if (this.member > lag) return null;
    const reserved = this.reservedKills(lag);
    if (!reserved) return null;
    void normalDir;
    const free = adj.filter((a) => !reserved.near.has(a.slot));
    if (free.length) return ['A', free[0].dir];
    const spare = adj.filter((a) => !reserved.killable.has(a.slot));
    if (spare.length) return ['A', spare[0].dir];
    return [Key.Space];
  }

  /** Is (x, y) a square this member could strike a monster from (an allowed step away)? */
  private strikeFrom(x: number, y: number): boolean {
    return NEIGHBOURS.filter(([dx, dy]) => this.allowed(dx, dy)).some(([dx, dy]) => monsterAt(this.c, x + dx, y + dy) >= 0);
  }

  /** Breadth-first search to any square satisfying `goal`: the first step of the shortest path, or null. */
  private bfsFirstStep(goal: (x: number, y: number) => boolean, preferSafe = false): string | null {
    const { c } = this;
    const me = c.members[this.member];
    const steps = NEIGHBOURS.filter(([dx, dy]) => this.allowed(dx, dy));
    const first = new Map<number, string>();
    const queue: [number, number][] = [];
    first.set(me.y * 11 + me.x, '');
    queue.push([me.x, me.y]);
    let firstAny: string | null = null;
    while (queue.length) {
      const [x, y] = queue.shift()!;
      const via = first.get(y * 11 + x)!;
      if (via && goal(x, y)) {
        if (!preferSafe || !this.monsterCanAttack(x, y)) return via;
        firstAny ??= via;
      }
      for (const [dx, dy] of steps) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx > 10 || ny < 0 || ny > 10 || this.occupied(nx, ny) || first.has(ny * 11 + nx)) continue;
        first.set(ny * 11 + nx, via || directionKey(dx, dy)!);
        queue.push([nx, ny]);
      }
    }
    return firstAny;
  }

  /** Can a walk over free squares bring this member within striking range of a monster? */
  private monsterInReach(): boolean {
    const me = this.c.members[this.member];
    if (this.strikeFrom(me.x, me.y)) return true;
    return this.bfsFirstStep((x, y) => this.strikeFrom(x, y)) !== null;
  }

  /**
   * Spare-bow switching (py-exodus): an Exotic holder with a plain bow in the
   * party bag readies the bow when no monster can be reached (and not when
   * Mittar is available, and never in Exodus' castle), and the Exotic again
   * once a monster is next to them or the castle is entered. The two cases
   * cannot both hold, so a member switches at most once as a fight changes.
   * The bag is the party's in this port: the old weapon goes back in and the
   * new one comes out (World.equip), via the Ready list's letters F and P.
   */
  private spareBowSwitch(canCastMittar: boolean): string[] | null {
    if (canCastMittar) return null;
    const { world, c } = this;
    const p = world.member(this.member);
    const weapon = p.bytes[48];
    const me = c.members[this.member];
    if (weapon === EXOTIC_WEAPON) {
      if (world.inExodusCastle()) return null;
      if (world.party.gear(true, BOW_WEAPON) > 0 && world.canUse(p, true, BOW_WEAPON) && !this.monsterInReach()) return ['R', 'F'];
      return null;
    }
    if (weapon === BOW_WEAPON && world.party.gear(true, EXOTIC_WEAPON) > 0 && world.canUse(p, true, EXOTIC_WEAPON)) {
      if (world.inExodusCastle() || this.monsterNearby(me.x, me.y) !== null) return ['R', 'P'];
    }
    return null;
  }

  /**
   * The sea stand-off (py-exodus): aboard ship against sea creatures, when
   * no walk brings a monster within striking range, keep off the squares a
   * swimmer can strike -- stepping off one if standing on it, or aside for
   * a hemmed teammate -- and otherwise pass, rather than standing in a deck
   * gap being hit indefinitely. Null when the ordinary moves apply.
   */
  private seaStandOff(): string | null {
    const { world, c } = this;
    if (world.party.shape !== SHIP_SHAPE) return null;
    if (!SEA_SWIMMERS.includes(c.monsterShape)) return null;
    const me = c.members[this.member];
    if (this.monsterNearby(me.x, me.y) !== null) return null;
    if (this.monsterInReach()) return null;
    const hemmed = [0, 1, 2, 3].some((m) => {
      if (m === this.member || !world.memberAlive(m) || !this.placed(m)) return false;
      const other = c.members[m];
      const beside = NEIGHBOURS.filter(([dx, dy]) => this.allowed(dx, dy)).some(
        ([dx, dy]) => me.x + dx === other.x && me.y + dy === other.y,
      );
      return beside && this.monsterCanAttack(other.x, other.y);
    });
    if (this.monsterCanAttack(me.x, me.y) || hemmed) {
      for (const [dx, dy] of NEIGHBOURS) {
        if (!this.allowed(dx, dy)) continue;
        const nx = me.x + dx;
        const ny = me.y + dy;
        if (!this.occupied(nx, ny) && !this.monsterCanAttack(nx, ny)) return directionKey(dx, dy)!;
      }
    }
    return Key.Space;
  }

  /** Mirrors `AutoCombat()`: the keys to press, in the order to press them. */
  plan(): string[] {
    const { world, member, c } = this;
    const p = world.member(member);
    const careers = String.fromCharCode(...world.resources.misc.careerTable);
    const classIndex = careers.indexOf(p.classLetter);
    const isMulti = classIndex === 8 || classIndex === 10; // Druid, Ranger
    const isWizard = classIndex === 2 || classIndex === 6 || classIndex === 9 || isMulti; // Wizard, Lark, Alchemist
    const isCleric = classIndex === 1 || classIndex === 4 || classIndex === 7 || isMulti; // Cleric, Paladin, Illusionist
    const magic = world.manaOf(member); // faithful FULLMP judges raw mana here too (no cheat-99 leak)
    const me = c.members[member];
    const x = me.x;
    const y = me.y;
    const weapon = p.bytes[48];

    // Multi-class members are asked "Cleric or Wizard?" after C.
    const wizardCast = (spellLetter: string) => (isMulti ? ['C', 'W', spellLetter] : ['C', spellLetter]);
    const clericCast = (spellLetter: string) => (isMulti ? ['C', 'C', spellLetter] : ['C', spellLetter]);

    // Nearly dead: run to a square no monster can reach.
    if (this.nearlyDead(member) && this.monsterCanAttack(x, y)) {
      for (const [dx, dy] of NEIGHBOURS) {
        if (!this.allowed(dx, dy)) continue;
        if (!this.monsterCanAttack(x + dx, y + dy) && !this.occupied(x + dx, y + dy)) return [directionKey(dx, dy)!];
      }
      // Nowhere to run: fight on.
    }

    // Castle exotic-ready: a non-exotic weapon auto-misses in Exodus'
    // castle (combat.ts gate), so ready the pooled Exotic first whenever
    // the bag holds one — for ANY readied weapon (sword, bow+2, sling,
    // dagger), not just the plain bow spareBowSwitch handled. Exception:
    // a Mittar-capable wizard with a lined-up non-adjacent target fires
    // Mittar this turn and readies next turn; an adjacent foe readies now.
    if (
      world.inExodusCastle() &&
      weapon !== EXOTIC_WEAPON &&
      world.party.gear(true, EXOTIC_WEAPON) > 0 &&
      world.canUse(p, true, EXOTIC_WEAPON)
    ) {
      const mittarNow = magic >= 5 && isWizard && !MAGIC_BOWS.includes(weapon);
      if (this.monsterNearby(x, y) !== null || !(mittarNow && this.monsterLinedUp(x, y) !== null)) return ['R', 'P'];
    }

    // Repond against orcs, Pontori against skeletons, once per fight.
    if (c.monsterShape === ORCS && !world.spellFlags.repond && isWizard && !this.shouldDeferFreeSpell(true)) return wizardCast('A');
    if (c.monsterShape === SKELETONS && !world.spellFlags.pontori && isCleric && !this.shouldDeferFreeSpell(false)) return clericCast('A');

    // Stop time before a heavy pack (Altair, 60 mana): twenty rounds the
    // foes stand still beats trading blows into a pack that out-damages the
    // party (deep-dungeon daemon/dragon packs wipe HP-1000 probe parties).
    if (isWizard && magic >= 60 && world.timeNegate === 0 && !world.inExodusCastle() && this.threatValue() >= 40) return wizardCast('M');

    // Training (Classic XP only): experience goes to whoever destroys the
    // pack, so a caster below level 25 while another is already 25 opens a
    // fight of two or more with its strongest area spell, unless someone
    // needs a heal first -- the danger rule, as for the heal below.
    if (
      !world.balancedXp &&
      c.monsters.filter((m) => m.hp > 0).length >= 2 &&
      this.levelOf(member) < 25 &&
      [0, 1, 2, 3].some((m) => m !== member && world.memberAlive(m) && this.placed(m) && this.levelOf(m) >= 25) &&
      this.healPlan(magic) === null
    ) {
      if (isWizard) {
        // Unspeakable (P, 75), Necorp (O, 70), Dag Mentar (N, 65), Noxum (K, 50).
        for (const [letter, cost] of [
          ['P', 75],
          ['O', 70],
          ['N', 65],
          ['K', 50],
        ] as const)
          if (magic >= cost) return wizardCast(letter);
      }
      if (isCleric && magic >= 70) return clericCast('O'); // ZXKUQYB
    }

    // The big spells when the threat is big. A wizard drained below
    // Unspeakable's 75 by Mittar spam still casts the best area spell
    // affordable (Noxum at 50) rather than none at all.
    // Ceiling: mana caps at intelligence/wisdom (turn.ts ageChars) and the
    // cheapest area spell here is Noxum at 50, so a caster whose INT/WIS
    // is under 50 can never afford one, however big the threat — Mittar,
    // heals or melee only. (Multi-class caps are half-stat, lower still.)
    // The >60 / >80 threat lines themselves are py-exodus's too
    // (combat/auto_combat.py: Unspeakable/ZXKUQYB on the same totals).
    if (isWizard && this.threatValue() > 60) {
      for (const [letter, cost] of [
        ['P', 75],
        ['O', 70],
        ['N', 65],
        ['K', 50],
      ] as const)
        if (magic >= cost) return wizardCast(letter);
    }
    if (magic >= 70 && isCleric && this.threatValue() > 80) return clericCast('O');

    // A heal for whoever is nearest death, if anyone is in real danger.
    if (magic >= 10 && isCleric) {
      const heal = this.healPlan(magic);
      if (heal) return [...clericCast(heal.great ? 'K' : 'C'), String(heal.lowest + 1)];
    }

    // Spare-bow switching, before any missile or melee choice (but a Mittar
    // caster never trades its bolt for a bow).
    const castMittarNow =
      magic >= 5 &&
      isWizard &&
      !MAGIC_BOWS.includes(weapon) &&
      // Castle + Exotic readied + adjacent foe: the free ~49+ exotic swing
      // beats a 5-20 damage bolt (Mittar stays for lined-up range targets).
      !(world.inExodusCastle() && weapon === EXOTIC_WEAPON && this.monsterNearby(x, y) !== null);
    const spare = this.spareBowSwitch(castMittarNow);
    if (spare) return spare;

    // Ranged attacks: a missile weapon, or Mittar for a wizard without a magic bow.
    const castMittar = castMittarNow;
    if (RANGED_WEAPONS.includes(weapon) || castMittar) {
      const dir = this.monsterLinedUp(x, y);
      if (dir !== null) {
        // Fulgar at sea (py-exodus): aboard ship the stronger bolt is worth its 25 mana.
        if (castMittar && magic >= 25 && world.party.shape === SHIP_SHAPE) return [...wizardCast('F'), dir];
        return castMittar ? [...wizardCast('B'), dir] : ['A', dir];
      }
      if (this.nearlyDead(member) && this.someoneElseCanFight()) return [Key.Space];
      return [this.lineUpToMonster()];
    }

    // Hand to hand: strike whatever is adjacent (subject to the Classic XP
    // reservation); a wounded member who could not get away fights back
    // rather than standing there (the Mac passed).
    const adjacent = this.monsterNearby(x, y);
    if (adjacent !== null) {
      const melee = this.meleeChoice(adjacent);
      if (melee) return melee;
      // Focus the weakest adjacent foe: a dead monster deals no blows this
      // round, and spreading damage over a pack is how full-HP parties die
      // to one (batch seed 1: three dead to a single Orc pack at 100%).
      const adj = this.adjacentList();
      const weakest = adj.reduce((a, b) => (c.monsters[b.slot].hp < c.monsters[a.slot].hp ? b : a), adj[0]);
      return ['A', weakest.dir];
    }
    // Aboard ship against swimmers, keep off their striking squares.
    const sea = this.seaStandOff();
    if (sea !== null) return [sea];
    // A wounded member does not go looking for trouble, unless nobody else can fight.
    if (this.nearlyDead(member) && this.someoneElseCanFight()) return [Key.Space];
    return [this.dirToNearestMonster()];
  }

  /** Mirrors `ThreatValue()`: the experience value of the monsters left, doubled if they poison. */
  threatValue(): number {
    const { c, world } = this;
    const each = world.resources.misc.experience[(c.monsterShape >> 1) & 0x0f];
    let total = 0;
    for (const m of c.monsters) if (m.hp > 0) total += each;
    if (POISONOUS.includes(c.monsterShape)) total *= 2;
    return total;
  }

  /** The monsters on the squares this member may strike from, in the order `MonsterNearby()` checks them. */
  private adjacentList(): { dir: string; slot: number }[] {
    const { c } = this;
    const me = c.members[this.member];
    const order: [number, number][] = [
      [0, -1],
      [-1, 0],
      [1, 0],
      [0, 1],
      [-1, -1],
      [-1, 1],
      [1, -1],
      [1, 1],
    ];
    const out: { dir: string; slot: number }[] = [];
    for (const [dx, dy] of order) {
      if (!this.allowed(dx, dy)) continue;
      const slot = monsterAt(c, me.x + dx, me.y + dy);
      if (slot >= 0) out.push({ dir: directionKey(dx, dy)!, slot });
    }
    return out;
  }

  /** Mirrors `MonsterNearby()`: the direction of an adjacent monster, or null. */
  monsterNearby(x: number, y: number): string | null {
    const { c } = this;
    const order: [number, number][] = [
      [0, -1],
      [-1, 0],
      [1, 0],
      [0, 1],
      [-1, -1],
      [-1, 1],
      [1, -1],
      [1, 1],
    ];
    for (const [dx, dy] of order) {
      if (!this.allowed(dx, dy)) continue;
      if (monsterAt(c, x + dx, y + dy) >= 0) return directionKey(dx, dy)!;
    }
    return null;
  }

  /** Mirrors `MonsterCanAttack()`: is (x, y) next to a monster, or in a dragon's line of fire? */
  monsterCanAttack(x: number, y: number): boolean {
    const { c } = this;
    for (const [dx, dy] of NEIGHBOURS) if (monsterAt(c, x + dx, y + dy) >= 0) return true;
    if (c.monsterShape === DRAGONS) {
      for (const m of c.monsters) {
        if (m.hp > 0 && Math.abs(m.x - x) === Math.abs(m.y - y)) return true;
      }
    }
    return false;
  }

  /** Mirrors `NearlyDead(who)` for one member, scaled to their maximum (see `nearlyDeadAt`). */
  nearlyDead(member: number): boolean {
    const p = this.world.member(member);
    return p.hitPoints < nearlyDeadAt(p.maxHitPoints);
  }

  /** Mirrors `SetupNow()`: predict no movement. */
  setupNow(): void {
    for (let i = 0; i < 8; i++) {
      this.futureX[i] = this.c.monsters[i].x;
      this.futureY[i] = this.c.monsters[i].y;
    }
  }

  /**
   * `SetupFuture()` on the Mac guessed where each monster would step next
   * and steered members at the guess. The guess assumed each monster went
   * for its nearest member, so members chased squares that kept moving and
   * wandered round the pack. This port steers at where monsters are.
   */
  setupFuture(): void {
    this.setupNow();
  }

  /** Mirrors `FutureMonsterHere()`: a predicted monster, or a living member, at (x, y). */
  futureOccupied(x: number, y: number): boolean {
    const { c, world } = this;
    for (let i = 0; i < 8; i++) if (c.monsters[i].hp > 0 && this.futureX[i] === x && this.futureY[i] === y) return true;
    for (let m = 0; m < 4; m++) if (world.memberAlive(m) && c.members[m].x === x && c.members[m].y === y) return true;
    return false;
  }

  /**
   * Mirrors `CombatCharHere()`: a member, or a square a member cannot stand
   * on. This port also counts a monster's square, which the original did
   * not; stepping into one only wasted the turn on "INVALID MOVE!".
   */
  occupied(x: number, y: number): boolean {
    const { c } = this;
    if (x < 0 || x > 10 || y < 0 || y > 10) return true;
    const tile = c.tiles[y * 11 + x];
    if (tile !== Shape.Grass && tile !== Shape.Brush && tile !== Shape.Forest && tile !== Shape.Floor) return true;
    for (const m of c.members) if (m.x === x && m.y === y) return true;
    return monsterAt(c, x, y) >= 0;
  }

  /**
   * Mirrors `DirToNearestMonster()`, done properly: a breadth-first search
   * over the arena to the nearest square from which this member could
   * strike a monster (orthogonally adjacent, or diagonally too when
   * diagonals are allowed), stepping round comrades and walls. The Mac
   * headed straight at a guess of the monster's next square and sidestepped
   * blindly when blocked, which left members milling behind each other.
   * Returns a pass when no such square can be reached.
   */
  dirToNearestMonster(): string {
    const { c } = this;
    const steps = NEIGHBOURS.filter(([dx, dy]) => this.allowed(dx, dy));
    // Among strike squares at the nearest distance, prefer the one next to
    // the fewest monsters (then the weakest beside it): closing with a pack
    // at its densest square eats every blow next round, while the lone
    // monster at the same distance can be killed before help arrives.
    const me = c.members[this.member];
    const attackersAt = (x: number, y: number): { count: number; weakest: number } => {
      let count = 0;
      let weakest = Infinity;
      for (const [dx, dy] of NEIGHBOURS) {
        const slot = monsterAt(c, x + dx, y + dy);
        if (slot >= 0) {
          count++;
          weakest = Math.min(weakest, c.monsters[slot].hp);
        }
      }
      return { count, weakest };
    };
    const first = new Map<number, string>();
    const dist = new Map<number, number>([[me.y * 11 + me.x, 0]]);
    const queue: [number, number][] = [[me.x, me.y]];
    let best: { step: string; d: number; count: number; weakest: number } | null = null;
    while (queue.length) {
      const [x, y] = queue.shift()!;
      const d = dist.get(y * 11 + x)!;
      const via = first.get(y * 11 + x)!;
      if (via) {
        if (steps.some(([dx, dy]) => monsterAt(c, x + dx, y + dy) >= 0)) {
          const { count, weakest } = attackersAt(x, y);
          if (!best || d < best.d || (d === best.d && (count < best.count || (count === best.count && weakest < best.weakest))))
            best = { step: via, d, count, weakest };
        }
      }
      for (const [dx, dy] of steps) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx > 10 || ny < 0 || ny > 10 || this.occupied(nx, ny) || dist.has(ny * 11 + nx)) continue;
        dist.set(ny * 11 + nx, d + 1);
        first.set(ny * 11 + nx, via || directionKey(dx, dy)!);
        queue.push([nx, ny]);
      }
    }
    return best?.step ?? Key.Space;
  }

  /**
   * Mirrors `LineUpToMonster()`, by breadth-first search (py-exodus): the
   * first step toward the nearest square that lines a monster up on a row,
   * column or (with diagonals) diagonal, preferring a lining square no
   * monster can strike from. The Mac tried one step only, toward the
   * middle of the arena first; a caster with nothing in line now walks
   * the shortest way to a firing square. Falls back to closing with the
   * nearest monster when no lining square can be reached.
   */
  lineUpToMonster(): string {
    const step = this.bfsFirstStep((x, y) => this.monsterLinedUp(x, y) !== null, true);
    return step ?? this.dirToNearestMonster();
  }

  /**
   * Mirrors `MonsterLinedUp()` for a target square: the direction from
   * (x, y) to the nearest predicted monster on the same row, column or
   * diagonal, or null when none is lined up.
   */
  monsterLinedUp(x: number, y: number): string | null {
    const { c } = this;
    let closest = -1;
    let closestDistance = 128;
    for (let i = 0; i < 8; i++) {
      if (c.monsters[i].hp === 0) continue;
      const fx = this.futureX[i];
      const fy = this.futureY[i];
      const inLine = fx === x || fy === y || (this.diagonals && Math.abs(x - fx) === Math.abs(y - fy));
      if (!inLine) continue;
      const d = Math.abs(fx - x) + Math.abs(fy - y);
      if (d < closestDistance) {
        closestDistance = d;
        closest = i;
      }
    }
    if (closest < 0) return null;
    return directionKey(Math.sign(this.futureX[closest] - x), Math.sign(this.futureY[closest] - y));
  }
}

/**
 * Decide the active member's turn. Returns the keys to press, in order, or
 * an empty list when there is no fight.
 */
export function autoCombatKeys(world: World, member: number): string[] {
  if (!world.combat) return [];
  return new Planner(world, member).plan();
}

// ---------------------------------------------------------------------------
// Battlefield resurrection: POST-combat, not a combat decision (item 9 would
// be wrong — Surmandum/Anju Sermani refuse to work in combat, spells.ts).
// When auto-combat ends a fight with a member dead (D) or ashes (A), a living
// cleric-book caster raises them here, on the spot, before anyone moves on:
// one Surmandum attempt per dead member; on its 1-in-4 ashes failure (or for
// an ashes target outright) one Anju Sermani attempt by a cleric with WIS to
// spare and mana to pay. Then it stops — the town healer is the fallback, and
// burning the whole mana pool/WIS on repeated rolls is never worth it.
// Called from combat.ts at victory/stalemate exits (location already
// restored), so batch/trial fights get it identically.
// ---------------------------------------------------------------------------

const SURMANDUM = 29;
const ANJU = 31;

/** Living cleric-book caster who can pay for `spell` (most mana first); Anju also demands WIS > 5 to spend. */
export function fieldResurrectCaster(world: World, spell: number): number | null {
  const cost = spellCost(spell);
  let best: number | null = null;
  let bestMana = -1;
  for (let m = 0; m < 4; m++) {
    if (!world.memberAlive(m) || !spellBooks(world, m).cleric) continue;
    const mana = world.manaOf(m);
    if (mana < cost) continue;
    if (spell === ANJU && world.member(m).wisdom <= 5) continue;
    if (mana > bestMana) {
      bestMana = mana;
      best = m;
    }
  }
  return best;
}

/** Is any dead/ashes member field-resurrectable right now (the planner's gold-reserve test)? */
export function fieldResurrectAvailable(world: World): boolean {
  const anyDead = [0, 1, 2, 3].some((m) => world.party.memberSlot(m) >= 0 && world.member(m).status === 'D');
  const anyAshes = [0, 1, 2, 3].some((m) => world.party.memberSlot(m) >= 0 && world.member(m).status === 'A');
  return (anyDead && fieldResurrectCaster(world, SURMANDUM) !== null) || (anyAshes && fieldResurrectCaster(world, ANJU) !== null);
}

/** Cast a resurrection spell at one named target through the real spell path (policy answers only "whom"). */
async function castFieldResurrect(world: World, io: GameIO, caster: number, spell: number, target: number): Promise<boolean> {
  const policy = delegateIo(io) as unknown as Record<string, unknown>;
  policy.chooseMember = async () => target + 1;
  await processMagic(world, policy as unknown as GameIO, caster, spell);
  return world.member(target).status === 'G';
}

export async function fieldResurrectAfterCombat(world: World, io: GameIO): Promise<void> {
  if (!world.autoCombat || world.party.location === Location.Combat) return;
  for (let target = 0; target < 4; target++) {
    if (world.party.memberSlot(target) < 0) continue;
    if (world.member(target).status === 'D') {
      const caster = fieldResurrectCaster(world, SURMANDUM);
      if (caster !== null && (await castFieldResurrect(world, io, caster, SURMANDUM, target))) continue;
      if (world.member(target).status !== 'A') continue; // no caster, or refused: town healer's job
    }
    if (world.member(target).status === 'A') {
      const caster = fieldResurrectCaster(world, ANJU);
      if (caster !== null) await castFieldResurrect(world, io, caster, ANJU, target);
    }
  }
}
