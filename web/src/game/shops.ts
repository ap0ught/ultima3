/**
 * shops.ts
 *
 * The eight kinds of shop, entered by Transacting with a merchant across a
 * counter. A port of `Shop()`, `Clerical()`, `GuildPay()`, `GuildGive()`,
 * `WeaponList()` and `ArmourList()` from UltimaMisc.c.
 *
 * Which shop a merchant runs is decided by the party's Y position & 7:
 *   0 pub, 1 grocer, 2 healer, 3 weapons, 4 armour, 5 guild, 6 oracle, 7 horses
 */

import { World, hasAllExotics, type ResurrectionReserveMode } from './world.ts';
import { type GameIO, Sound, inputNumber, yesNo, letterOptions, type MenuOption } from './io.ts';
import { PlayerRecord } from './player.ts';
import { addGold } from './actions.ts';
import { FOOD_MAX } from './party.ts';
import { gearCard, cardWrap, SHOOTS } from './cards.ts';
import { hearClue } from './journal.ts';
import { mostHurt, poisoned, fallen, ashes } from './whom.ts';

const Msg = {
  WelcomePub: 185,
  HaveADrink: 186,
  LeaveMyShop: 187,
  CantPay: 188,
  AnotherDrink: 189,
  Pleasure: 190,
  Grocer: 191,
  Rations: 192,
  CantPayGrocer: 193,
  AnythingElse: 194,
  ComeAgain: 195,
  Clerical: 196,
  ClericalMenu: 197,
  Curing: 198,
  CureWhom: 199,
  Healing: 200,
  HealWhom: 201,
  Resurrection: 202,
  ResurrectWhom: 203,
  Recalling: 204,
  RecallWhom: 205,
  WeaponsShop: 206,
  BuyOrSell: 207,
  YourInterest: 208,
  NoGold: 209,
  HereYouAre: 210,
  ForSale: 211,
  DontOwn: 212,
  /** " Ready" (shared with actions.ts). */
  Ready: 83,
  ThankYou: 213,
  TooMuchGold: 214,
  MaybeNextTime: 215,
  ArmourShop: 216,
  Guild: 217,
  YourNeed: 218,
  GuildThanks: 219,
  GuildAnythingElse: 220,
  Radrion: 221,
  Offering: 222,
  MoreOffering: 223,
  FareWell: 224,
  Emporium: 225,
  HorsesCost: 226,
  WillYouBuy: 227,
  TooBad: 228,
  NoGoldHorse: 229,
  RideFast: 230,
  NoFunds: 231,
  NoOfferings: 232,
  NotGoldEnough: 233,
  FareThee: 234,
  NotEnoughRoom: 260,
  GuildPrices: 261,
} as const;

function error(io: GameIO): void {
  io.sound(Sound.Error1);
}

function priceOf(world: World, index: number): number {
  return parseInt(world.resources.strings.WeaponsArmour[index], 10) || 0;
}

/** The shop's exclusive top letter index for this town: Dawn (surface X = 37) sells the full range. (`opnum`) */
// A fresh game starts at surfaceX 42 (basic stock), so this is false until
// the party reaches Dawn itself. shops.test.ts characterizes the shipped
// base party (600gp pooled, empty bag, all daggers and cloth) against both.
function stockTop(world: World, isWeapon: boolean): number {
  const fullStock = world.party.surfaceX === 37;
  return isWeapon ? (fullStock ? 15 : 8) : fullStock ? 7 : 5;
}

/**
 * A weapon's worth as a total order: damage (its index, three a step in
 * combat) dominates, reach is a small bonus. A total order matters: the old
 * "reach gained for a step of damage lost" rule let bow and sword each count
 * as an upgrade on the other, and the simulated plan ping-ponged between
 * them until its iteration cap (found by the tester audit).
 */
function weaponValue(index: number): number {
  return index * 2 + (SHOOTS.includes(index) ? 1 : 0);
}

/** Is `index` a strict upgrade on what `equipped` already is, for a member who may use it? */
function isUpgrade(world: World, member: number, isWeapon: boolean, equipped: number, index: number): boolean {
  if (!world.canUse(world.member(member), isWeapon, index)) return false;
  return isWeapon ? weaponValue(index) > weaponValue(equipped) : index > equipped;
}

/** How much better `index` is than `equipped`, for ordering upgrades (armour's dear tiers weigh more, as py-exodus). */
function upgradeGain(isWeapon: boolean, equipped: number, index: number, price: number): number {
  const gain = isWeapon ? weaponValue(index) - weaponValue(equipped) : index - equipped;
  return !isWeapon && price >= 500 ? gain * 4 : gain;
}

/** Pure wizard classes (Wizard, Lark, Alchemist): a dagger is no purchase for them; Mittar is. */
function pureWizard(world: World, member: number): boolean {
  const careers = String.fromCharCode(...world.resources.misc.careerTable);
  return [2, 6, 9].includes(careers.indexOf(world.member(member).classLetter));
}

export interface AutoUpgradeStep {
  member: number;
  index: number;
  /** 0 for a free equip from the bag. */
  price: number;
}

/**
 * The plan behind the shops' Auto upgrade button, adapted from py-exodus's
 * `best_shop_upgrade`/`best_owned_*` (autoplay/equipment.py) to this port's
 * pooled bag and gold: repeatedly equip the best strict upgrade a member
 * already owns in the bag, else buy the best affordable upgrade this shop
 * stocks for the member with the biggest gain — an empty hand or back
 * first, and while anyone living still lacks starter gear, only starter
 * buys (at most 150 gp) for the member who lacks it. Once anyone living
 * is level 3+, a 500 gp reserve is held back (py-exodus's rule): the purse
 * must still afford a resurrection, so purchases stop at the reserve —
 * free equips from the bag are unaffected. Below level 3 (the starter
 * phase) the whole purse may go on gear. The plan is shown and confirmed
 * before anything is bought. Pure: it changes nothing.
 */
export function autoUpgradePlan(
  world: World,
  isWeapon: boolean,
  mode: ResurrectionReserveMode = world.resurrectionReserveMode,
): AutoUpgradeStep[] {
  const last = stockTop(world, isWeapon);
  const priceBase = isWeapon ? 24 : 40;
  const inUseBase = isWeapon ? 48 : 40;
  const living = [0, 1, 2, 3].filter((m) => world.party.memberSlot(m) >= 0 && world.memberAlive(m));
  const simEquipped = [0, 1, 2, 3].map((m) => world.member(m).bytes[inUseBase]);
  const simBag = Array.from({ length: 16 }, (_, i) => (i > 0 ? world.party.gear(isWeapon, i) : 0));
  const reserve = mode === 'auto' ? (living.some((m) => world.member(m).level >= 3) ? 500 : 0) : typeof mode === 'number' ? mode : 0; // keep a raising affordable (see header)
  let gold = Math.max(0, world.plannerGold() - reserve);
  const steps: AutoUpgradeStep[] = [];

  for (let iter = 0; iter < 128; iter++) {
    // Starter phase (py-exodus): someone living still bare-handed or bare-backed.
    const needsStarter = living.some((m) => simEquipped[m] === 0 && (isWeapon ? !pureWizard(world, m) : true));
    type Cand = { member: number; index: number; price: number; empty: number; gain: number };
    const better = (a: Cand, b: Cand | null): boolean =>
      b === null || a.empty > b.empty || (a.empty === b.empty && (a.gain > b.gain || (a.gain === b.gain && a.price < b.price)));

    // First, a free equip from the bag.
    let bestFree: Cand | null = null;
    for (const m of living) {
      for (let i = 1; i <= 15; i++) {
        if (simBag[i] < 1 || !isUpgrade(world, m, isWeapon, simEquipped[m], i)) continue;
        if (isWeapon && i === 1 && pureWizard(world, m)) continue; // a caster's empty hand is intentional: Mittar
        const cand: Cand = {
          member: m,
          index: i,
          price: priceOf(world, priceBase + i),
          empty: simEquipped[m] === 0 ? 1 : 0,
          gain: upgradeGain(isWeapon, simEquipped[m], i, priceOf(world, priceBase + i)),
        };
        if (better(cand, bestFree)) bestFree = cand;
      }
    }
    if (bestFree) {
      steps.push({ member: bestFree.member, index: bestFree.index, price: 0 });
      simBag[bestFree.index]--;
      if (simEquipped[bestFree.member] > 0) simBag[simEquipped[bestFree.member]]++;
      simEquipped[bestFree.member] = bestFree.index;
      continue;
    }

    // Else the best purchase this shop stocks.
    let bestBuy: Cand | null = null;
    for (const m of living) {
      if (needsStarter && simEquipped[m] !== 0) continue;
      for (let i = 1; i < last; i++) {
        const price = priceOf(world, priceBase + i);
        if (price > gold || simBag[i] > 98) continue;
        if (needsStarter && price > 150) continue;
        if (isWeapon && i === 1 && pureWizard(world, m)) continue;
        if (!isUpgrade(world, m, isWeapon, simEquipped[m], i)) continue;
        const cand: Cand = {
          member: m,
          index: i,
          price,
          empty: simEquipped[m] === 0 ? 1 : 0,
          gain: upgradeGain(isWeapon, simEquipped[m], i, price),
        };
        if (better(cand, bestBuy)) bestBuy = cand;
      }
    }
    if (!bestBuy) break;
    steps.push({ member: bestBuy.member, index: bestBuy.index, price: bestBuy.price });
    gold -= bestBuy.price;
    if (simEquipped[bestBuy.member] > 0) simBag[simEquipped[bestBuy.member]]++;
    simEquipped[bestBuy.member] = bestBuy.index;
  }
  return steps;
}

export interface AutoSellSale {
  index: number;
  count: number;
  proceeds: number;
}

/**
 * The plan behind the shops' Auto sell spares button, adapted from
 * py-exodus's `excess_gear`: of each stocked kind, sell the bag's surplus
 * over demand — one per living member for whom the item is a strict
 * upgrade (an Exotic holder also keeps one spare bow). Nothing readied
 * or worn is ever sold: only the bag sells, as the Sell list here has
 * always worked. Pure: it changes nothing.
 */
export function autoSellPlan(world: World, isWeapon: boolean): AutoSellSale[] {
  const last = stockTop(world, isWeapon);
  const priceBase = isWeapon ? 24 : 40;
  const inUseBase = isWeapon ? 48 : 40;
  const living = [0, 1, 2, 3].filter((m) => world.party.memberSlot(m) >= 0 && world.memberAlive(m));
  // Post-exotics liquidation demand (owner policy, once every living member
  // has an Exotic weapon+armour available): keepers only — exotic sets are
  // outside the loop bound anyway (i < last <= 15/7), each missile member's
  // best usable ranged weapon, one plain bow per Exotic holder (spare-bow
  // logic), and up to 4 pooled spare daggers. Everything else sells: sell
  // price equals buy price in this port (priceOf both ways), so liquidation
  // is lossless. Pre-exotics demand is the classic strict-upgrade count.
  const liquidate = hasAllExotics(world);
  const bestRanged = new Map<number, number>();
  if (liquidate && isWeapon) {
    for (const m of living) {
      let best = 0;
      for (const i of SHOOTS) if (world.canUse(world.member(m), true, i) && weaponValue(i) > weaponValue(best)) best = i;
      if (best > 0) bestRanged.set(m, best);
    }
  }
  const keeperDemand = (i: number, supply: number): number => {
    if (!isWeapon) return 0; // exotic armour (7) is outside the loop; all else sells
    if (i === 1) return Math.min(supply, 4); // pooled spare daggers (manual throws; autocombat never throws)
    let demand = 0;
    for (const m of living) {
      if (bestRanged.get(m) === i) demand++;
      if (i === 5 && world.member(m).bytes[48] === 15) demand++; // spare bow per Exotic holder
    }
    return demand;
  };
  const sales: AutoSellSale[] = [];
  for (let i = 1; i < last; i++) {
    const supply = world.party.gear(isWeapon, i);
    if (supply < 1) continue;
    const demand = liquidate
      ? keeperDemand(i, supply)
      : living.filter((m) => {
          const equipped = world.member(m).bytes[inUseBase];
          if (isWeapon && i === 5 && equipped === 15) return true; // a spare bow for an Exotic holder, kept
          return isUpgrade(world, m, isWeapon, equipped, i);
        }).length;
    const count = supply - demand;
    if (count > 0) sales.push({ index: i, count, proceeds: count * priceOf(world, priceBase + i) });
  }
  return sales;
}

/**
 * Post-exotics equip swaps (policy-IO equivalent of Ready/Wear: World.equip
 * is the same mutation the Ready command performs). Every living member
 * wears Exotic Armour when the bag holds one; a member readied with a
 * non-keeper weapon (not Exotic, not their best ranged, not a kept dagger)
 * swaps to a keeper from the bag (Exotic first), returning the old weapon
 * to the bag for the sell pass. No-op before exotics complete.
 */
export function postExoticsEquipSwaps(world: World): void {
  if (!hasAllExotics(world)) return;
  const living = [0, 1, 2, 3].filter((m) => world.party.memberSlot(m) >= 0 && world.memberAlive(m));
  const bestRangedOf = (m: number): number => {
    let best = 0;
    for (const i of SHOOTS) if (world.canUse(world.member(m), true, i) && weaponValue(i) > weaponValue(best)) best = i;
    return best;
  };
  for (const m of living) {
    const p = world.member(m);
    if (p.bytes[40] !== 7 && world.party.gear(false, 7) > 0 && world.canUse(p, false, 7)) world.equip(p, false, 7);
  }
  for (const m of living) {
    const p = world.member(m);
    const equipped = p.bytes[48];
    if (equipped === 15) continue;
    const best = bestRangedOf(m);
    if (equipped !== 0 && equipped !== best && equipped !== 1) {
      if (world.party.gear(true, 15) > 0 && world.canUse(p, true, 15)) world.equip(p, true, 15);
      else if (best > 0 && world.party.gear(true, best) > 0) world.equip(p, true, best);
    } else if (equipped === 0) {
      if (world.party.gear(true, 15) > 0 && world.canUse(p, true, 15)) world.equip(p, true, 15);
      else if (best > 0 && world.party.gear(true, best) > 0) world.equip(p, true, best);
    }
  }
}

/** Mirrors `Shop()`. `shop` is the Y coordinate & 7; `member` is 0..3. */
export async function shop(world: World, io: GameIO, shopNumber: number, member: number): Promise<void> {
  const names = ['pub', 'grocer', 'healer', 'weapons', 'armour', 'guild', 'oracle', 'horses'];
  world.lastShopEvent = `${names[shopNumber] ?? 'shop'} (entered)`;
  const p = world.member(member);
  switch (shopNumber) {
    case 0:
      return pub(world, io);
    case 1:
      return grocer(world, io);
    case 2:
      return healer(world, io, p);
    case 3:
      return weaponsShop(world, io, p);
    case 4:
      return armourShop(world, io, p);
    case 5:
      return guild(world, io);
    case 6:
      return oracle(world, io);
    default:
      return horses(world, io);
  }
}

/** The pub: pay at least 7 gold for a drink and a rumour. More gold, better rumours. */
async function pub(world: World, io: GameIO): Promise<void> {
  io.printMessage(Msg.WelcomePub);
  for (;;) {
    io.printMessage(Msg.HaveADrink);
    const paid = await inputNumber(io);
    io.print('\n\n');
    // No amount (0, or B or Escape, which enter none) declines the drink without a scene.
    if (paid === 0) return io.printMessage(Msg.ComeAgain);
    if (paid < 7) {
      io.printMessage(Msg.LeaveMyShop);
      return error(io);
    }
    if (world.plannerGold() < paid) {
      io.printMessage(Msg.CantPay);
      return error(io);
    }
    world.party.gold -= paid;
    const rumour = Math.min(9, Math.floor(paid / 10));
    world.lastShopEvent = `pub: paid ${paid}gp, rumour ${rumour}`;
    io.print(world.resources.strings.Pub[rumour]);
    hearClue(world, `Pub:${rumour}`); // the journal's, noted after (interact.ts)
    io.printMessage(Msg.AnotherDrink);
    if (!(await yesNo(io))) {
      io.print('N');
      io.printMessage(Msg.Pleasure);
      return;
    }
    io.print('Y');
  }
}

/** The grocer: rations at one gold each, into the party's food. Nobody needs to be named. */
export async function grocer(world: World, io: GameIO): Promise<void> {
  io.printMessage(Msg.Grocer);
  for (;;) {
    io.printMessage(Msg.Rations);
    const amount = await inputNumber(io, 5);
    if (amount === 0) return io.print('\n\n');
    if (amount > FOOD_MAX - world.party.food) {
      io.printMessage(Msg.NotEnoughRoom);
      io.print('\n\n');
      error(io);
      continue;
    }
    if (world.plannerGold() < amount) {
      io.printMessage(Msg.CantPayGrocer);
      return error(io);
    }
    world.party.gold -= amount;
    world.addFood(amount);
    world.lastShopEvent = `grocer: +${amount} rations (-${amount}gp)`;
    io.updateStats();
    io.printMessage(Msg.AnythingElse);
    if (!(await yesNo(io))) {
      io.print('N\n\n');
      io.printMessage(Msg.ComeAgain);
      return;
    }
    io.print('Y\n\n');
  }
}

/** Mirrors `Clerical()`: confirm and pay. Returns true if paid. */
async function clericalPay(world: World, io: GameIO, p: PlayerRecord, cost: number): Promise<boolean> {
  if (!(await yesNo(io))) {
    io.print('N\n\n');
    io.printMessage(Msg.NoOfferings);
    return false;
  }
  if (cost > world.plannerGold()) {
    io.print('Y\n\n');
    io.printMessage(Msg.NotGoldEnough);
    error(io);
    return false;
  }
  world.party.gold -= cost;
  io.print('Y\n');
  void p;
  return true;
}

/** Mirrors `SpellNoize()`: the healer's flourish. */
async function spellNoise(io: GameIO, member: number): Promise<void> {
  await io.flashTiles();
  await io.flashMember(member);
  io.sound(Sound.Heal);
  io.printMessage(Msg.FareThee);
}

/** The healer: cure, heal, resurrect, recall. */
async function healer(world: World, io: GameIO, p: PlayerRecord): Promise<void> {
  io.printMessage(Msg.Clerical);
  io.printMessage(Msg.ClericalMenu);
  const choice = await io.chooseOption(
    [
      { key: '1', label: 'Curing (100 gp)' },
      { key: '2', label: 'Healing (200 gp)' },
      { key: '3', label: 'Resurrection' },
      { key: '4', label: 'Recalling' },
      { key: '0', label: 'Nothing' },
    ],
    'none',
  );
  if (!choice || choice === '0') return io.print('0\n');

  // Each service's "whom?" starts on the member it is likeliest for (whom.ts).
  const services: Record<string, [number, number, number, (t: PlayerRecord) => void, (w: World) => number | undefined]> = {
    '1': [Msg.Curing, Msg.CureWhom, 100, (t) => void (t.status === 'P' && (t.status = 'G')), poisoned],
    '2': [Msg.Healing, Msg.HealWhom, 200, (t) => void world.healActual(t, t.maxHitPoints), mostHurt],
    // Raising the dead is free: a run should not end because a healer's purse
    // price was out of reach (the autoplay used to fund it with a gold hack).
    '3': [Msg.Resurrection, Msg.ResurrectWhom, 0, (t) => void (t.status === 'D' && (t.status = 'G')), fallen],
    '4': [Msg.Recalling, Msg.RecallWhom, 0, (t) => void (t.status === 'A' && (t.status = 'G')), ashes],
  };
  const [askMsg, whomMsg, cost, apply, likeliest] = services[choice];
  io.printMessage(askMsg);
  if (!(await clericalPay(world, io, p, cost))) return;
  io.printMessage(whomMsg);
  const n = await io.chooseMember(undefined, likeliest(world));
  io.print('\n');
  if (n < 1 || n > 4) return io.sound(Sound.Bump);
  await spellNoise(io, n - 1);
  const member = world.member(n - 1);
  const statusBefore = member.status;
  apply(member);
  // Only a service that actually raised the member starts a new life: picking
  // Resurrection for a healthy member changes nothing and must not reset age
  // or invent a revival.
  if (member.status !== statusBefore) {
    if (choice === '3') world.markLifeBegin(n - 1, 'Healer: Resurrection');
    else if (choice === '4') world.markLifeBegin(n - 1, 'Healer: Recalling');
  }
  io.updateStats();
}

/** Grey for stock the member at the counter cannot use (still for sale, for someone else). */
const UNUSABLE = '#808080';

/**
 * Buy or sell weapons or armour. (`Shop` cases 3 and 4)
 *
 * Gear belongs to the party (this port), so purchases go into the bag and
 * sales come out of it; the member at the counter matters for what their
 * class can use: those items are greyed in the list, the item they have
 * readied or worn is announced first, each item in the Buy list is weighed
 * against it on a card over the party panel while it is highlighted
 * (cards.ts gearCard), and after
 * buying something better suited the shop offers to ready or wear it on the
 * spot. First in each list sit the Auto upgrade and Auto sell spares
 * buttons (autoUpgradePlan/autoSellPlan above).
 */
async function equipmentShop(world: World, io: GameIO, p: PlayerRecord, isWeapon: boolean): Promise<void> {
  const names = world.resources.strings.WeaponsArmour;
  const nameBase = isWeapon ? 0 : 16;
  const priceBase = isWeapon ? 24 : 40;
  const inUseBase = isWeapon ? 48 : 40;
  // Ordinary shops stop at the 2-H sword and plate; Dawn (surface X = 37) sells
  // up to the +4 weapons and +2 plate. Exotics are never for sale. (`opnum`)
  const fullStock = world.party.surfaceX === 37;
  const last = stockTop(world, isWeapon); // exclusive letter index
  // Dawn's shops are the journal's magic arms, found (interact.ts notes it after).
  if (fullStock) world.journal[isWeapon ? 'magicWeapons' : 'magicArmour'] = true;

  // Menu of what the shop stocks (letters B..), with prices; what this member cannot use is greyed but still for sale.
  // To buy, each is weighed against what they have, on a card over the party panel: made afresh each time the list is
  // shown, so a ware readied or worn on the spot is weighed as theirs from then on. The Sell list has no such card.
  const wares = (weighed: boolean): MenuOption[] => {
    const list: MenuOption[] = [];
    for (let i = 1; i < last; i++) {
      const letter = String.fromCharCode(65 + i);
      const price = priceOf(world, priceBase + i);
      list.push({
        key: letter,
        label: `${letter} ${names[nameBase + i]} ${names[priceBase + i]}gp`,
        colour: world.canUse(p, isWeapon, i) ? undefined : UNUSABLE,
        card: weighed ? gearCard(world, p, isWeapon, i, { price }) : undefined,
      });
    }
    return list;
  };
  const owned = (): MenuOption[] => wares(false).filter((o) => world.party.gear(isWeapon, o.key.charCodeAt(0) - 65) > 0);
  const nothing: MenuOption = { key: ' ', label: 'Nothing' };
  // The Auto upgrade / Auto sell spares buttons (autoUpgradePlan/autoSellPlan above, adapted from py-exodus's
  // autoplay equipment logic): first in their lists, '!' on a keyboard, a cursor choice on a controller.
  const autoUpgradeOption: MenuOption = { key: '!', label: '! Auto upgrade' };
  const autoSellOption: MenuOption = { key: '!', label: '! Auto sell spares' };

  /** Show the Auto upgrade plan and, on yes, buy and ready/wear it all. */
  const autoUpgrade = async (): Promise<void> => {
    const plan = autoUpgradePlan(world, isWeapon);
    if (!plan.length) {
      io.print('\nNo upgrade to buy.\n');
      return;
    }
    const total = plan.reduce((sum, s) => sum + s.price, 0);
    io.print('\nAuto upgrade:\n');
    for (const step of plan) {
      const who = world.member(step.member).name.trim() || `Member ${step.member + 1}`;
      const line = `${who}: ${names[nameBase + step.index]}${step.price ? ` ${step.price}gp` : ' (in pack)'}`;
      io.print(`${cardWrap(line).join('\n')}\n`);
    }
    io.print(`Total ${total}gp? (Y/N)-`);
    const sure = await yesNo(io);
    io.print(sure ? 'Y' : 'N\n');
    if (!sure) return;
    for (const step of plan) {
      if (step.price) {
        world.party.gold -= step.price;
        world.addGear(isWeapon, step.index);
      }
      world.equip(world.member(step.member), isWeapon, step.index);
    }
    world.lastShopEvent = `${isWeapon ? 'weapons' : 'armour'}: auto-upgrade (${plan.length} steps)`;
    io.printMessage(Msg.HereYouAre);
    io.updateStats();
  };

  /** Show the Auto sell spares plan and, on yes, sell the surplus. */
  const autoSell = async (): Promise<void> => {
    const plan = autoSellPlan(world, isWeapon);
    if (!plan.length) {
      io.print('\nNo spares to sell.\n');
      return;
    }
    const total = plan.reduce((sum, s) => sum + s.proceeds, 0);
    io.print('\nAuto sell spares:\n');
    for (const sale of plan) {
      io.print(`${cardWrap(`${sale.count} x ${names[nameBase + sale.index]} ${sale.proceeds}gp`).join('\n')}\n`);
    }
    io.print(`Total ${total}gp? (Y/N)-`);
    const sure = await yesNo(io);
    io.print(sure ? 'Y' : 'N\n');
    if (!sure) return;
    for (const sale of plan) {
      for (let n = 0; n < sale.count; n++) {
        if (!addGold(world, priceOf(world, priceBase + sale.index), false)) {
          io.printMessage(Msg.TooMuchGold);
          io.updateStats();
          return;
        }
        world.party.setGear(isWeapon, sale.index, world.party.gear(isWeapon, sale.index) - 1);
      }
    }
    io.printMessage(Msg.ThankYou);
    io.updateStats();
  };

  // The Buy and Sell lists are menus in either input mode (this port's), with the wares and their prices, so the
  // original's "list (Y/N)?" - a price list that scrolled away before the letter was asked for - is not asked.
  const welcome = isWeapon ? Msg.WeaponsShop : Msg.ArmourShop;
  io.print(world.resources.strings.Messages[welcome - 1].replace(/\s*list \(Y\/N\)\?-$/, ''));
  io.print(`\n${isWeapon ? 'Readied' : 'Worn'}: ${names[nameBase + p.bytes[inUseBase]]}`);
  io.printMessage(Msg.BuyOrSell);
  const key = await io.chooseOption(
    [
      { key: 'B', label: 'Buy' },
      { key: 'S', label: 'Sell' },
    ],
    'none',
  );
  io.print(key || 'S');

  let mode = key;
  for (;;) {
    if (mode === 'B') {
      io.printMessage(Msg.YourInterest);
      const k = await io.chooseListed([autoUpgradeOption, ...wares(true), nothing], 'none', 'Buy');
      if (k === '!') {
        if (!io.showsMenus) io.print(k);
        await autoUpgrade();
        continue;
      }
      const index = k.charCodeAt(0) - 'A'.charCodeAt(0);
      if (!k || k < 'B' || index >= last) break;
      if (!io.showsMenus) io.print(k); // a controller's menu shows no letters, and the question below names the ware
      const price = priceOf(world, priceBase + index);
      if (price > world.plannerGold()) {
        io.printMessage(Msg.NoGold);
        return;
      }
      if (world.party.gear(isWeapon, index) > 98) {
        io.printMessage(Msg.NotEnoughRoom);
        io.print('\n\n');
        error(io);
        continue;
      }
      // Asked before the gold changes hands (this port's): the original took it at the letter. Two lines, for the
      // message area's 16 columns: "Buy +2 Chain for" is the longest first.
      io.print(`\nBuy ${names[nameBase + index]} for\n${price}gp? (Y/N)-`);
      const sure = await yesNo(io);
      io.print(sure ? 'Y' : 'N');
      if (!sure) continue;
      world.party.gold -= price;
      world.addGear(isWeapon, index);
      io.printMessage(Msg.HereYouAre);
      // Something new this member can use: offer to put it to use now.
      if (index !== p.bytes[inUseBase] && world.canUse(p, isWeapon, index)) {
        io.print(`\n${isWeapon ? 'Ready' : 'Wear'} it? (Y/N)-`);
        const yes = await io.chooseOption(
          [
            { key: 'Y', label: 'Yes' },
            { key: 'N', label: 'No' },
          ],
          'none',
        );
        io.print(`${yes || 'N'}\n`);
        if (yes === 'Y') {
          world.equip(p, isWeapon, index);
          io.print(`${names[nameBase + index]}`);
          io.printMessage(Msg.Ready);
        }
      }
    } else {
      io.printMessage(Msg.ForSale);
      const k = await io.chooseListed([autoSellOption, ...owned(), nothing], 'none', 'Sell');
      if (k === '!') {
        if (!io.showsMenus) io.print(k);
        await autoSell();
        continue;
      }
      const index = k.charCodeAt(0) - 'A'.charCodeAt(0);
      if (!k || k < 'B' || index >= last) break;
      io.print(io.showsMenus ? `\n${names[nameBase + index]}` : k); // a controller's menu shows the name, not the letter
      if (world.party.gear(isWeapon, index) < 1) {
        io.printMessage(Msg.DontOwn); // only what is in the bag sells; an item in hand must be unreadied first
        return;
      }
      if (!addGold(world, priceOf(world, priceBase + index), false)) {
        io.printMessage(Msg.TooMuchGold);
        return error(io);
      }
      world.party.setGear(isWeapon, index, world.party.gear(isWeapon, index) - 1);
      io.printMessage(Msg.ThankYou);
      mode = 'S';
    }
  }
  io.printMessage(Msg.MaybeNextTime);
}

async function weaponsShop(world: World, io: GameIO, p: PlayerRecord): Promise<void> {
  return equipmentShop(world, io, p, true);
}

async function armourShop(world: World, io: GameIO, p: PlayerRecord): Promise<void> {
  return equipmentShop(world, io, p, false);
}

/** The guild: keys, torches (five at a time), powders and gems, into the party's supply (this port). */
async function guild(world: World, io: GameIO): Promise<void> {
  world.journal.guild = true; // the journal's Supplies, found (interact.ts notes it after)
  io.printMessage(Msg.Guild);
  for (;;) {
    io.printMessage(Msg.GuildPrices);
    io.printMessage(Msg.YourNeed);
    const key = await io.chooseOption(
      [
        { key: 'K', label: 'Keys (50 gp)' },
        { key: 'T', label: 'Torches x5 (30 gp)' },
        { key: 'P', label: 'Powders (90 gp)' },
        { key: 'G', label: 'Gems (75 gp)' },
        { key: 'N', label: 'Nothing' },
      ],
      'none',
    );
    const item = { T: [30, 'torches', 5], K: [50, 'keys', 1], P: [90, 'powders', 1], G: [75, 'gems', 1] }[key] as
      | [number, 'torches' | 'keys' | 'powders' | 'gems', number]
      | undefined;
    if (!item) {
      io.print('N\n\n');
      io.printMessage(Msg.GuildThanks);
      return;
    }
    const [cost, what, quantity] = item;
    io.print(`${key}\n`);
    if (world.party[what] + quantity > 99) {
      io.printMessage(Msg.NotEnoughRoom);
      error(io);
      continue;
    }
    if (world.plannerGold() < cost) {
      io.printMessage(Msg.NoFunds);
      return;
    }
    world.party.gold -= cost;
    world.party[what] += quantity;
    world.lastShopEvent = `guild: +${quantity} ${what} (-${cost}gp)`;
    io.printMessage(Msg.GuildAnythingElse);
    if (!(await yesNo(io))) {
      io.print('N\n\n');
      io.printMessage(Msg.GuildThanks);
      return;
    }
  }
}

/** Radrion the prophet: offerings of hundreds of gold buy verses of his rhyme. */
async function oracle(world: World, io: GameIO): Promise<void> {
  world.journal.radrion = true; // the journal's Radrion, met (interact.ts notes it after)
  io.printMessage(Msg.Radrion);
  for (;;) {
    io.printMessage(Msg.Offering);
    const key = await io.chooseOption(
      letterOptions('0123456789', (d) => (d === '0' ? '0 (nothing)' : `${d} = ${d}00 gold`)),
      'none',
    );
    const digit = key ? key.charCodeAt(0) - '0'.charCodeAt(0) : 0;
    io.print(`${digit}\n\n`);
    const cost = digit * 100;
    if (cost > world.plannerGold()) {
      io.printMessage(Msg.CantPay);
      return error(io);
    }
    world.party.gold -= cost;
    world.lastShopEvent = `oracle: offering ${cost}gp`;
    io.print(world.resources.strings.Radrion[digit]);
    hearClue(world, `Radrion:${digit}`); // the journal's, noted after (interact.ts)
    io.printMessage(Msg.MoreOffering);
    if (!(await yesNo(io))) {
      io.print('N\n');
      io.printMessage(Msg.FareWell);
      return;
    }
    io.print('Y\n');
  }
}

/** The equine emporium: a horse for 200 gold per member. */
async function horses(world: World, io: GameIO): Promise<void> {
  const cost = world.party.size * 200;
  io.printMessage(Msg.Emporium);
  io.print(String(world.party.size));
  io.printMessage(Msg.HorsesCost);
  io.print(String(cost));
  io.printMessage(Msg.WillYouBuy);
  if (!(await yesNo(io))) {
    io.print('N\n\n');
    io.printMessage(Msg.TooBad);
    return;
  }
  if (world.plannerGold() < cost) {
    io.print('Y\n\n');
    io.printMessage(Msg.NoGoldHorse);
    return error(io);
  }
  world.party.gold -= cost;
  io.print('Y\n\n');
  io.printMessage(Msg.RideFast);
  world.party.shape = 0x14;
  io.redrawMap();
}
