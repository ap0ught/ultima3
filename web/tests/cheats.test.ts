import { describe, it, expect } from 'vitest';
import { newWorld, FakeIO, savedCopy } from './helpers.ts';
import { CHEATS, activeCheats, assertNoCheats } from '../src/game/cheats.ts';
import { quickHeal, processMagic, manaCap as spellsManaCap, cast } from '../src/game/spells.ts';
import { Key } from '../src/game/io.ts';
import { grocerAmount } from '../src/game/autojourney.ts';
import { manaCap } from '../src/game/turn.ts';
import { Location } from '../src/game/party.ts';
import { MapId } from '../src/data/resources.ts';
import { knownWords } from '../src/game/journal.ts';
import { PartyShape } from '../src/game/commands.ts';
import { MapValue } from '../src/game/tiles.ts';
import { attackMonster, damageMonster, loadArena } from '../src/game/combat.ts';
import { trialWorld } from '../src/game/quickFights.ts';
import { serialize, restore } from '../src/game/save.ts';
import { GOLD_MAX } from '../src/game/party.ts';
import { moveMonsters } from '../src/game/monsters.ts';
import { igniteTorch, negateTime, peerGem } from '../src/game/actions.ts';
import { unlockToward } from '../src/game/interact.ts';

const cheat = (key: string) => CHEATS.find((c) => c.key === key)!;

describe('cheats', () => {
  it('restores everyone, adds gold, food, and gems, keys and torches', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.member(0).status = 'D';
    world.member(1).status = 'P';
    world.member(1).hitPoints = 3;
    await cheat('R').apply(world, io);
    expect(world.member(0).status).toBe('G');
    expect(world.member(1).status).toBe('G');
    expect(world.member(1).hitPoints).toBe(world.member(1).maxHitPoints);
    const gold = world.party.gold;
    await cheat('G').apply(world, io);
    expect(world.party.gold).toBe(gold + 100);
    const food = world.party.food;
    await cheat('F').apply(world, io);
    expect(world.party.food).toBe(food + 100);
    const [gems, keys, torches] = [world.party.gems, world.party.keys, world.party.torches];
    await cheat('M').apply(world, io);
    expect([world.party.gems, world.party.keys, world.party.torches]).toEqual([gems + 10, keys + 10, torches + 10]);
  });

  it('adds a thousand gold (a distinct entry from the hundred)', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    const gold = world.party.gold;
    expect(await cheat('B').apply(world, io)).toBe(`Gold: ${gold + 1000}.`);
    expect(world.party.gold).toBe(gold + 1000);
  });

  it('full restore also fills mana up to each class cap', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    const members: number[] = [];
    for (let m = 0; m < 4; m++) if (world.party.memberSlot(m) >= 0) members.push(m);
    for (const m of members) world.member(m).mana = 0;
    await cheat('R').apply(world, io);
    for (const m of members) {
      const p = world.member(m);
      expect(p.mana).toBe(manaCap(world, p));
    }
    // The default party has at least one caster, so this is not vacuous.
    expect(members.some((m) => manaCap(world, world.member(m)) > 0)).toBe(true);
  });

  it('gives everyone all four marks, leaving the cards alone', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.member(0).bytes[14] = 0x01;
    await cheat('A').apply(world, io);
    expect(world.member(0).marks).toBe(0xf1);
    expect(world.member(1).marks & 0xf0).toBe(0xf0);
  });

  it('gives everyone all four cards, leaving the marks alone', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.member(0).bytes[14] = 0x80;
    await cheat('C').apply(world, io);
    expect(world.member(0).marks).toBe(0x8f);
    expect(world.member(1).marks & 0x0f).toBe(0x0f);
  });

  it('adds an exotic weapon and armour to the bag for each member', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    let members = 0;
    for (let m = 0; m < 4; m++) if (world.party.memberSlot(m) >= 0) members++;
    const weapons = world.party.gear(true, 15);
    const armour = world.party.gear(false, 7);
    await cheat('E').apply(world, io);
    expect(world.party.gear(true, 15)).toBe(weapons + members);
    expect(world.party.gear(false, 7)).toBe(armour + members);
  });

  it('adds a word for Other, as if heard: only one Other offers, and once', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    io.inputs = ['evocare'];
    expect(await cheat('W').apply(world, io)).toBe('Known now: EVOCARE. Other offers it from now on.');
    expect(knownWords(world)).toEqual(['EVOCARE']);
    expect(io.output).toContain('Journal updated');
    io.inputs = ['EVOCARE'];
    expect(await cheat('W').apply(world, io)).toBe('EVOCARE is known already.');
    io.inputs = ['SCREAM'];
    expect(await cheat('W').apply(world, io)).toBe('Other offers no word SCREAM.');
    io.inputs = [''];
    expect(await cheat('W').apply(world, io)).toBe('No word added.');
    expect(knownWords(world)).toEqual(['EVOCARE']);
  });

  it('raises every level: a hundred experience and a hundred hit points each, healed to the new maximum', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    const p = world.member(0);
    const level = p.level;
    const max = p.maxHitPoints;
    p.hitPoints = 5;
    await cheat('L').apply(world, io);
    expect(p.level).toBe(level + 1);
    expect(p.maxHitPoints).toBe(max + 100);
    expect(p.hitPoints).toBe(max + 100);
    expect(world.member(3).maxHitPoints).toBe(max + 100);
  });

  it('goes home from a town, and asks a dungeon to end', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.returnX = 10;
    world.returnY = 11;
    world.enterMap(MapId.FirstTown);
    world.party.location = Location.Town;
    await cheat('H').apply(world, io);
    expect(world.party.location).toBe(Location.Sosaria);
    expect([world.x, world.y]).toEqual([42, 20]);

    world.enterDungeon(MapId.FirstDungeon);
    world.party.location = Location.Dungeon;
    world.dungeon.exit = false;
    expect(cheat('X').available(world)).toBe(true);
    await cheat('X').apply(world, io);
    expect(world.dungeon.exit).toBe(true);
    world.party.location = Location.Sosaria;
    expect(cheat('X').available(world)).toBe(false);
  });

  // Issue #23: Lord British's castle has a ship in its moat (9, 23). Gone home aboard it, the party sat in a ship on
  // dry land at the gate, and the ship left there when they got out stayed on the land for good.
  it('goes home on foot from aboard the ship in Lord British’s moat, and leaves no ship on the land', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.returnX = world.party.surfaceX = 42;
    world.returnY = world.party.surfaceY = 21;
    world.enterMap(MapId.LordBritishCastle);
    world.party.location = Location.Castle;
    [world.x, world.y] = [9, 23];
    expect(world.getXYVal(9, 23)).toBe(MapValue.Frigate);
    world.party.shape = PartyShape.Frigate; // boarded
    world.putXYVal(MapValue.Water, 9, 23);
    await cheat('H').apply(world, io);
    expect(world.party.location).toBe(Location.Sosaria);
    expect([world.x, world.y]).toEqual([42, 20]);
    expect(world.party.shape).toBe(PartyShape.OnFoot);
    expect(world.getXYVal(42, 20)).not.toBe(MapValue.Frigate);
  });

  // Issue #23: on Ambrosia, Go home moved the party to the gate's square of Ambrosia, not Sosaria - and set Sosaria's
  // return square to the gate, on land, where the whirlpool home then left the party aboard a ship.
  it('goes home from Ambrosia to Sosaria, at the gate, on foot', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.party.surfaceX = 2;
    world.party.surfaceY = 0x3e; // where the whirlpool took them, at sea
    world.enterMap(MapId.Ambrosia);
    world.party.location = Location.Ambrosia;
    [world.x, world.y] = [32, 54];
    await cheat('H').apply(world, io);
    expect(world.party.location).toBe(Location.Sosaria);
    expect(world.current).toBe(world.surface);
    expect([world.x, world.y]).toEqual([42, 20]);
    expect([world.party.surfaceX, world.party.surfaceY]).toEqual([42, 20]);
    expect(world.party.shape).toBe(PartyShape.OnFoot);
  });

  it('leaves a ship or a horse where it was on Sosaria when going home, as getting out of it would', async () => {
    for (const [shape, ground, left] of [
      [PartyShape.Frigate, MapValue.Water, MapValue.Frigate],
      [PartyShape.Horse, MapValue.Grass, MapValue.Horse],
    ] as const) {
      const world = newWorld();
      const io = new FakeIO(world.resources);
      world.party.location = Location.Sosaria;
      [world.x, world.y] = [10, 10];
      world.putXYVal(ground, 10, 10);
      world.party.shape = shape;
      await cheat('H').apply(world, io);
      expect(world.getXYVal(10, 10)).toBe(left);
      expect([world.x, world.y]).toEqual([42, 20]);
      expect(world.party.shape).toBe(PartyShape.OnFoot);
    }
  });

  it('toggles NOFIGHT, NOHURT, FULL MP and SUPPLIES for the session only', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);

    await cheat('N').apply(world, io);
    expect(world.cheats.noFight).toBe(true);
    expect(await cheat('N').apply(world, io)).toBe('No fights off.');
    expect(world.cheats.noFight).toBe(false);

    const p = world.member(0);
    p.status = 'P';
    const hp = p.hitPoints;
    await cheat('U').apply(world, io);
    expect(world.cheats.noHurt).toBe(true);
    expect(p.status).toBe('G'); // turning NOHURT on cures poison
    expect(world.hurt(p, 50)).toBe(false);
    expect(p.hitPoints).toBe(hp);
    expect(world.poison(p)).toBe(false);
    expect(p.status).toBe('G');

    p.mana = 3;
    await cheat('P').apply(world, io);
    expect(world.cheats.fullMp).toBe(true);
    expect(p.mana).toBe(99);

    world.party.torches = 0;
    world.party.keys = 0;
    world.party.foodHundredths = 50;
    await cheat('S').apply(world, io);
    expect(world.cheats.supplies).toBe(true);
    expect(world.spendSupply('torches')).toBe(true);
    expect(world.party.torches).toBe(0);
    expect(world.spendSupply('keys')).toBe(true);
    expect(world.eatFromPool()).toBe(false);
    expect(world.party.foodHundredths).toBe(50);

    // The audit reads the flags directly (not label text), and refuses a cheated clean run:
    expect(activeCheats(world)).toEqual(['No hurt', 'Full magic', 'Supplies']);
    expect(() => assertNoCheats(world)).toThrow(/cheats are on \(No hurt, Full magic, Supplies\)/);

    // FULLMP actually enables the quick-heal shortcut path (planners gate on effective mana):
    const wizard = world.member(0);
    wizard.bytes[23] = 'W'.charCodeAt(0);
    wizard.mana = 0;
    world.member(1).hitPoints = 50;
    io.keys = ['2'];
    expect(await quickHeal(world, io)).toBe(true);
    expect(world.member(1).hitPoints).toBeGreaterThan(50);

    // Session only: nothing about the toggles is in the saved settings.
    const settings = savedCopy(world).settings ?? {};
    expect(settings).not.toHaveProperty('cheats');
    expect(settings).not.toHaveProperty('noFight');
  });
});

/** A strong party at (10,10) on grass with one orc beside it, ready for a scripted fight. */
function fightScene(seed = 5) {
  const world = newWorld(seed);
  world.current.tiles.fill(MapValue.Grass);
  world.monsters.bytes.fill(0);
  world.x = 10;
  world.y = 10;
  world.autoCombat = true;
  for (let m = 0; m < 4; m++) {
    const p = world.member(m);
    p.bytes[28] = 0x01;
    p.bytes[29] = 0x90; // 400 hp at most
    p.hitPoints = 400;
    p.bytes[48] = 6; // swords
    p.bytes[40] = 4;
    p.status = 'G';
  }
  const mon = world.monsters;
  mon.setType(0, MapValue.Orc);
  mon.setPosition(0, 11, 10);
  mon.setHp(0, 0xc0);
  const io = new FakeIO(world.resources);
  return { world, io };
}

describe('NOFIGHT at its fight-starting sites', () => {
  it('a quick (bump/step-started) fight never happens under NOFIGHT, and the monster clears off the map', async () => {
    const { world, io } = fightScene();
    world.cheats.noFight = true;
    await attackMonster(world, io, 0, true);
    expect(world.monsters.type(0)).toBe(0); // cleared so it cannot block the route, not fought
    expect(world.combat).toBeNull();
    expect(io.output).not.toContain('VICTORY');
  });

  it('the same quick fight happens with NOFIGHT off', async () => {
    const { world, io } = fightScene();
    await attackMonster(world, io, 0, true);
    expect(io.output).toContain('VICTORY');
    expect(world.monsters.type(0)).toBe(0); // cleared from the map by the fight
    expect(world.combat).toBeNull();
  });

  it("the Attack command's fight still happens under NOFIGHT (quick=false)", async () => {
    const { world, io } = fightScene();
    world.cheats.noFight = true;
    await attackMonster(world, io, 0, false);
    expect(io.output).toContain('VICTORY');
    expect(world.monsters.type(0)).toBe(0);
  });

  it('a monster stepping onto the party starts no fight under NOFIGHT, and does with it off', async () => {
    for (const noFight of [true, false]) {
      const { world, io } = fightScene();
      world.cheats.noFight = noFight;
      const attacks: number[] = [];
      await moveMonsters(world, io, {
        attack: async (i) => {
          attacks.push(i);
        },
        bombTrap: async () => {},
        showBall: async () => {},
      });
      expect(attacks).toEqual(noFight ? [] : [0]);
    }
  });
});

describe('SUPPLIES at its spend sites', () => {
  it('igniting a torch spends one, or none under SUPPLIES — even from empty', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.party.location = Location.Dungeon;
    const cells: [boolean, number, number, boolean][] = [
      // [supplies, torches before, torches after, lit]
      [false, 2, 1, true],
      [true, 2, 2, true],
      [true, 0, 0, true],
      [false, 0, 0, false],
    ];
    for (const [supplies, before, after, lit] of cells) {
      world.cheats.supplies = supplies;
      world.party.torches = before;
      world.dungeon.torch = 0;
      io.output = '';
      await igniteTorch(world, io);
      expect(world.party.torches).toBe(after);
      expect(world.dungeon.torch === 255).toBe(lit);
      if (!lit) expect(io.output).toContain('None left');
    }
  });

  it('negating time spends a powder, or none under SUPPLIES — even from empty', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    const cells: [boolean, number, number][] = [
      [false, 1, 0],
      [true, 1, 1],
      [true, 0, 0],
      [false, 0, 0],
    ];
    for (const [supplies, before, after] of cells) {
      world.cheats.supplies = supplies;
      world.party.powders = before;
      world.timeNegate = 0;
      await negateTime(world, io);
      expect(world.party.powders).toBe(after);
      // The spell works from an empty pool only under SUPPLIES.
      expect(world.timeNegate).toBe(supplies || before > 0 ? 10 : 0);
    }
  });

  it('peering at a gem spends one, or none under SUPPLIES — even from empty', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    let shown = 0;
    io.showMiniMap = async () => {
      shown++;
    };
    const cells: [boolean, number, number][] = [
      [false, 1, 0],
      [true, 1, 1],
      [true, 0, 0],
      [false, 0, 0],
    ];
    for (const [supplies, before, after] of cells) {
      world.cheats.supplies = supplies;
      world.party.gems = before;
      const shownBefore = shown;
      await peerGem(world, io);
      expect(world.party.gems).toBe(after);
      expect(shown).toBe(shownBefore + (supplies || before > 0 ? 1 : 0));
    }
  });

  it('unlocking a door spends a key, or none under SUPPLIES — even from empty', async () => {
    const cells: [boolean, number, number, boolean][] = [
      // [supplies, keys before, keys after, opened]
      [false, 1, 0, true],
      [true, 1, 1, true],
      [true, 0, 0, true],
      [false, 0, 0, false],
    ];
    for (const [supplies, before, after, opened] of cells) {
      const world = newWorld();
      const io = new FakeIO(world.resources);
      world.x = 10;
      world.y = 10;
      world.putXYVal(MapValue.Grass, 10, 10);
      world.putXYVal(MapValue.LetterI, 11, 10); // a door east of the party
      world.cheats.supplies = supplies;
      world.party.keys = before;
      await unlockToward(world, io, 1, 0);
      expect(world.party.keys).toBe(after);
      expect(world.getXYVal(11, 10) === MapValue.LetterI).toBe(!opened);
    }
  });
});

describe('diagnostic toggles: one-hit kills + infinite gold', () => {
  it('one-hit kills any hit on a full-HP monster, but Lord British stays immune', () => {
    const world = newWorld(3);
    const io = new FakeIO(world.resources);
    world.combat = loadArena(world, 412);
    world.combat.monsterShape = MapValue.Orc >> 1;
    world.combat.monsters[0].hp = 200;
    world.cheats.oneHit = true;
    damageMonster(world, io, 0, 1, 0);
    expect(world.combat.monsters[0].hp).toBe(0);
    world.combat.monsterShape = 0x26; // Lord British
    world.combat.monsters[0].hp = 200;
    damageMonster(world, io, 0, 1, 0);
    expect(world.combat.monsters[0].hp).toBe(200);
  });

  it('infinite gold pins the purse at max while on, and frees it when off', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    world.party.gold = 0;
    await cheat('D').apply(world, io);
    expect(world.cheats.infiniteGold).toBe(true);
    expect(world.party.infiniteGold).toBe(true);
    expect(world.party.gold).toBe(GOLD_MAX);
    world.party.gold -= 500; // a purchase: pinned
    expect(world.party.gold).toBe(GOLD_MAX);
    expect(activeCheats(world)).toContain('Infinite gold');
    await cheat('D').apply(world, io);
    expect(world.cheats.infiniteGold).toBe(false);
    expect(world.party.infiniteGold).toBe(false);
    expect(world.party.gold).toBe(GOLD_MAX); // left at max...
    world.party.gold -= 500;
    expect(world.party.gold).toBe(GOLD_MAX - 500); // ...but decreases work again
  });

  it('infinite gold is session-only: not persisted, but trial copies keep it', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    await cheat('D').apply(world, io);
    expect(trialWorld(world).party.infiniteGold).toBe(true);
    const world2 = newWorld(9);
    expect(restore(world2, serialize(world))).toBe(true);
    expect(world2.cheats.infiniteGold).toBe(false);
    expect(world2.party.infiniteGold).toBe(false);
  });

  it('one-hit toggle flips and is reported by activeCheats/assertNoCheats', async () => {
    const world = newWorld();
    const io = new FakeIO(world.resources);
    await cheat('O').apply(world, io);
    expect(world.cheats.oneHit).toBe(true);
    expect(activeCheats(world)).toContain('One-hit kills');
    expect(() => assertNoCheats(world)).toThrow(/One-hit kills/);
  });

  describe('faithful decisions mode (ladder diagnostics)', () => {
    it('manaOf judges raw mana under faithful FULLMP; payment never deducts', async () => {
      const world = newWorld();
      const io = new FakeIO(world.resources);
      const cleric = world.member(2);
      cleric.bytes[23] = 'C'.charCodeAt(0);
      cleric.mana = 25;
      world.member(0).hitPoints = 50; // someone to heal
      world.cheats.fullMp = true;
      expect(world.manaOf(2)).toBe(99); // classic FULLMP: planners see 99
      world.cheatFaithfulDecisions = true;
      expect(world.manaOf(2)).toBe(25); // faithful: raw regen-capped mana
      await processMagic(world, io, 2, 18); // Sanctu, cost 10
      expect(cleric.mana).toBe(25); // never deducted
      expect(world.member(0).hitPoints).toBeGreaterThan(50); // the heal landed
      expect(world.cheatAmplifiedCasts).toBe(0); // cost 10 <= cap 25 (default WIS)
    });

    it('cast() does not top up or refund raw mana in faithful mode', async () => {
      const world = newWorld();
      const io = new FakeIO(world.resources);
      const cleric = world.member(2);
      cleric.bytes[23] = 'C'.charCodeAt(0);
      cleric.mana = 25;
      world.cheats.fullMp = true;
      world.cheatFaithfulDecisions = true;
      io.keys.push('C', Key.Escape); // Heal (cost 10), then nobody: the cast cancels
      expect(await cast(world, io, 2)).toBe(false);
      expect(cleric.mana).toBe(25); // no top-up to 99, no refund above raw
      expect(world.manaOf(2)).toBe(25);
    });
    it('counts casts costing more than the raw mana cap as cheat-amplified', async () => {
      const world = newWorld();
      const io = new FakeIO(world.resources);
      const cleric = world.member(2);
      cleric.bytes[23] = 'C'.charCodeAt(0);
      cleric.bytes[21] = 25; // WIS 25 -> cap 25
      cleric.mana = 99;
      world.member(0).hitPoints = 10;
      expect(spellsManaCap(world, 2)).toBe(25);
      world.cheats.fullMp = true; // non-faithful: top-up to 99, Sanctu Mani (50) cast
      await processMagic(world, io, 2, 26);
      expect(world.cheatAmplifiedCasts).toBe(1);
      expect(world.member(0).hitPoints).toBeGreaterThan(10);
    });

    it('shadow purse: plannerGold tracks spends/earnings while real gold pins at max', () => {
      const world = newWorld();
      world.party.gold = 600;
      world.cheatFaithfulDecisions = true;
      world.setInfiniteGold(true);
      expect(world.party.gold).toBe(GOLD_MAX);
      expect(world.plannerGold()).toBe(600); // shadow seeded from the real purse
      world.party.gold -= 500;
      expect(world.party.gold).toBe(GOLD_MAX); // real pinned
      expect(world.plannerGold()).toBe(100);
      expect(world.party.amplifiedPurchases).toBe(0);
      world.party.gold -= 200; // more than the shadow holds: cheat-amplified purchase
      expect(world.plannerGold()).toBe(0);
      expect(world.party.amplifiedPurchases).toBe(1);
      world.party.gold += 50;
      expect(world.plannerGold()).toBe(50);
      // Decision reads go through the shadow: grocer caps at planner gold, not the pin.
      world.party.food = 0;
      expect(grocerAmount(world, 400)).toBe(50);
      world.setInfiniteGold(false);
      expect(world.plannerGold()).toBe(world.party.gold); // back to the real purse (still max)
    });
  });
});
