import { describe, it, expect } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { combat, loadArena, playerDamageMax } from '../src/game/combat.ts';
import { autoCombatKeys, fieldResurrectAfterCombat } from '../src/game/autocombat.ts';
import { MapValue, Shape } from '../src/game/tiles.ts';
import { Key } from '../src/game/io.ts';
import { PlayerOffset } from '../src/game/player.ts';
import { BASERES } from '../src/data/resources.ts';
import { World, type CombatState } from '../src/game/world.ts';
import { Location } from '../src/game/party.ts';

const MISSING = 255;

/** A flat grass arena with one member at (5, 9) and no monsters yet. Diagonals allowed unless `classic`. */
function arena(monsterShape = MapValue.Orc >> 1, classic = false): { world: World; c: CombatState } {
  const world = newWorld(7);
  world.setDiagonalMoves(!classic);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  const c = loadArena(world, BASERES + 4);
  c.tiles.fill(Shape.Grass);
  c.monsterShape = monsterShape;
  for (const m of c.monsters) m.hp = 0;
  for (let i = 0; i < 4; i++) c.members[i].x = c.members[i].y = MISSING;
  c.members[0].x = 5;
  c.members[0].y = 9;
  world.combat = c;
  return { world, c };
}

function monster(c: CombatState, slot: number, x: number, y: number): void {
  c.monsters[slot].x = x;
  c.monsters[slot].y = y;
  c.monsters[slot].hp = 20;
}

/** Make member 0 a plain fighter with no magic and the given weapon. */
function fighter(world: World, weapon: number): void {
  const p = world.member(0);
  p.bytes[23] = 'F'.charCodeAt(0);
  p.bytes[48] = weapon;
  p.mana = 0;
  p.hitPoints = 150;
}

describe('auto-combat planning', () => {
  it('attacks an adjacent monster with a hand weapon', () => {
    const { world, c } = arena();
    fighter(world, 2);
    monster(c, 0, 5, 8);
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('walks toward the nearest monster when none is adjacent', () => {
    const { world, c } = arena();
    fighter(world, 2);
    monster(c, 0, 5, 2);
    // The orc is expected to step south, so the fighter heads north.
    expect(autoCombatKeys(world, 0)).toEqual(['8']);
  });

  it('runs from a monster when nearly dead', () => {
    const { world, c } = arena();
    fighter(world, 2);
    world.member(0).hitPoints = 20;
    monster(c, 0, 5, 8);
    const [key] = autoCombatKeys(world, 0);
    // South is the first safe square tried.
    expect(key).toBe('2');
  });

  it('fires a bow at a monster in line', () => {
    const { world, c } = arena();
    fighter(world, 5);
    monster(c, 0, 9, 5); // on the diagonal, up and to the right
    expect(autoCombatKeys(world, 0)).toEqual(['A', '9']);
  });

  it('casts Repond against orcs as a wizard, and Mittar otherwise', () => {
    const { world, c } = arena();
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.bytes[48] = 0;
    p.mana = 30;
    p.hitPoints = 150;
    monster(c, 0, 5, 2);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'A']);
    world.spellFlags.repond = true;
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']);
  });

  it('faithful FULLMP: the combat planner judges raw mana, not the cheat 99', () => {
    const { world, c } = arena();
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.bytes[48] = 0;
    p.mana = 0;
    p.hitPoints = 150;
    monster(c, 0, 5, 2);
    world.spellFlags.repond = true; // past the free Repond cast (which plans at any mana, legit quirk)
    world.cheats.fullMp = true;
    world.cheatFaithfulDecisions = true;
    // Legit choice set at 0 mana: a move/attack key, never a cast the
    // faithful payment path would refuse (Mittar costs 5 > raw 0).
    expect(autoCombatKeys(world, 0)[0]).not.toBe('C');
    p.mana = 30; // raw mana the legit planner could spend: the cast returns
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']);
  });
  it('asks a multi-class member which spell list to use', () => {
    const { world, c } = arena();
    const p = world.member(0);
    p.bytes[23] = 'D'.charCodeAt(0); // Druid
    p.mana = 30;
    p.hitPoints = 150;
    monster(c, 0, 5, 2);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'W', 'A']);
  });

  it('heals the weakest member with Sanctu as a cleric', () => {
    const { world, c } = arena(MapValue.Skeleton >> 1);
    const p = world.member(0);
    p.bytes[23] = 'C'.charCodeAt(0);
    p.mana = 30;
    p.hitPoints = 150;
    world.spellFlags.pontori = true;
    world.member(1).hitPoints = 40;
    monster(c, 0, 5, 2);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'C', '2']);
  });

  it("does not spend a strong party's fights healing a scratch, but heals real danger, the bigger heal for a big wound", () => {
    const { world, c } = arena(MapValue.Skeleton >> 1);
    const p = world.member(0);
    p.bytes[23] = 'C'.charCodeAt(0);
    p.mana = 30;
    world.spellFlags.pontori = true;
    for (const m of [p, world.member(1)]) {
      m.bytes[PlayerOffset.MaxHitPointsHi] = 1000 >> 8;
      m.bytes[PlayerOffset.MaxHitPointsLo] = 1000 & 255;
      m.hitPoints = 550; // down 450, but four of the heaviest blows from death and more
    }
    monster(c, 0, 5, 2);
    expect(autoCombatKeys(world, 0)).not.toContain('C');
    world.member(1).hitPoints = 60;
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'C', '2']); // Sanctu: no mana for Sanctu Mani
    p.mana = 60;
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'K', '2']);
  });

  it('neither attacks nor fires diagonally in classic mode', () => {
    const { world, c } = arena(MapValue.Orc >> 1, true);
    fighter(world, 2);
    monster(c, 0, 6, 8); // diagonally adjacent: a step, not an attack
    expect(autoCombatKeys(world, 0)).not.toContain('A');
    fighter(world, 5);
    // The bow needs a row or column: the breadth-first line-up step heads for the nearest
    // lining square no monster can strike from (south, then east, under the orc's column).
    expect(autoCombatKeys(world, 0)).toEqual(['2']);
    c.monsters[0].x = 5;
    c.monsters[0].y = 3;
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('retreats diagonally only when diagonals are allowed', () => {
    const { world, c } = arena();
    fighter(world, 2);
    world.member(0).hitPoints = 20;
    monster(c, 0, 5, 8);
    monster(c, 1, 6, 10);
    // South, west and east are all within reach; southwest is not.
    expect(autoCombatKeys(world, 0)).toEqual(['1']);
    // Without diagonals there is nowhere safe to go, so the member fights back
    // (the Mac passed the turn and took the hit).
    world.setDiagonalMoves(false);
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('passes when boxed in', () => {
    const { world, c } = arena();
    fighter(world, 2);
    world.member(0).hitPoints = 150;
    c.members[0].x = 0;
    c.members[0].y = 0;
    for (let x = 0; x < 11; x++) c.tiles[1 * 11 + x] = Shape.Water;
    c.tiles[1] = Shape.Water;
    monster(c, 0, 10, 10);
    expect(autoCombatKeys(world, 0)).toEqual([Key.Space]);
  });
});

describe('auto-combat in a fight', () => {
  it('fights a whole battle without any player input', async () => {
    const world = newWorld(42);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    for (let m = 0; m < world.party.size; m++) {
      const p = world.member(m);
      p.hitPoints = 400;
      p.bytes[48] = 2; // maces for everyone
    }
    world.autoCombat = true;
    const io = new FakeIO(world.resources);
    await combat(world, io, MapValue.Orc >> 1, 0);
    expect(world.combat).toBeNull();
    expect(io.output).toContain('VICTORY');
    expect(io.macro).toEqual([]);
  });

  it('turns itself off when the player presses Escape', async () => {
    const world = newWorld(42);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    for (let m = 0; m < world.party.size; m++) world.member(m).hitPoints = 400;
    world.autoCombat = true;
    let changes = 0;
    world.onAutoCombatChange = () => changes++;
    const io = new FakeIO(world.resources);
    io.keys = [Key.Escape];
    // After the interruption every turn passes until the fight is over: the
    // party never strikes back, so the Orc eventually wipes it. The explicit
    // outcome says so; what this test guards is the interrupted auto-combat.
    io.keyProvider = () => ' ';
    await expect(combat(world, io, MapValue.Orc >> 1, 0)).resolves.toBe('resurrecting');
    expect(world.autoCombat).toBe(false);
    expect(changes).toBe(1);
    expect(io.output).toContain('Manual combat');
  });

  it('leaves kills (and their XP) to the lagging member under Classic rules, end to end', async () => {
    const world = newWorld(42);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    world.balancedXp = false;
    const levels = [10, 7, 10, 10];
    for (let m = 0; m < world.party.size; m++) {
      const p = world.member(m);
      p.hitPoints = 400;
      p.bytes[48] = 2; // maces for everyone
      p.bytes[30] = levels[m] - 1;
      p.bytes[31] = 0;
      p.mana = 0; // no Mittar: the lag reservation is about hand-weapon kills
    }
    const before = [0, 1, 2, 3].map((m) => world.member(m).bytes[30] * 100 + world.member(m).bytes[31]);
    world.autoCombat = true;
    const io = new FakeIO(world.resources);
    await combat(world, io, MapValue.Orc >> 1, 0);
    expect(io.output).toContain('VICTORY');
    const gained = [0, 1, 2, 3].map((m) => world.member(m).bytes[30] * 100 + world.member(m).bytes[31] - before[m]);
    // Killer-only XP under Classic rules: the lagging cleric (member 1) lands most of the kills.
    expect(gained[1]).toBeGreaterThan(gained[0]);
    expect(gained[1]).toBeGreaterThan(0);
  });
});

describe('battlefield resurrection (post-combat, auto-combat only)', () => {
  /** Party of the default T/R/C/W with member 0 dead and the cleric (2) funded. */
  function fallenScene(): { world: World; io: FakeIO } {
    const world = newWorld(42);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    for (let m = 0; m < 4; m++) world.member(m).hitPoints = 400;
    world.member(0).status = 'D';
    world.member(0).hitPoints = 0;
    world.member(2).mana = 99;
    world.autoCombat = true;
    return { world, io: new FakeIO(world.resources) };
  }

  it('raises a dead member on the spot after the fight, mana spent', async () => {
    const { world, io } = fallenScene();
    await fieldResurrectAfterCombat(world, io);
    expect(world.member(0).status).toBe('G');
    expect(world.member(2).mana).toBe(99 - 65); // Surmandum paid once
    expect([world.x, world.y]).toEqual([32, 32]); // same square she fell on
  });

  it('on the 1-in-4 ashes failure, recalls with Anju Sermani (WIS -5)', async () => {
    const { world, io } = fallenScene();
    world.cheats.fullMp = true;
    world.member(1).bytes[21] = 25; // WIS (Ranger and Cleric both qualify; Ranger ties first)
    world.member(2).bytes[21] = 25;
    const realRange = world.rng.range.bind(world.rng);
    world.rng.range = (min: number) => min; // Surmandum ashes roll: 0 & 3 === 0
    try {
      await fieldResurrectAfterCombat(world, io);
    } finally {
      world.rng.range = realRange;
    }
    expect(world.member(0).status).toBe('G');
    // Anju spent 5 WIS on whichever cleric-book caster tied first (Ranger 1).
    expect(world.member(1).bytes[21]).toBe(20);
  });

  it('does nothing without a funded living cleric (town healer still handles it)', async () => {
    const { world, io } = fallenScene();
    world.member(2).mana = 10; // Surmandum costs 65
    await fieldResurrectAfterCombat(world, io);
    expect(world.member(0).status).toBe('D');
    expect(world.member(2).mana).toBe(10);
    // No cleric-book member at all: same quiet no-op.
    world.member(2).bytes[23] = 'F'.charCodeAt(0);
    world.member(1).bytes[23] = 'F'.charCodeAt(0);
    world.member(2).mana = 99;
    await fieldResurrectAfterCombat(world, io);
    expect(world.member(0).status).toBe('D');
    expect(world.member(2).mana).toBe(99);
  });

  it('is wired into real combat endings: a member who falls is raised before the party moves on', async () => {
    const world = newWorld(42);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.hitPoints = 400;
      p.bytes[48] = 2;
    }
    world.member(0).hitPoints = 1; // the thief will not survive the first orc blow
    world.member(2).mana = 99; // cleric can pay Surmandum after the win
    world.autoCombat = true;
    const io = new FakeIO(world.resources);
    await combat(world, io, MapValue.Orc >> 1, 0);
    expect(io.output).toContain('VICTORY');
    expect(world.member(0).status).toBe('G'); // raised on the battlefield, not left dead
    expect(world.party.location).toBe(Location.Sosaria);
  });
});

describe('auto-combat round pause + readable log', () => {
  /** A winnable seeded orc fight with a pause spy on the IO. */
  async function scriptedFight(autoSpeed: 'normal' | 'instant', autoCombat: boolean) {
    const world = newWorld(42);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.hitPoints = 400;
      p.bytes[48] = 2;
      p.mana = 0;
    }
    world.autoCombat = autoCombat;
    world.autoSpeed = autoSpeed;
    class SpyIO extends FakeIO {
      pauses: number[] = [];
      override async pause(ms?: number): Promise<void> {
        this.pauses.push(ms ?? 0);
      }
    }
    const io = new SpyIO(world.resources);
    if (!autoCombat) io.keyProvider = () => ' ';
    await combat(world, io, MapValue.Orc >> 1, 0);
    return { world, io };
  }

  it('prints round + actor lines and pauses between rounds (not after the last)', async () => {
    const { io } = await scriptedFight('normal', true);
    const rounds = [...io.output.matchAll(/^R(\d+) /gm)].map((m) => Number(m[1]));
    expect(rounds.length).toBeGreaterThan(0);
    expect(Math.max(...rounds)).toBeGreaterThan(1);
    expect(io.output).toMatch(/R1 \S+ \([A-Z]\):/);
    // One pause per round boundary: rounds-1 pauses, each at normal pace.
    const paced = io.pauses.filter((ms) => ms === 160); // NORMAL pace; combat also pauses 60/140ms internally
    expect(paced.length).toBe(Math.max(...rounds) - 1);
    expect(paced.every((ms) => ms === 160)).toBe(true);
  });

  it('instant speed pauses zero times', async () => {
    const { io } = await scriptedFight('instant', true);
    expect(io.pauses.filter((ms) => ms === 160)).toEqual([]);
    expect(io.output).toMatch(/R1 \S+ \([A-Z]\):/); // log still readable
  });

  it('manual combat gets no round lines and no pauses', async () => {
    const { io } = await scriptedFight('normal', false);
    expect(io.output).not.toMatch(/^R\d+ /m);
    expect(io.pauses.filter((ms) => ms === 160)).toEqual([]);
  });
});

describe('auto-combat additions adapted from py-exodus', () => {
  /** Seal a monster in the (0,0) corner behind water, so no landing square can strike it. */
  function sealedMonster(c: CombatState): void {
    c.tiles[1] = Shape.Water;
    c.tiles[11] = Shape.Water;
    c.tiles[12] = Shape.Water;
    monster(c, 0, 0, 0);
  }

  it('casts Fulgar instead of Mittar aboard ship, when it can pay for it', () => {
    const { world, c } = arena();
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.bytes[48] = 0;
    p.mana = 30;
    p.hitPoints = 150;
    world.spellFlags.repond = true;
    monster(c, 0, 5, 2);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']); // ashore: Mittar
    world.party.shape = 0x16; // aboard a frigate
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'F', '8']); // Fulgar
    p.mana = 10; // Mittar's cost, not Fulgar's 25
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']);
  });

  it('readies a spare bow for an Exotic holder nothing can reach, and the Exotic again when it can', () => {
    const { world, c } = arena(MapValue.Orc >> 1, true);
    fighter(world, 15); // the Exotic
    world.party.setWeapons(5, 1); // a plain bow in the party bag
    sealedMonster(c);
    expect(autoCombatKeys(world, 0)).toEqual(['R', 'F']);
    // Readied the bow with the Exotic back in the bag: a monster next door readies it again.
    world.member(0).bytes[48] = 5;
    world.party.setWeapons(5, 0);
    world.party.setWeapons(15, 1);
    c.tiles[1] = Shape.Grass;
    c.tiles[11] = Shape.Grass;
    c.tiles[12] = Shape.Grass;
    monster(c, 0, 5, 8);
    expect(autoCombatKeys(world, 0)).toEqual(['R', 'P']);
  });

  it('stands off a swimmer it cannot reach, stepping off a struck square', () => {
    const { world, c } = arena(0x1a, true); // Serpent shape, classic steps
    fighter(world, 2);
    world.party.shape = 0x16;
    sealedMonster(c);
    c.members[0].x = 5;
    c.members[0].y = 5;
    expect(autoCombatKeys(world, 0)).toEqual([Key.Space]); // nothing reachable: wait, don't wander
    c.members[0].x = 1;
    c.members[0].y = 1; // in the swimmer's diagonal reach, though no cardinal blow lands
    expect(autoCombatKeys(world, 0)).toEqual(['2']); // step south, out of its reach
  });

  it('holds a nearly dead bowman back only while another member can fight', () => {
    const { world, c } = arena(MapValue.Orc >> 1, true);
    fighter(world, 5);
    world.member(0).hitPoints = 20;
    monster(c, 0, 6, 5); // neither adjacent nor in line
    expect(autoCombatKeys(world, 0)).not.toEqual([Key.Space]);
    c.members[1].x = 0;
    c.members[1].y = 0;
    world.member(1).hitPoints = 150;
    expect(autoCombatKeys(world, 0)).toEqual([Key.Space]);
  });

  function classicParty(world: World): void {
    world.balancedXp = false;
  }

  it('leaves a killable monster to the lagging member under Classic XP rules, and not under Balanced XP', () => {
    const { world, c } = arena();
    classicParty(world);
    fighter(world, 2);
    world.member(0).bytes[30] = 9; // level 10
    const lag = world.member(1);
    lag.bytes[23] = 'F'.charCodeAt(0);
    lag.bytes[48] = 2;
    lag.bytes[30] = 6; // level 7: three under the best
    lag.hitPoints = 150;
    lag.bytes[18] = 50; // strength
    c.members[1].x = 6;
    c.members[1].y = 9;
    monster(c, 0, 5, 8); // north of member 0, diagonal from the lagging member 1
    c.monsters[0].hp = 5; // within the lagging member's best blow
    expect(autoCombatKeys(world, 0)).toEqual([Key.Space]); // acts first, but the kill is reserved
    expect(autoCombatKeys(world, 1)).toEqual(['A', '7']); // the lagging member swings at its weakest neighbour
    world.balancedXp = true;
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']); // Balanced XP: no reservation
  });

  it('opens with an area spell for a training caster under Classic XP rules only', () => {
    const { world, c } = arena();
    classicParty(world);
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.bytes[48] = 0;
    p.mana = 80;
    p.hitPoints = 150;
    p.bytes[30] = 4; // level 5
    world.spellFlags.repond = true;
    const senior = world.member(1);
    senior.bytes[30] = 24; // level 25
    senior.hitPoints = 150;
    c.members[1].x = 0;
    c.members[1].y = 0;
    monster(c, 0, 0, 0);
    monster(c, 1, 10, 0);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'P']); // Unspeakable (training), threat alone would not cast it
    world.balancedXp = true;
    expect(autoCombatKeys(world, 0)).not.toEqual(['C', 'P']);
  });

  it('strikes the weakest adjacent monster, not the first in scan order', () => {
    const { world, c } = arena();
    fighter(world, 2);
    monster(c, 0, 5, 8); // north, strong
    c.monsters[0].hp = 100;
    monster(c, 1, 5, 10); // south, nearly dead: killing it cuts incoming blows this round
    c.monsters[1].hp = 5;
    expect(autoCombatKeys(world, 0)).toEqual(['A', '2']);
  });

  it('approaches via the strike square next to fewest monsters on a distance tie', () => {
    const { world, c } = arena(MapValue.Orc >> 1, true); // classic: no diagonal steps
    fighter(world, 2);
    c.members[0].x = 5;
    c.members[0].y = 5;
    monster(c, 0, 5, 2); // lone monster north: strike square (5,3), 2 steps, 1 attacker after
    monster(c, 1, 8, 5); // pair east: strike square (7,5), 2 steps, 2 attackers after
    monster(c, 2, 8, 6);
    expect(autoCombatKeys(world, 0)).toEqual(['8']); // north, toward the lone monster
  });

  it('stops time before a heavy pack instead of trading blows', () => {
    const { world, c } = arena(MapValue.Daemon >> 1, true);
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.bytes[48] = 0;
    p.mana = 65; // Altair (60) affordable; Unspeakable (75) not
    p.hitPoints = 150;
    monster(c, 0, 0, 0);
    monster(c, 1, 10, 0);
    monster(c, 2, 0, 10);
    monster(c, 3, 10, 10);
    monster(c, 4, 5, 2);
    monster(c, 5, 5, 3);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'M']); // Altair: twenty free rounds against the pack
    world.timeNegate = 5;
    expect(autoCombatKeys(world, 0)).not.toEqual(['C', 'M']); // already stopped: spend on damage instead
    world.timeNegate = 0;
    world.party.location = Location.Castle;
    world.party.surfaceX = 10;
    world.party.surfaceY = 53; // Exodus' portal square: time will not stop there
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']); // no wasted Altair in Exodus' castle: Mittar north
  });

  it('falls back to a cheaper area spell when the wizard cannot afford Unspeakable', () => {
    const { world, c } = arena(MapValue.Balron >> 1, true); // XP 20 each: four of them threaten 80
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.bytes[48] = 0; // bare hands
    p.mana = 55; // Noxum (50) affordable, Unspeakable (75) not: Mittar spam drains mana below 75 fast
    p.hitPoints = 150;
    monster(c, 0, 0, 0);
    monster(c, 1, 10, 0);
    monster(c, 2, 0, 10);
    monster(c, 3, 10, 10);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'K']); // Noxum against the pack
  });

  it('leaves the one-shot Repel spell to a lagging caster under Classic XP rules', () => {
    const { world, c } = arena();
    classicParty(world);
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.bytes[48] = 0;
    p.mana = 30;
    p.hitPoints = 150;
    p.bytes[30] = 9; // level 10
    p.bytes[31] = 50;
    const lag = world.member(1);
    lag.bytes[23] = 'W'.charCodeAt(0);
    lag.bytes[48] = 0;
    lag.mana = 30;
    lag.hitPoints = 150;
    lag.bytes[30] = 4; // level 5, less experience
    lag.bytes[31] = 0;
    c.members[1].x = 6;
    c.members[1].y = 9;
    monster(c, 0, 5, 8);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']); // defers Repond, casts Mittar north instead
    expect(autoCombatKeys(world, 1)).toEqual(['C', 'A']);
  });
});

describe('Classic XP reservation: gate by gate', () => {
  /**
   * Member 0 (level 10, mace) acts before the lagging member 1 (level 7, mace, strength 50,
   * at (6,9)); a 5-hp orc sits north of member 0, diagonal from the lagging member — the same
   * scene as the positive control above, where member 0 passes and leaves the kill to member 1.
   * Each test below breaks ONE of reservedKills' null-gates, so the reservation falls away and
   * member 0 fights instead of passing.
   */
  function classicScene(): { world: World; c: CombatState } {
    const { world, c } = arena();
    world.balancedXp = false;
    fighter(world, 2);
    world.member(0).bytes[30] = 9; // level 10
    const lag = world.member(1);
    lag.bytes[23] = 'F'.charCodeAt(0);
    lag.bytes[48] = 2;
    lag.bytes[30] = 6; // level 7: three under the best
    lag.hitPoints = 150;
    lag.bytes[18] = 50; // strength
    c.members[1].x = 6;
    c.members[1].y = 9;
    monster(c, 0, 5, 8);
    c.monsters[0].hp = 5;
    return { world, c };
  }

  it('gives up the reservation when the lagging member is nearly dead', () => {
    const { world } = classicScene();
    world.member(1).hitPoints = 20; // under a quarter of his maximum: nobody is left a kill to walk into
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('gives up the reservation when someone needs healing (healPlan gate), even though no one is nearly dead', () => {
    const { world } = classicScene();
    const lag = world.member(1);
    lag.bytes[28] = 0;
    lag.bytes[29] = 150; // maximum 150: nearly-dead at 37, healing danger at 74+
    lag.hitPoints = 40; // above nearly-dead, below the heal danger line: only the healPlan gate can fire
    // Member 0 is a plain fighter (he would not heal himself): with the reservation lifted by the
    // healPlan gate he simply attacks; were the kill still reserved he would pass with Space.
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('gives up the reservation when the lagging member readies a ranged weapon', () => {
    const { world } = classicScene();
    world.member(1).bytes[48] = 5; // a bow: he will not be swung at the reserved monster hand to hand
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('gives up the reservation when the lagging member would cast Mittar instead', () => {
    const { world } = classicScene();
    const lag = world.member(1);
    lag.bytes[23] = 'W'.charCodeAt(0); // a wizard...
    lag.bytes[48] = 0; // ...bare-handed (no magic bow)...
    lag.mana = 10; // ...with Mittar's cost in hand
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it("gives up the reservation inside Exodus' castle, where only exotics bite", () => {
    const { world } = classicScene();
    world.party.location = Location.Castle;
    world.party.surfaceX = world.resources.misc.locationX[1]; // Exodus' castle, by its own square
    expect(world.inExodusCastle()).toBe(true);
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('castle: readies the bagged Exotic from any weapon, and exotic+adjacent beats Mittar', () => {
    const { world, c } = arena(MapValue.Daemon >> 1); // castle guard shape (single: threat 10, no area-spell branch)
    world.party.location = Location.Castle;
    world.party.surfaceX = world.resources.misc.locationX[1];
    expect(world.inExodusCastle()).toBe(true);
    const p = world.member(0);
    p.bytes[23] = 'W'.charCodeAt(0);
    p.mana = 50;
    p.hitPoints = 150;
    world.party.setWeapons(15, 1); // pooled Exotic in the bag
    monster(c, 0, 5, 8); // adjacent north
    for (const weapon of [6, 1, 5, 3]) {
      // sword, dagger (never thrown in castle), bow, sling: all ready first
      p.bytes[48] = weapon;
      expect(autoCombatKeys(world, 0)).toEqual(['R', 'P']);
    }
    // Exotic already readied + adjacent foe + mana: melee, not Mittar.
    p.bytes[48] = 15;
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
    // Same wizard, foe lined up at range instead: Mittar still fires.
    monster(c, 0, 5, 2);
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']);
    // Sword + lined-up foe at range: Mittar exception (ready next turn).
    p.bytes[48] = 6;
    expect(autoCombatKeys(world, 0)).toEqual(['C', 'B', '8']);
  });

  it('reserves a monster at exactly the lagging member’s best blow, and not one hit point above it', () => {
    const { world, c } = classicScene();
    const best = playerDamageMax(world, 1);
    c.monsters[0].hp = best; // his hardest possible swing just kills it: reserved
    expect(autoCombatKeys(world, 0)).toEqual([Key.Space]);
    c.monsters[0].hp = best + 1; // one point beyond his best blow: member 0 may take it himself
    expect(autoCombatKeys(world, 0)).toEqual(['A', '8']);
  });

  it('attacks a monster the lagging member cannot reach, even while another kill stays reserved', () => {
    const { world, c } = classicScene();
    // Slot 0 (north, the reserved 5-hp orc from the scene) becomes unkillable-but-near the lagging
    // member; slot 1 north-east is the reserved killable one; slot 2 west is beyond the lagging
    // member entirely. The free monster must win over the unkillable near one ahead of it in the
    // adjacency order — that is the free branch, not the spare one, deciding.
    c.monsters[0].hp = 200; // north of member 0, diagonal from the lagging member, beyond his best blow (86)
    monster(c, 1, 6, 8); // north-east: next door to the lagging member and killable by him: reserved
    c.monsters[1].hp = 5;
    monster(c, 2, 4, 9); // west of member 0, two squares from the lagging member: not his to be left
    c.monsters[2].hp = 5;
    expect(autoCombatKeys(world, 0)).toEqual(['A', '4']);
  });
});

describe('spare bow, through a real fight', () => {
  it('readies the spare bow when nothing can be reached, and the Exotic again once a foe steps next door', async () => {
    const world = newWorld(42);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.x = 32;
    world.y = 32;
    world.autoCombat = true;
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 0x01;
      p.bytes[29] = 0x90;
      p.hitPoints = 400;
      p.bytes[48] = 6;
      p.bytes[40] = 4;
      p.status = 'G';
    }
    world.member(0).bytes[23] = 'F'.charCodeAt(0);
    world.member(0).bytes[48] = 15; // the Exotic in hand
    world.party.setWeapons(5, 1); // a plain bow in the party bag
    world.party.setWeapons(15, 0);
    const io = new FakeIO(world.resources);

    // Drive the fight's scenery from its own hooks: at member 0's first turn the orc is sealed in the
    // corner behind water (nothing can walk to striking range of it, as in the planning test); at his
    // second turn it is put on the grass next door. A bound keeps a hung fight from hanging the suite.
    let member0Turns = 0;
    let sawBow = false;
    let sealed = false;
    let unsealed = false;
    const highlight = io.highlightMember.bind(io) as (m: number, on: boolean) => void;
    io.highlightMember = ((m: number, on: boolean) => {
      highlight(m, on);
      if (m === 0 && on) {
        member0Turns++;
        if (member0Turns > 40) throw new Error('fight bound');
        if (world.member(0).bytes[48] === 5) sawBow = true;
        const c = world.combat;
        if (c && member0Turns === 1) {
          // Seal EVERY live monster in the corner: with any one of them reachable, no switch happens.
          for (const mo of c.monsters) {
            if (mo.hp > 0) {
              mo.x = 0;
              mo.y = 0;
            }
          }
          c.tiles[1] = Shape.Water;
          c.tiles[11] = Shape.Water;
          c.tiles[12] = Shape.Water;
          sealed = c.monsters.some((mo) => mo.hp > 0);
        } else if (c && member0Turns === 2 && sealed && !unsealed) {
          const slot = c.monsters.findIndex((mo) => mo.hp > 0);
          const me = c.members[0];
          if (slot >= 0 && me.x >= 0 && me.x <= 10 && me.y >= 1) {
            // One monster next door north; the rest stay sealed behind the water until he has readied the Exotic again.
            c.monsters[slot].x = me.x;
            c.monsters[slot].y = me.y - 1;
            c.tiles[c.monsters[slot].y * 11 + c.monsters[slot].x] = Shape.Grass;
            unsealed = true;
          }
        } else if (c && member0Turns === 3 && unsealed) {
          c.tiles[1] = Shape.Grass;
          c.tiles[11] = Shape.Grass;
          c.tiles[12] = Shape.Grass; // release the rest: they walk out and the fight can finish
        }
      }
    }) as typeof io.highlightMember;

    await combat(world, io, MapValue.Orc >> 1, 0);
    expect(sealed && unsealed).toBe(true);
    expect(sawBow).toBe(true); // the bow really was readied, through the fight's own Ready prompts
    expect(io.output).toContain('VICTORY');
    expect(world.combat).toBeNull();
    expect(world.member(0).bytes[48]).toBe(15); // and the Exotic readied again once the orc was next door
    expect(world.party.gear(true, 5)).toBe(1); // the bow back in the bag
    expect(world.party.gear(true, 15)).toBe(0);
  });
});
