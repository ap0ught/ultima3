import { describe, it, expect } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { shop, autoUpgradePlan, autoSellPlan, postExoticsEquipSwaps } from '../src/game/shops.ts';
import { hasAllExotics } from '../src/game/world.ts';
import { gearCard, hitChance } from '../src/game/cards.ts';
import { ownedItems } from '../src/game/actions.ts';
import { spellOption } from '../src/game/spells.ts';
import { CARD_ROWS, CARD_WIDTH, Key, type Card, type MenuOption } from '../src/game/io.ts';
import { World } from '../src/game/world.ts';

/** Member 0 as a named member of `career` (its letter) with weapon `weapon` readied and armour `armour` worn. */
function member(world: World, career: string, weapon: number, armour: number) {
  const p = world.member(0);
  p.name = 'Kaix';
  p.bytes[23] = career.charCodeAt(0);
  p.bytes[48] = weapon;
  p.bytes[40] = armour;
  return p;
}

/** A card's lines as text and tone, for comparing. */
const rows = (card: Card) => card.lines.map((l) => (l.tone ? `${l.text} [${l.tone}]` : l.text));

describe('weighing an armament for a member, on a card over the party panel', () => {
  it('gives the chance a blow lands for each armour, as combat rolls it', () => {
    // A roll of 0 to armour + 16, under 8: 8 chances in armour + 17.
    expect([0, 1, 2, 3, 4, 5, 6].map(hitChance)).toEqual([47, 44, 42, 40, 38, 36, 35]);
  });

  it('weighs a weapon by its damage a hit and its reach against the one readied', () => {
    const world = newWorld();
    world.party.gold = 100;
    const p = member(world, 'F', 1, 1); // a fighter with a dagger
    const mace = gearCard(world, p, true, 2, { price: 30 });
    expect(mace.title).toBe('Mace');
    expect(rows(mace)).toEqual(['Kaix [dim]', 'vs Dagger [dim]', '', 'Damage       +3 [better]', 'Reach     close', '', 'Price      30gp']);
    p.bytes[48] = 6; // a sword
    expect(rows(gearCard(world, p, true, 4, { price: 125 }))).toEqual([
      'Kaix [dim]',
      'vs Sword [dim]',
      '',
      'Damage       -6 [worse]',
      'Reach     close',
      '',
      'Price     125gp [worse]', // more than the party has
    ]);
    expect(rows(gearCard(world, p, true, 6, { price: 200 })).slice(0, 4)).toEqual([
      'Kaix [dim]',
      'In hand now [dim]',
      '',
      'Damage     same',
    ]);
    p.bytes[48] = 0;
    expect(rows(gearCard(world, p, true, 1, { price: 5 }))[1]).toBe('vs Hands [dim]');
  });

  it('marks reach gained green and reach lost red, the damage beside it as it is', () => {
    const world = newWorld();
    const p = member(world, 'F', 6, 1); // a sword
    expect(rows(gearCard(world, p, true, 3, { held: 1 })).slice(3, 5)).toEqual(['Damage       -9 [worse]', 'Reach      afar [better]']);
    p.bytes[48] = 5; // a bow
    expect(rows(gearCard(world, p, true, 6, { held: 1 })).slice(3, 5)).toEqual(['Damage       +3 [better]', 'Reach     close [worse]']);
  });

  it('weighs armour by how often foes would hit, against what is worn', () => {
    const world = newWorld();
    const p = member(world, 'F', 1, 1); // cloth
    const chain = gearCard(world, p, false, 3, { price: 0 });
    expect(chain.title).toBe('Chain');
    expect(rows(chain).slice(1, 5)).toEqual(['vs Cloth [dim]', '', 'Foes hit    40% [better]', 'Now         44% [dim]']);
    p.bytes[40] = 4; // plate
    expect(rows(gearCard(world, p, false, 2, { price: 0 }))[3]).toBe('Foes hit    42% [worse]');
    expect(rows(gearCard(world, p, false, 4, { price: 0 })).slice(1, 5)).toEqual(['Worn now [dim]', '', 'Foes hit    38%', '']);
  });

  it('says in red what a class cannot use, in place of the numbers', () => {
    const world = newWorld();
    const p = member(world, 'W', 1, 1);
    expect(rows(gearCard(world, p, true, 2, { held: 1 })).slice(3, 5)).toEqual(['A Wizard cannot [worse]', 'ready it [worse]']);
    p.bytes[23] = 'I'.charCodeAt(0);
    expect(rows(gearCard(world, p, false, 4, { held: 1 })).slice(3, 5)).toEqual(['An Illusionist [worse]', 'cannot wear it [worse]']);
  });

  it('fits every card on the panel, for the longest name, every class and everything readied or worn', () => {
    const world = newWorld();
    world.party.gold = 0;
    const careers = String.fromCharCode(...world.resources.misc.careerTable);
    const over: string[] = [];
    const check = (card: Card) => {
      if (card.lines.length > CARD_ROWS || card.title.length > CARD_WIDTH) over.push(card.title);
      for (const line of card.lines) if (line.text.length > CARD_WIDTH) over.push(line.text);
    };
    for (const career of careers) {
      const p = member(world, career, 0, 0);
      p.name = 'Abcdefghijklm'; // 13 letters, the most a name holds
      for (let held = 0; held < 16; held++)
        for (let ware = 0; ware < 16; ware++) {
          p.bytes[48] = held;
          check(gearCard(world, p, true, ware, { price: 1250 }));
          check(gearCard(world, p, true, ware, { held: 99 }));
        }
      for (let worn = 0; worn < 8; worn++)
        for (let ware = 0; ware < 8; ware++) {
          p.bytes[40] = worn;
          check(gearCard(world, p, false, ware, { price: 2500 }));
        }
    }
    expect(over).toEqual([]);
  });

  it('gives Ready and Wear the same cards, with the pack in place of a price', () => {
    const world = newWorld();
    const p = member(world, 'F', 1, 1);
    world.party.setWeapons(6, 2);
    const sword = ownedItems(world, p, true, 'P').find((o) => o.key === 'G')!;
    expect(sword.card!.title).toBe('Sword');
    expect(rows(sword.card!).slice(3)).toEqual(['Damage      +15 [better]', 'Reach     close', '', 'In pack       2 [dim]']);
    expect(rows(ownedItems(world, p, true, 'P')[0].card!)).not.toContain('In pack       0 [dim]'); // hands are no stock
  });

  it("puts a spell's book name, its cost against the caster's mana and what it does on its card", () => {
    const world = newWorld();
    const p = world.member(0);
    p.mana = 10;
    const fireball = spellOption(world, 5, 'F', 0);
    expect(fireball.card!.title).toBe('Fireball');
    expect(rows(fireball.card!)).toEqual([
      'FULGAR [dim]',
      '',
      'Cost         25',
      'Mana         10 [worse]',
      '',
      'A strong bolt',
      'at one foe.',
    ]);
    expect(fireball.disabled).toBe(true);
    for (let spell = 0; spell < 35; spell++) {
      const card = spellOption(world, spell, 'A', 0).card!;
      expect(card.lines.length, card.title).toBeLessThanOrEqual(CARD_ROWS);
      for (const line of card.lines) expect(line.text.length, line.text).toBeLessThanOrEqual(CARD_WIDTH);
      expect(card.title.length).toBeLessThanOrEqual(CARD_WIDTH);
    }
  });

  it('weighs the Buy list afresh after a ware is readied on the spot, and leaves the Sell list unweighed', async () => {
    const world = newWorld();
    member(world, 'F', 1, 1); // a dagger
    world.party.gold = 500;
    world.party.surfaceX = 0;
    const menus: MenuOption[][] = [];
    const io = new FakeIO(world.resources);
    const choose = io.chooseOption.bind(io);
    io.chooseOption = (options, echo) => {
      menus.push(options);
      return choose(options, echo);
    };
    io.keys = ['B', 'C', 'Y', 'Y', Key.Escape]; // buy a mace, sure, ready it, and leave
    await shop(world, io, 3, 0);
    const buys = menus.filter((m) => m.some((o) => o.key === 'C' && o.label.includes('Mace')));
    expect(buys).toHaveLength(2);
    const after = buys[1];
    expect(rows(after.find((o) => o.key === 'C')!.card!)[1]).toBe('In hand now [dim]');
    expect(rows(after.find((o) => o.key === 'B')!.card!).slice(1, 4)).toEqual(['vs Mace [dim]', '', 'Damage       -3 [worse]']);
    // Selling the dagger it put back in the bag: no weighing for buying on the Sell list.
    menus.length = 0;
    io.keys = ['S', Key.Escape];
    await shop(world, io, 3, 0);
    const sell = menus.find((m) => m.some((o) => o.key === 'B' && o.label.includes('Dagger')))!;
    expect(sell.map((o) => o.card ?? null)).toEqual(sell.map(() => null));
  });

  it("gives each ware in the shop's Buy list its card", async () => {
    const world = newWorld();
    member(world, 'F', 1, 1);
    world.party.gold = 500;
    world.party.surfaceX = 0; // a basic shop
    const menus: MenuOption[][] = [];
    const io = new FakeIO(world.resources);
    const choose = io.chooseOption.bind(io);
    io.chooseOption = (options, echo) => {
      menus.push(options);
      return choose(options, echo);
    };
    io.keys = ['B', Key.Escape]; // Buy, and leave
    await shop(world, io, 3, 0);
    const buy = menus.find((m) => m.some((o) => o.key === 'C' && o.label.includes('Mace')))!;
    const mace = buy.find((o) => o.key === 'C')!;
    expect(rows(mace.card!)).toContain('Damage       +3 [better]');
    expect(rows(buy.find((o) => o.key === 'B')!.card!)[1]).toBe('In hand now [dim]');
  });

  // Players without a controller saw no wares to buy or sell: the Buy and Sell letters were asked with nothing on the
  // screen but a price list that had scrolled up (keyboard prompts only), and nothing at all of what the bag held to
  // sell. Both are menus in either input mode now, and the "list (Y/N)?" before them is not asked.
  it.each([
    ['keys', false],
    ['menus', true],
  ])('shows the Buy and Sell lists as menus when prompts are %s', async (_name, menus) => {
    const world = newWorld();
    member(world, 'F', 1, 1);
    world.party.gold = 500;
    world.party.surfaceX = 0;
    world.addGear(true, 3); // a sling in the bag, to sell
    const io = new FakeIO(world.resources);
    io.showsMenus = menus;
    io.keys = ['B', Key.Escape]; // Buy, and leave
    await shop(world, io, 3, 0);
    expect(io.output).toContain('WEAPONS SHOP!');
    expect(io.output).not.toContain('list (Y/N)');
    expect(io.listed.map((l) => l.title)).toEqual(['Buy']);
    expect(io.listed[0].options.map((o) => o.label).slice(0, 4)).toEqual(['! Auto upgrade', 'B Dagger 5gp', 'C Mace 30gp', 'D Sling 60gp']);
    io.keys = ['S', Key.Escape]; // Sell, and leave
    await shop(world, io, 3, 0);
    expect(io.listed.map((l) => l.title)).toEqual(['Buy', 'Sell']);
    expect(io.listed[1].options.map((o) => o.label)).toEqual(['! Auto sell spares', 'D Sling 60gp', 'Nothing']);
  });

  // Issue #21's letters, kept: each ware is bought by the letter its line shows, A being hands and skin.
  it.each([
    ['weapons', 3, 0, 'D', true, 3, 'Sling'],
    ['weapons at Dawn', 3, 37, 'H', true, 7, '2-H-Swd'],
    ['armour', 4, 0, 'C', false, 2, 'Leather'],
    ['armour at Dawn', 4, 37, 'F', false, 5, '+2 Chain'],
  ])('buys from the %s list the ware its letter shows', async (_name, type, surfaceX, letter, isWeapon, index, name) => {
    const world = newWorld();
    member(world, 'F', 1, 1);
    world.party.gold = 9000; // Dawn's dearest is over 6000
    world.party.surfaceX = surfaceX;
    const io = new FakeIO(world.resources);
    io.keys = ['B', letter, 'Y', 'N', Key.Escape]; // Buy, the ware, sure, not readied now, and leave
    await shop(world, io, type, 0);
    const shown = io.listed[0].options.find((o) => o.key === letter)!;
    // Every ware's question fits the message area's 16 columns.
    for (const line of io.output.split('\n')) expect(line.replace(/-[YN]$/, '-').length, line).toBeLessThanOrEqual(16);
    expect(shown.label).toMatch(new RegExp(`^${letter} ${name.replace(/[+]/g, '\\+')} \\d+gp$`));
    expect(world.party.gear(isWeapon, index)).toBe(1);
  });

  it('asks before taking the gold for a ware, and takes none at No', async () => {
    const world = newWorld();
    member(world, 'F', 1, 1);
    world.party.gold = 500;
    world.party.surfaceX = 0;
    const io = new FakeIO(world.resources);
    io.keys = ['B', 'D', 'N', Key.Escape]; // Buy a sling, not sure after all, and leave
    await shop(world, io, 3, 0);
    expect(io.output).toContain('Buy Sling for\n60gp? (Y/N)-N');
    expect(world.party.gold).toBe(500);
    expect(world.party.gear(true, 3)).toBe(0);
    expect(io.listed.length).toBe(2); // back at the list after No
    io.keys = ['B', 'D', 'Y', 'N', Key.Escape]; // and again, sure this time
    await shop(world, io, 3, 0);
    expect(io.output).toContain('Buy Sling for\n60gp? (Y/N)-Y');
    expect(world.party.gold).toBe(440);
    expect(world.party.gear(true, 3)).toBe(1);
  });

  it("echoes no ware's letter on a controller's menus, which show none", async () => {
    const world = newWorld();
    member(world, 'F', 1, 1);
    world.party.gold = 500;
    world.party.surfaceX = 0;
    const io = new FakeIO(world.resources);
    io.showsMenus = true;
    io.keys = ['B', 'D', 'Y', 'N', Key.Escape]; // buy a sling
    await shop(world, io, 3, 0);
    expect(io.output).toMatch(/\?-\nBuy Sling for\n60gp\? \(Y\/N\)-Y/);
    io.keys = ['S', 'D', Key.Escape]; // and sell it back
    await shop(world, io, 3, 0);
    expect(io.output).toMatch(/-\nSling\n/);
    expect(world.party.gear(true, 3)).toBe(0);
  });

  it("fits the guild's wares and prices whole in a menu window", async () => {
    const world = newWorld();
    const menus: MenuOption[][] = [];
    const io = new FakeIO(world.resources);
    const choose = io.chooseOption.bind(io);
    io.chooseOption = (options, echo) => {
      menus.push(options);
      return choose(options, echo);
    };
    io.keys = ['N'];
    await shop(world, io, 5, 0);
    const guild = menus.find((m) => m.some((o) => o.key === 'T'))!;
    expect(guild.find((o) => o.key === 'T')!.label).toBe('Torches x5 (30 gp)');
    // A window over the game frame is at most 22 wide, its frame and margin taking 4.
    for (const o of guild) expect(o.label.length, o.label).toBeLessThanOrEqual(18);
  });
});

/** Set all four party members' class, readied weapon and worn armour. */
function party(world: World, specs: [string, number, number][]): void {
  specs.forEach(([career, weapon, armour], m) => {
    const p = world.member(m);
    p.bytes[23] = career.charCodeAt(0);
    p.bytes[48] = weapon;
    p.bytes[40] = armour;
    p.status = 'G';
    p.hitPoints = p.maxHitPoints;
  });
}

describe('Auto upgrade and Auto sell spares (from py-exodus autoplay equipment logic)', () => {
  it('equips a better bag weapon for free before buying anything', () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 0;
    party(world, [
      ['F', 1, 1],
      ['W', 0, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    world.party.setWeapons(6, 1); // a sword in the bag, and nobody else can use it
    expect(autoUpgradePlan(world, true)).toEqual([{ member: 0, index: 6, price: 0 }]);
  });

  it('does not ping-pong between bow and sword (the reach-swap cycle)', () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 0;
    party(world, [
      ['F', 6, 1],
      ['W', 0, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    world.party.setWeapons(5, 1); // a bow in the bag, a sword in hand: neither is an upgrade on the other
    expect(autoUpgradePlan(world, true)).toEqual([]);
    world.member(0).bytes[48] = 5; // bow in hand, sword now in the bag (equip swaps are manual here)
    world.party.setWeapons(6, 1);
    world.party.setWeapons(5, 0);
    expect(autoUpgradePlan(world, true)).toEqual([{ member: 0, index: 6, price: 0 }]);
  });

  it('buys and readies the best affordable upgrade for each member who can use one', async () => {
    const world = newWorld();
    world.party.surfaceX = 0; // a basic shop: up to the 2-H sword
    world.party.gold = 1000;
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    const plan = autoUpgradePlan(world, true);
    expect(plan.filter((s) => s.member === 0)).toEqual([{ member: 0, index: 7, price: 250 }]);
    expect(plan.filter((s) => s.member === 1)).toEqual([{ member: 1, index: 7, price: 250 }]);
    expect(plan.filter((s) => s.member === 2)).toEqual([]); // a wizard is bought no dagger
    const total = plan.reduce((sum, s) => sum + s.price, 0);

    const io = new FakeIO(world.resources);
    io.keys = ['B', '!', 'Y', Key.Escape];
    await shop(world, io, 3, 0);
    expect(io.output).toContain('Auto upgrade:');
    expect(world.member(0).bytes[48]).toBe(7);
    expect(world.member(1).bytes[48]).toBe(7);
    expect(world.party.gold).toBe(1000 - total);
    expect(world.party.gear(true, 1)).toBe(2); // the two daggers they handed back
  });

  it('says so when there is nothing to upgrade', async () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 0;
    party(world, [
      ['F', 7, 4],
      ['F', 7, 4],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    const io = new FakeIO(world.resources);
    io.keys = ['B', '!', Key.Escape];
    await shop(world, io, 3, 0);
    expect(io.output).toContain('No upgrade to buy.');
  });

  it('sells bag spares over demand, and keeps what a member would upgrade to', async () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 100;
    party(world, [
      ['F', 6, 1],
      ['F', 6, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.party.setWeapons(6, 3); // swords: nobody's equipped sword is beaten by one
    world.party.setWeapons(1, 2); // daggers: the bare-handed wizard's one demand
    const plan = autoSellPlan(world, true);
    expect(plan.find((s) => s.index === 1)).toMatchObject({ count: 1, proceeds: 5 });
    const swordSale = plan.find((s) => s.index === 6)!;
    expect(swordSale.count).toBeGreaterThanOrEqual(2);
    const total = plan.reduce((sum, s) => sum + s.proceeds, 0);

    const io = new FakeIO(world.resources);
    io.keys = ['S', '!', 'Y', Key.Escape];
    await shop(world, io, 3, 0);
    expect(io.output).toContain('Auto sell spares:');
    expect(world.party.gold).toBe(100 + total);
    expect(world.party.gear(true, 6)).toBe(3 - swordSale.count);
    expect(world.party.gear(true, 1)).toBe(1); // one dagger kept for the wizard
  });

  it('equips the best bag armour for free, and buys Dawn’s top end at Dawn', () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 0;
    party(world, [
      ['F', 6, 1],
      ['W', 0, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    world.party.setArmour(4, 1); // plate in the bag
    expect(autoUpgradePlan(world, false)).toEqual([{ member: 0, index: 4, price: 0 }]);

    const dawn = newWorld();
    dawn.party.surfaceX = 37; // Dawn: full stock
    dawn.party.gold = 10000;
    party(dawn, [
      ['F', 1, 1],
      ['W', 0, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    expect(autoUpgradePlan(dawn, true)[0]).toEqual({ member: 0, index: 14, price: 4550 }); // +4 sword first
  });

  it('starter phase: bare hands are filled cheaply before any dear purchase', () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 1000;
    party(world, [
      ['F', 0, 1],
      ['C', 0, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    const plan = autoUpgradePlan(world, true);
    expect(plan.length).toBeGreaterThan(0);
    expect(plan[0].price).toBeLessThanOrEqual(150);
    expect(plan[0].index).toBeLessThanOrEqual(4); // dagger/mace/sling/axe, not the dear tiers
  });

  it('keeps one spare bow for an Exotic holder', () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    party(world, [
      ['F', 15, 1],
      ['W', 0, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    world.party.setWeapons(5, 2);
    expect(autoSellPlan(world, true)).toEqual([{ index: 5, count: 1, proceeds: 350 }]);
  });
});

describe('resurrection reserve mode in the upgrade plan', () => {
  it('auto holds 500 back at level 3 (no buys on 400gp); off spends the purse', () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    world.member(0).bytes[30] = 2; // level 3: the legacy auto reserve engages
    world.party.gold = 400;
    expect(autoUpgradePlan(world, true, 'auto')).toEqual([]);
    const offPlan = autoUpgradePlan(world, true, 'off');
    expect(offPlan.some((s) => s.member === 0 && s.price > 0)).toBe(true); // held-back gold spent on the level-3 fighter
    expect(autoUpgradePlan(world, true)).toEqual(offPlan); // world default is now off
  });
});

describe('confirmations refused, the gold cap, a full bag, and the dead', () => {
  it('Auto upgrade at No spends no gold and changes no weapon or bag count', async () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 1000;
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['C', 2, 1],
    ]);
    const bagBefore = Array.from({ length: 16 }, (_, i) => world.party.gear(true, i));
    const io = new FakeIO(world.resources);
    io.keys = ['B', '!', 'N', Key.Escape];
    await shop(world, io, 3, 0);
    expect(io.output).toContain('Auto upgrade:');
    expect(world.party.gold).toBe(1000);
    expect([0, 1, 2, 3].map((m) => world.member(m).bytes[48])).toEqual([1, 1, 0, 2]);
    expect(Array.from({ length: 16 }, (_, i) => world.party.gear(true, i))).toEqual(bagBefore);
  });

  it('Auto sell spares at No sells nothing', async () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 100;
    party(world, [
      ['F', 6, 1],
      ['F', 6, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    world.party.setWeapons(6, 3);
    world.party.setWeapons(1, 2);
    const io = new FakeIO(world.resources);
    io.keys = ['S', '!', 'N', Key.Escape];
    await shop(world, io, 3, 0);
    expect(io.output).toContain('Auto sell spares:');
    expect(world.party.gold).toBe(100);
    expect(world.party.gear(true, 6)).toBe(3);
    expect(world.party.gear(true, 1)).toBe(2);
  });

  it('buying at Yes then Ready it? at No bags the ware and keeps the old weapon readied', async () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 1000;
    member(world, 'F', 1, 1); // member 0 with a dagger
    world.party.setWeapons(6, 0);
    const io = new FakeIO(world.resources);
    io.keys = ['B', 'G', 'Y', 'N', Key.Escape]; // Buy, Sword, confirmed, not readied
    await shop(world, io, 3, 0);
    expect(world.party.gold).toBe(800); // the sword's 200 gp taken
    expect(world.party.gear(true, 6)).toBe(1); // ...and the sword is in the bag
    expect(world.member(0).bytes[48]).toBe(1); // ...but the dagger stays readied
  });

  it('Auto sell stops at the gold cap: sold copies stay sold, the overflowing copy and later sales do not happen', async () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 99994; // five below the 99999 cap: exactly one dagger fits
    party(world, [
      ['F', 6, 1],
      ['F', 6, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    world.party.setWeapons(1, 3); // daggers nobody here upgrades to: all surplus, sold first (index order)
    world.party.setWeapons(6, 3); // swords likewise, later in the plan
    const io = new FakeIO(world.resources);
    io.keys = ['S', '!', 'Y', Key.Escape];
    await shop(world, io, 3, 0);
    expect(io.output).toContain('More gold than');
    expect(world.party.gold).toBe(99999);
    expect(world.party.gear(true, 1)).toBe(2); // one dagger sold; the overflowing copy kept
    expect(world.party.gear(true, 6)).toBe(3); // the later sword sales never ran
  });

  it('buying a ware whose bag count is already 99 is refused for room, gold untouched', async () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 1000;
    member(world, 'F', 1, 1);
    world.party.setWeapons(6, 99);
    const io = new FakeIO(world.resources);
    io.keys = ['B', 'G', Key.Escape];
    await shop(world, io, 3, 0);
    expect(io.output).toContain('Not enough room');
    expect(world.party.gold).toBe(1000);
    expect(world.party.gear(true, 6)).toBe(99);
    expect(world.member(0).bytes[48]).toBe(1);
  });

  it('a dead member gets no upgrade and creates no sell demand', () => {
    const world = newWorld();
    world.party.surfaceX = 0;
    world.party.gold = 1000;
    party(world, [
      ['F', 1, 1],
      ['F', 1, 1],
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    world.member(1).status = 'D'; // dead before the plans are made
    const upgrade = autoUpgradePlan(world, true);
    expect(upgrade.filter((s) => s.member === 1)).toEqual([]); // nothing bought for the dead
    expect(upgrade.filter((s) => s.member === 0)).toEqual([{ member: 0, index: 7, price: 250 }]);

    const seller = newWorld();
    seller.party.surfaceX = 0;
    party(seller, [
      ['F', 6, 1], // alive, sword in hand: a mace is no upgrade
      ['F', 1, 1], // dead, dagger in hand: a mace WOULD be his upgrade, if he counted
      ['W', 0, 1],
      ['W', 0, 1],
    ]);
    seller.member(1).status = 'D';
    seller.party.setWeapons(2, 1); // one mace in the bag
    expect(autoSellPlan(seller, true)).toContainEqual({ index: 2, count: 1, proceeds: 30 });
  });
});

/**
 * The shipped base party, exactly as `newWorld()` starts it — no hand-built
 * members. Scenes that touch gold or the bag say so in their name; the
 * members' classes and readied/worn bytes are never overridden.
 */
describe('the shipped base party in a real shop (newWorld() defaults)', () => {
  const weaponsOf = (world: World) => [0, 1, 2, 3].map((m) => world.member(m).bytes[48]);
  const armourOf = (world: World) => [0, 1, 2, 3].map((m) => world.member(m).bytes[40]);
  const bagOf = (world: World, isWeapon: boolean, last: number) =>
    Array.from({ length: last }, (_, i) => (i > 0 ? world.party.gear(isWeapon, i) : 0));
  const runShop = async (world: World, shopNumber: number, member: number, keys: string[]) => {
    const io = new FakeIO(world.resources);
    io.keys = keys;
    await shop(world, io, shopNumber, member);
    return io;
  };
  const everyStepUsable = (world: World, isWeapon: boolean) => {
    for (const step of autoUpgradePlan(world, isWeapon)) expect(world.canUse(world.member(step.member), isWeapon, step.index)).toBe(true);
  };

  it('ships the base party these scenarios start from: 600 pooled gold, an empty bag, all daggers and cloth', () => {
    const world = newWorld();
    expect(world.party.surfaceX).toBe(42); // a basic town's stock, not Dawn (37), as a new game starts
    expect(world.party.gold).toBe(600);
    expect(world.party.food).toBe(600);
    expect(world.party.size).toBe(4);
    expect([world.party.keys, world.party.torches, world.party.powders, world.party.gems]).toEqual([0, 0, 0, 0]);
    expect(
      [0, 1, 2, 3].map((m) => {
        const p = world.member(m);
        return [p.name, p.classLetter, p.status, p.bytes[48], p.bytes[40], p.gold];
      }),
    ).toEqual([
      ['Tatiana', 'T', 'G', 1, 1, 0],
      ['Roderic', 'R', 'G', 1, 1, 0],
      ['Norric', 'C', 'G', 1, 1, 0],
      ['Ghiselle', 'W', 'G', 1, 1, 0],
    ]); // pooling has emptied every member's own purse into the party's 600
    expect(bagOf(world, true, 16)).toEqual(new Array(16).fill(0));
    expect(bagOf(world, false, 8)).toEqual(new Array(8).fill(0));
    // The class gates the plans must respect, pinned for the base classes.
    expect(world.canUse(world.member(0), true, 6)).toBe(true); // Thief: sword
    expect(world.canUse(world.member(0), true, 7)).toBe(false); // Thief: not the 2-H sword
    expect(world.canUse(world.member(0), false, 2)).toBe(true); // Thief: leather
    expect(world.canUse(world.member(0), false, 3)).toBe(false); // Thief: not chain
    expect(world.canUse(world.member(1), true, 7)).toBe(true); // Ranger: 2-H sword, bow, all armour
    expect(world.canUse(world.member(2), true, 2)).toBe(true); // Cleric: mace
    expect(world.canUse(world.member(2), true, 5)).toBe(false); // Cleric: not a bow
    expect(world.canUse(world.member(2), false, 3)).toBe(true); // Cleric: chain
    expect(world.canUse(world.member(3), true, 1)).toBe(true); // Wizard may ready a dagger...
    expect(world.canUse(world.member(3), true, 2)).toBe(false); // ...but nothing else, and no armour above cloth
    expect(world.canUse(world.member(3), false, 2)).toBe(false);
  });

  it('basic town, weapons Auto upgrade: 480 of the starting 600 is spent, the Wizard keeps his dagger', async () => {
    const world = newWorld();
    everyStepUsable(world, true);
    const plan = autoUpgradePlan(world, true);
    expect(plan).toEqual([
      { member: 1, index: 7, price: 250 }, // Roderic the Ranger: 2-H sword
      { member: 0, index: 6, price: 200 }, // Tatiana the Thief: sword, the best she may ready here
      { member: 2, index: 2, price: 30 }, // Norric the Cleric: a mace he can use
    ]); // Ghiselle the Wizard: no step — a dagger is no purchase for a pure wizard
    const io = await runShop(world, 3, 0, ['B', '!', 'Y', Key.Escape]);
    expect(io.output).toContain('Total 480gp? (Y/N)-Y');
    expect(world.party.gold).toBe(600 - plan.reduce((sum, s) => sum + s.price, 0)); // 120 left, no reserve held back
    expect(weaponsOf(world)).toEqual([6, 7, 2, 1]);
    expect(world.party.gear(true, 1)).toBe(3); // the three handed-back daggers, in the bag
    expect(bagOf(world, true, 16).filter((_, i) => i !== 1)).toEqual(new Array(15).fill(0));
    expect(armourOf(world)).toEqual([1, 1, 1, 1]);
    expect(world.party.food).toBe(600);
  });

  it('basic town, armour Auto upgrade alone: one 575gp chain for the Ranger leaves 25gp', async () => {
    const world = newWorld();
    everyStepUsable(world, false);
    expect(autoUpgradePlan(world, false)).toEqual([{ member: 1, index: 3, price: 575 }]);
    const io = await runShop(world, 4, 0, ['B', '!', 'Y', Key.Escape]);
    expect(io.output).toContain('Total 575gp? (Y/N)-Y');
    expect(world.party.gold).toBe(25);
    expect(armourOf(world)).toEqual([1, 3, 1, 1]);
    expect(world.party.gear(false, 1)).toBe(1); // Roderic's handed-back cloth
    expect(weaponsOf(world)).toEqual([1, 1, 1, 1]);
  });

  it('basic town, Auto sell spares: the empty starting bag sells nothing and keeps every readied dagger', async () => {
    const world = newWorld();
    expect(autoSellPlan(world, true)).toEqual([]);
    expect(autoSellPlan(world, false)).toEqual([]);
    const weaponsIo = await runShop(world, 3, 0, ['S', '!', Key.Escape]);
    const armourIo = await runShop(world, 4, 0, ['S', '!', Key.Escape]);
    expect(weaponsIo.output).toContain('No spares to sell.');
    expect(armourIo.output).toContain('No spares to sell.');
    expect(world.party.gold).toBe(600);
    expect(weaponsOf(world)).toEqual([1, 1, 1, 1]); // readied gear never sells; only the bag does, and it is empty
    expect(armourOf(world)).toEqual([1, 1, 1, 1]);
  });

  it('sell-then-upgrade (town order) conserves gold exactly, and weapons-first leaves armour unaffordable', async () => {
    const world = newWorld();
    const startGold = world.party.gold;
    const sellProceeds = [...autoSellPlan(world, true), ...autoSellPlan(world, false)].reduce((sum, s) => sum + s.proceeds, 0);
    await runShop(world, 3, 0, ['S', '!', Key.Escape]);
    const afterSellWeapons = world.party.gold;
    await runShop(world, 4, 0, ['S', '!', Key.Escape]);
    const afterSellArmour = world.party.gold;
    const weaponPlan = autoUpgradePlan(world, true);
    await runShop(world, 3, 0, ['B', '!', 'Y', Key.Escape]);
    const afterUpgradeWeapons = world.party.gold;
    // After the 480gp weapons plan only 120gp remains: no armour plan is even offered (leather is 195gp).
    expect(autoUpgradePlan(world, false)).toEqual([]);
    const armourIo = await runShop(world, 4, 0, ['B', '!', Key.Escape]);
    const purchaseTotal = [...weaponPlan].reduce((sum, s) => sum + s.price, 0);
    expect(armourIo.output).toContain('No upgrade to buy.');
    expect([afterSellWeapons, afterSellArmour, afterUpgradeWeapons, world.party.gold]).toEqual([600, 600, 120, 120]);
    expect(world.party.gold).toBe(startGold + sellProceeds - purchaseTotal); // addGold semantics, far from the cap
    expect(weaponsOf(world)).toEqual([6, 7, 2, 1]);
    expect(armourOf(world)).toEqual([1, 1, 1, 1]);
    expect(world.party.gear(true, 1)).toBe(3);
    expect(world.party.gear(false, 1)).toBe(0);
  });

  it('Dawn weapons Auto upgrade: all 600gp goes on the Ranger and Thief, the Cleric keeps his dagger', async () => {
    const world = newWorld();
    world.party.surfaceX = 37; // Dawn, full stock — the only change from the shipped start
    everyStepUsable(world, true);
    const plan = autoUpgradePlan(world, true);
    expect(plan).toEqual([
      { member: 1, index: 8, price: 400 }, // Ranger: +2 Axe, the biggest gain 600gp affords at Dawn
      { member: 0, index: 6, price: 200 }, // Thief: sword
    ]); // no Cleric mace (30gp): the bigger gains first exhausted the purse
    expect(plan.every((s) => s.index < 15)).toBe(true); // an Exotic is never stocked, let alone auto-bought
    const io = await runShop(world, 3, 0, ['B', '!', 'Y', Key.Escape]);
    expect(io.output).toContain('Total 600gp? (Y/N)-Y');
    expect(world.party.gold).toBe(0); // not one gold piece is held back for food, healing, keys or torches
    expect(weaponsOf(world)).toEqual([6, 8, 1, 1]);
    expect(world.member(2).bytes[48]).toBe(1); // Norric the Cleric is left on his starting dagger
    expect(world.party.gear(true, 1)).toBe(2);
  });

  it('Dawn armour Auto upgrade and auto-sell: full stock changes nothing at 600gp, and the bag is still empty', async () => {
    const world = newWorld();
    world.party.surfaceX = 37;
    expect(autoSellPlan(world, true)).toEqual([]);
    expect(autoSellPlan(world, false)).toEqual([]);
    expect(autoUpgradePlan(world, false)).toEqual([{ member: 1, index: 3, price: 575 }]);
    const sellIo = await runShop(world, 4, 0, ['S', '!', Key.Escape]);
    expect(sellIo.output).toContain('No spares to sell.');
    const io = await runShop(world, 4, 0, ['B', '!', 'Y', Key.Escape]);
    expect(io.output).toContain('Total 575gp? (Y/N)-Y');
    expect(world.party.gold).toBe(25);
    expect(armourOf(world)).toEqual([1, 3, 1, 1]);
  });

  it('gear handed back by an upgrade becomes sellable spares on the next visit, not junk kept forever', async () => {
    const weapons = newWorld();
    await runShop(weapons, 3, 0, ['B', '!', 'Y', Key.Escape]);
    expect(autoSellPlan(weapons, true)).toEqual([{ index: 1, count: 3, proceeds: 15 }]); // no one's strict upgrade now
    await runShop(weapons, 3, 0, ['S', '!', 'Y', Key.Escape]);
    expect(weapons.party.gold).toBe(600 - 480 + 15);
    expect(weapons.party.gear(true, 1)).toBe(0);
    expect(weapons.member(3).bytes[48]).toBe(1); // the readied dagger itself never sells

    const armour = newWorld();
    await runShop(armour, 4, 0, ['B', '!', 'Y', Key.Escape]);
    expect(autoSellPlan(armour, false)).toEqual([{ index: 1, count: 1, proceeds: 75 }]);
    await runShop(armour, 4, 0, ['S', '!', 'Y', Key.Escape]);
    expect(armour.party.gold).toBe(600 - 575 + 75);
    expect(armour.party.gear(false, 1)).toBe(0);
    expect(armourOf(armour)).toEqual([1, 3, 1, 1]);
  });

  it('standing at the counter as member 3 (the Wizard) greys and condemns her list, yet Auto upgrade buys for the others', async () => {
    const world = newWorld();
    const io = await runShop(world, 3, 3, ['B', '!', 'Y', Key.Escape]); // counter member is Ghiselle
    expect(io.output).toContain('Readied: Dagger'); // hers is what the shop announces
    const buyList = io.listed.find((l) => l.title === 'Buy')!;
    const sword = buyList.options.find((o) => o.key === 'G')!;
    expect(sword.colour).toBe('#808080'); // greyed for the member at the counter...
    expect(sword.card!.lines.map((l) => l.text)).toContain('A Wizard cannot');
    expect(buyList.options.find((o) => o.key === 'B')!.colour).toBeUndefined();
    // ...but the party-wide plan buys exactly what it buys for member 0 at the counter.
    expect(weaponsOf(world)).toEqual([6, 7, 2, 1]);
    expect(world.party.gold).toBe(120);
    expect(io.output).toContain('Roderic:');
    expect(io.output).toContain('Total 480gp? (Y/N)-Y');
  });

  it('bag already holding 99 of a ware (bag scene change): Auto upgrade equips it free instead of buying past the cap', async () => {
    const world = newWorld();
    world.party.setWeapons(7, 99); // 99 2-H swords bagged; members and gold are the untouched base party
    expect(autoUpgradePlan(world, true)).toEqual([
      { member: 1, index: 7, price: 0 }, // free equip from the bag, not a 250gp purchase
      { member: 0, index: 6, price: 200 },
      { member: 2, index: 2, price: 30 },
    ]);
    await runShop(world, 3, 0, ['B', '!', 'Y', Key.Escape]);
    expect(world.party.gold).toBe(600 - 230);
    expect(world.party.gear(true, 7)).toBe(98);
    expect(world.party.gear(true, 1)).toBe(3);
    expect(weaponsOf(world)).toEqual([6, 7, 2, 1]);
  });

  it('handed-back gear past the 99 bag cap is lost (bag scene change): 99 bagged daggers stay 99 through an upgrade', async () => {
    const world = newWorld();
    world.party.setWeapons(1, 99); // bag scene change only; three more daggers come back during the upgrade
    await runShop(world, 3, 0, ['B', '!', 'Y', Key.Escape]);
    expect(world.party.gold).toBe(120);
    expect(world.party.gear(true, 1)).toBe(99); // the cap swallows the three returned daggers, silently
    expect(weaponsOf(world)).toEqual([6, 7, 2, 1]);
  });

  it('gold cap on Auto sell (scene change: gold topped up, swords bagged): the sale is refused whole, bag untouched', async () => {
    const world = newWorld();
    world.party.gold = 99990; // scene change, flagged: the base 600gp cannot reach the cap
    world.party.setWeapons(6, 3); // three bagged swords; the Thief and Ranger each demand one as an upgrade
    expect(autoSellPlan(world, true)).toEqual([{ index: 6, count: 1, proceeds: 200 }]);
    const io = await runShop(world, 3, 0, ['S', '!', 'Y', Key.Escape]);
    expect(io.output).toContain('More gold than');
    expect(world.party.gold).toBe(99990); // addGold(_, _, false) refuses before anything is added or removed
    expect(world.party.gear(true, 6)).toBe(3);
  });

  it('a bare-handed pure Wizard scene: her bagged dagger is kept by Auto sell yet never auto-equipped', async () => {
    const world = newWorld();
    world.equip(world.member(3), true, 0); // scene change: Ghiselle's dagger goes to the bag, hands empty
    expect(world.member(3).bytes[48]).toBe(0);
    expect(world.party.gear(true, 1)).toBe(1);
    expect(autoUpgradePlan(world, true).filter((s) => s.member === 3)).toEqual([]); // a pure wizard's empty hand is intentional
    expect(autoSellPlan(world, true)).toEqual([]); // ...yet sell demand still counts the dagger as her strict upgrade
    const io = await runShop(world, 3, 3, ['S', '!', Key.Escape]);
    expect(io.output).toContain('No spares to sell.');
    expect(world.party.gear(true, 1)).toBe(1);
  });
});

describe('post-exotics liquidation', () => {
  function exoticsParty() {
    const world = newWorld();
    world.party.surfaceX = 37; // Dawn full stock: every index in the sell loop
    party(world, [
      ['T', 6, 3],
      ['F', 5, 3],
      ['C', 15, 7],
      ['W', 15, 7],
    ]);
    world.party.setWeapons(15, 2);
    world.party.setArmour(7, 2);
    world.party.setWeapons(6, 3);
    world.party.setWeapons(8, 2);
    world.party.setWeapons(5, 3);
    world.party.setWeapons(9, 2);
    world.party.setWeapons(3, 1);
    world.party.setWeapons(1, 7);
    world.party.setArmour(2, 3);
    world.party.setArmour(3, 2);
    world.party.setArmour(4, 1);
    return world;
  }

  it('swaps exotic armour on everyone and sells everything but keepers, proceeds exact by count', () => {
    const world = exoticsParty();
    expect(hasAllExotics(world)).toBe(true);
    postExoticsEquipSwaps(world);
    for (let m = 0; m < 4; m++) {
      expect(world.member(m).bytes[40]).toBe(7); // exotic armour worn
      expect(world.member(m).bytes[48]).toBe(15); // exotic readied (bag held 2, C/W already had theirs)
    }
    const weapons = autoSellPlan(world, true);
    const byIndex = new Map(weapons.map((s) => [s.index, s]));
    expect(byIndex.get(6)?.count).toBe(4); // 3 bagged + thief's returned sword: demand 0
    expect(byIndex.get(8)?.count).toBe(2); // axes: demand 0
    expect(byIndex.get(1)?.count).toBe(3); // daggers: keep 4 pooled of 7
    expect(byIndex.has(5)).toBe(false); // plain bows: spare per exotic holder (4) covers the bag (3+1 returned)
    const armour = autoSellPlan(world, false);
    const armourByIndex = new Map(armour.map((s) => [s.index, s]));
    expect(armourByIndex.get(2)?.count).toBe(3);
    expect(armourByIndex.get(3)?.count).toBe(4); // 2 bagged + 2 returned by the armour swaps
    expect(armourByIndex.get(4)?.count).toBe(1);
    // Ranged keepers retained at least one per exotic holder across sling/bows.
    const rangedKept = [3, 5, 9, 13].reduce((sum, i) => {
      const supply = world.party.gear(true, i) + (i === 5 ? 0 : 0);
      return sum + (supply - (byIndex.get(i)?.count ?? 0));
    }, 0);
    expect(rangedKept).toBeGreaterThanOrEqual(4);
    // Castle availability post-liquidation: an exotic weapon per living member (equipped here).
    const exoticWeapons = [0, 1, 2, 3].filter((m) => world.member(m).bytes[48] === 15).length + world.party.gear(true, 15);
    expect(exoticWeapons).toBeGreaterThanOrEqual(4);
  });

  it('pre-exotics: no swaps and normal upgrade demand (a demanded sword is not fully sold)', () => {
    const world = exoticsParty();
    world.party.setArmour(7, 0);
    world.member(2).bytes[40] = 3;
    world.member(3).bytes[40] = 3;
    expect(hasAllExotics(world)).toBe(false);
    postExoticsEquipSwaps(world); // no-op pre-exotics
    expect(world.member(1).bytes[48]).toBe(5);
    const swordSale = autoSellPlan(world, true).find((s) => s.index === 6);
    expect(swordSale?.count ?? 0).toBeLessThan(3); // fighter still demands the sword as an upgrade over his bow
  });
});

describe("the healer's Resurrection", () => {
  it('starts a new life only where the member was actually raised', async () => {
    const world = newWorld();
    world.party.gold = 2000;
    for (let i = 0; i < 5; i++) world.party.incrementMoves();
    const io = new FakeIO(world.resources);

    // A healthy member: Resurrection changes nothing, so no age reset and no invented revival.
    const before = {
      start: world.lifeStartMoves[0],
      revived: world.revivedCounts[0],
      method: world.lastRevivalMethod[0],
    };
    io.keys = ['3', 'Y', '1']; // Resurrection (500gp), pay, member 1
    await shop(world, io, 2, 0);
    expect(world.member(0).status).toBe('G');
    expect(world.lifeStartMoves[0]).toBe(before.start);
    expect(world.revivedCounts[0]).toBe(before.revived);
    expect(world.lastRevivalMethod[0]).toBe(before.method);

    // A dead member is raised, and that does begin a new life.
    world.member(1).status = 'D';
    io.keys = ['3', 'Y', '2']; // Resurrection, pay, member 2
    await shop(world, io, 2, 0);
    expect(world.member(1).status).toBe('G');
    expect(world.revivedCounts[1]).toBe(1);
    expect(world.lastRevivalMethod[1]).toBe('Healer: Resurrection');
    expect(world.lifeStartMoves[1]).toBe(world.party.moves);
  });
});
