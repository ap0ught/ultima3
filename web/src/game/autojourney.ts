/**
 * autojourney.ts
 *
 * Level-2 autoplay: a turn-level driver that walks the party across the
 * surface (and around a town) with the actual game commands, enters places,
 * and runs a town routine — sell spares, heal, buy supplies and food,
 * auto-upgrade equipment, level up at Lord British. It is the first slice
 * of the full autoplay py-exodus has (its controller.py/planner.py), built
 * on this port's own seams: navigate.ts for movement, commands.move for
 * steps, endTurn for the turn the game itself would pass, and the shops'
 * Auto upgrade / Auto sell spares buttons for equipment.
 *
 * Starting and stopping, by design:
 * - The driver is stateless between calls. `world.autoJourney` (a session
 *   flag, never saved) is the start/stop switch: turn it on after any
 *   amount of manual play and the next call takes over from wherever the
 *   party stands, in whatever state it is in; turn it off (or supply
 *   `shouldStop`) and the driver stops at the next turn boundary — never
 *   mid-prompt, never mid-transaction — leaving the party exactly there
 *   for manual play to resume. Re-running after manual play re-derives
 *   everything (plans, needs, due level-ups) from the live world.
 * - It refuses to start inside a fight (`'stopped'`): finish the current
 *   interaction first, then it can take over at the next command prompt.
 * - Wired into the Game loop: `Game.run` runs a journey instead of waiting
 *   for a key while the flag is on (the Pause menu's Auto journey entry
 *   picks the destination), and main.ts clears the flag on any manual
 *   keypress — the pressed key stays queued and is read next as an
 *   ordinary manual command. Auto-combat stays the player's own toggle,
 *   as in py-exodus.
 *
 * Dungeons (first-person movement) and shrines are not driven yet: entering
 * one returns from `enter` and the caller owns those loops, as in game.ts.
 */

import type { World } from './world.ts';
import type { GameIO, MenuOption } from './io.ts';
import { move, moveDelta, enter, counterWithMerchant, board, exit as leaveCraft, PartyShape, type Entered } from './commands.ts';
import { endTurn, type TurnHooks } from './turn.ts';
import { attackToward, transactToward, unlockToward } from './interact.ts';
import { navFirstStep, navStepAside, terrainOpen } from './navigate.ts';
import { autoSellPlan, autoUpgradePlan } from './shops.ts';
import { levelUpDue } from './player.ts';
import { Location, FOOD_MAX } from './party.ts';
import { MapValue, Shape } from './tiles.ts';

export type JourneyResult = 'arrived' | 'unreachable' | 'stopped' | 'dead';

export interface JourneyOptions {
  maxSteps?: number;
  /** Extra stop signal (e.g. a manual takeover key), checked with the flag between turns. */
  shouldStop?: () => boolean;
  /** Real-time pacing between steps (ms), for a driver the player watches; 0 in tests. */
  paceMs?: number;
}

const keyOf = (x: number, y: number) => `${x},${y}`;
const stopped = (world: World, opts: JourneyOptions) => !world.autoJourney || opts.shouldStop?.() === true;

/**
 * Manual takeover (main.ts): any manual keypress while auto-journey runs
 * clears the flag and tells the page; the driver then stops at its next
 * turn boundary. The pressed key itself usually stays queued for the next
 * manual prompt — subject to the keyboard queue's own staleness window
 * (input.ts drops presses older than 300 ms), so a takeover during a long
 * fight may simply resume manual play at the next prompt. Returns whether
 * it took over.
 */
export function takeOverAutoJourney(world: World): boolean {
  if (!world.autoJourney) return false;
  world.autoJourney = false;
  world.onAutoJourneyChange?.();
  return true;
}

export type AutoJourneySelection = { kind: 'off' } | { kind: 'autoplay' } | { kind: 'town' } | { kind: 'place'; name: string };

/**
 * The destination picker's index arithmetic, pure for testing: entries are
 * Off, Full autoplay, [Town routine here], then the places in order.
 * Cancel (picked < 0) is null: no change.
 */
export function autoJourneySelection(picked: number, inTown: boolean, places: { name: string }[]): AutoJourneySelection | null {
  if (picked < 0) return null;
  if (picked === 0) return { kind: 'off' };
  if (picked === 1) return { kind: 'autoplay' };
  if (inTown && picked === 2) return { kind: 'town' };
  const place = places[picked - (inTown ? 3 : 2)];
  return place ? { kind: 'place', name: place.name } : null;
}

/**
 * Travel from wherever the party stands to the nearest square satisfying
 * `goal` on the current 2D map, one real turn at a time: a `commands.move`
 * step (bump interactions handled as the Game loop handles them: a monster
 * bump attacks, a person/counter/door bump is noted and re-planned around —
 * a door is unlocked if a key is at hand), then the turn's own `endTurn`.
 * Replans every turn through navigate.ts with a tabu of recent squares,
 * sidesteps when a wanderer blocks the way, and passes up to 40 turns when
 * no route or sidestep exists (wind, a crowd) before giving up as
 * 'unreachable'. A step that changes the current map (leaving a town,
 * crossing the whirlpool) ends the leg as 'stopped' for the caller to re-plan.
 */
export async function journeyToGoal(
  world: World,
  io: GameIO,
  goal: (x: number, y: number) => boolean,
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyResult> {
  if (world.combat) return 'stopped';
  const maxSteps = opts.maxSteps ?? 1000;
  const startMapId = world.current.id;
  const recent: string[] = [];
  const blocked = new Set<string>();
  const bumpCounts = new Map<string, number>();
  let bumpGiveUp = false;
  let passes = 0;
  let noProgress = 0;
  let asideRun = 0;
  for (let step = 0; step < maxSteps; step++) {
    if (world.done || stopped(world, opts)) return 'stopped';
    if (world.resurrecting) return 'dead';
    if (world.combat) return 'stopped';
    if (goal(world.x, world.y)) return 'arrived';
    recent.push(keyOf(world.x, world.y));
    if (recent.length > 8) recent.shift();
    const tabu = new Set([...recent.slice(0, -1), ...blocked]);
    const navOpts = { tabu, avoidEdges: world.inTownOrCastle };
    let dirName = navFirstStep(world, goal, navOpts);
    const viaAside = !dirName;
    if (!dirName) dirName = navStepAside(world, navOpts);
    if (!dirName) {
      if (++passes > 40) return 'unreachable';
      await endTurn(world, io, hooks);
      if (opts.paceMs) await io.pause(opts.paceMs);
      if (world.current.id !== startMapId) return 'stopped'; // entered/left a place mid-journey: caller re-plans
      continue;
    }
    passes = 0;
    if (viaAside) {
      if (++asideRun > 12) return 'unreachable';
    } else asideRun = 0;
    const before = { x: world.x, y: world.y };
    const bump = await move(world, io, dirName);
    const delta = moveDelta(dirName);
    const target = { x: world.constrain(before.x + delta.dx), y: world.constrain(before.y + delta.dy) };
    if (bump?.kind === 'monster') {
      io.print('Attack\n');
      await attackToward(world, io, bump.dx, bump.dy, true);
    } else if (bump?.kind === 'door') {
      await unlockToward(world, io, bump.dx, bump.dy);
      const n = (bumpCounts.get(keyOf(target.x, target.y)) ?? 0) + 1;
      bumpCounts.set(keyOf(target.x, target.y), n);
      if (n >= 3) bumpGiveUp = true; // a keyless door will not open by trying again
    } else if (bump) {
      blocked.add(keyOf(target.x, target.y));
      const n = (bumpCounts.get(keyOf(target.x, target.y)) ?? 0) + 1;
      bumpCounts.set(keyOf(target.x, target.y), n);
      if (n >= 3) bumpGiveUp = true;
    }
    if (!bump && world.x === before.x && world.y === before.y) {
      // No step happened: against the wind, or the way is shut. Tabu the square and tack/wait.
      blocked.add(keyOf(target.x, target.y));
      if (++noProgress > 40) return 'unreachable';
    } else noProgress = 0;
    if (world.resurrecting) return 'dead';
    if (world.done || world.party.location === Location.Dungeon) return world.done ? 'stopped' : 'unreachable';
    await endTurn(world, io, hooks);
    if (world.resurrecting) return 'dead';
    if (opts.paceMs) await io.pause(opts.paceMs);
    if (world.current.id !== startMapId) return 'stopped'; // entered/left a place mid-journey: caller re-plans
    if (bumpGiveUp) return 'unreachable';
  }
  return 'unreachable';
}

/** Travel to (dest.x, dest.y): `journeyToGoal` at that one square. */
export async function journeyTo(
  world: World,
  io: GameIO,
  dest: { x: number; y: number },
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyResult> {
  return journeyToGoal(world, io, (x, y) => x === dest.x && y === dest.y, hooks, opts);
}

export interface PlaceSquare {
  id: number;
  name: string;
  x: number;
  y: number;
}

/** Every enterable place's square on Sosaria (misc.locationX/Y), for a destination picker. */
export function journeyPlaces(world: World): PlaceSquare[] {
  const places: PlaceSquare[] = [];
  for (const [id, name] of world.resources.mapNames.entries()) {
    if (id < 400 || id > 418) continue;
    const index = Array.from({ length: 32 }, (_, i) => i).find((i) => (i > 18 ? 403 + i : 400 + i) === id);
    if (index === undefined) continue;
    places.push({ id, name, x: world.resources.misc.locationX[index], y: world.resources.misc.locationY[index] });
  }
  return places;
}

/** A place's square on Sosaria, by a start of its name; null when there is none. */
export function placeSquare(world: World, name: string): PlaceSquare | null {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const q = slug(name);
  return journeyPlaces(world).find((p) => slug(p.name).startsWith(q) || slug(p.name).startsWith('dungeon' + q)) ?? null;
}

export interface JourneyToPlace {
  result: JourneyResult;
  entered: Entered | null;
  place: { id: number; name: string; x: number; y: number } | null;
}

/**
 * Travel to a named place's Sosaria square and Enter it there — towns and
 * castles are entered; a dungeon is reported (`entered: 'dungeon'`) but NOT
 * entered (the party is left standing on its portal square for the caller
 * to enter and drive, autodungeon.ts). From inside a town or castle: if
 * this is that very place, already arrived (entered reports it); otherwise
 * leave by the nearest edge first (the turn that steps out ends the town
 * leg, which journeyTo reports as 'stopped' on the map change), then on.
 */
export async function journeyToPlace(
  world: World,
  io: GameIO,
  name: string,
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyToPlace> {
  const place = placeSquare(world, name);
  if (!place) return { result: 'unreachable', entered: null, place: null };
  if (world.inTownOrCastle) {
    if (world.current.id === place.id) {
      return { result: 'arrived', entered: world.party.location === Location.Town ? 'town' : 'castle', place };
    }
    const edge = world.x <= world.y ? { x: 0, y: world.y } : { x: world.x, y: 0 };
    const exit = await journeyTo(world, io, edge, hooks, opts);
    if (exit === 'arrived') await endTurn(world, io, hooks); // the turn at the edge that takes the party out
    if (!world.onSurface) return { result: exit === 'stopped' && !world.autoJourney ? 'stopped' : exit, entered: null, place };
  }
  let result: JourneyResult;
  if (world.party.shape === PartyShape.Frigate) {
    result = await journeyByShip(world, io, place, hooks, opts);
  } else {
    result = await journeyTo(world, io, place, hooks, opts);
    if (result === 'unreachable') result = await journeyByShip(world, io, place, hooks, opts);
  }
  if (result !== 'arrived') return { result, entered: null, place };
  if (world.getXYVal(world.x, world.y) >> 1 === Shape.Dungeon) return { result, entered: 'dungeon', place };
  return { result, entered: enter(world, io), place };
}

/**
 * Board a frigate: walk to the nearest frigate square on this map and Board
 * it (a horse is dismounted first, where it stands). 'arrived' once aboard.
 */
export async function boardFrigate(world: World, io: GameIO, hooks: TurnHooks, opts: JourneyOptions = {}): Promise<JourneyResult> {
  if (world.party.shape === PartyShape.Frigate) return 'arrived';
  if (world.party.shape === PartyShape.Horse) leaveCraft(world, io);
  if (world.party.shape !== PartyShape.OnFoot) return 'unreachable';
  const r = await journeyToGoal(world, io, (x, y) => world.getXYVal(x, y) === MapValue.Frigate, hooks, opts);
  if (r !== 'arrived') return r;
  board(world, io);
  const shapeNow: number = world.party.shape;
  return shapeNow === PartyShape.Frigate ? 'arrived' : 'unreachable';
}

/**
 * Reach (dest.x, dest.y) by sea: board a frigate, sail to a water square
 * beside the destination, leave the ship there, and walk the last step
 * ashore. The frigate stays behind on the beach square, as a player's would.
 */
export async function journeyByShip(
  world: World,
  io: GameIO,
  dest: { x: number; y: number },
  hooks: TurnHooks,
  opts: JourneyOptions = {},
): Promise<JourneyResult> {
  const boarded = await boardFrigate(world, io, hooks, opts);
  if (boarded !== 'arrived') return boarded;
  const beach = (x: number, y: number) => Math.abs(x - dest.x) + Math.abs(y - dest.y) === 1 && world.getXYVal(x, y) === MapValue.Water;
  const sailed = await journeyToGoal(world, io, beach, hooks, opts);
  if (sailed !== 'arrived') return sailed;
  leaveCraft(world, io);
  if (world.party.shape !== PartyShape.OnFoot) return 'unreachable';
  return journeyTo(world, io, dest, hooks, opts);
}

/**
 * Sail through the whirlpool to the other world (Sosaria to Ambrosia, or
 * home again): board a frigate, sail onto the whirlpool square (it drifts
 * with the idle ticks, and the goal is re-read every turn), and let the
 * turn's own whirlpool hook carry the party over. 'arrived' once the map
 * has changed; the ship is lost in the crossing, as it is for a player.
 */
export async function sailWhirlpool(world: World, io: GameIO, hooks: TurnHooks, opts: JourneyOptions = {}): Promise<JourneyResult> {
  if (!world.onSurface && world.party.location !== Location.Ambrosia) return 'unreachable';
  const startMapId = world.current.id;
  const boarded = await boardFrigate(world, io, hooks, opts);
  if (boarded !== 'arrived') return boarded;
  if (world.getXYVal(world.x, world.y) === MapValue.Whirlpool) await endTurn(world, io, hooks);
  else await journeyToGoal(world, io, (x, y) => world.getXYVal(x, y) === MapValue.Whirlpool, hooks, opts);
  return world.current.id !== startMapId ? 'arrived' : 'unreachable';
}

export interface CounterStand {
  x: number;
  y: number;
  /** Direction from the stand square toward the counter (and the merchant beyond it). */
  dx: number;
  dy: number;
}

/**
 * The square to stand on to Transact with a shop of `shopNumber` (the party's
 * Y & 7 at the counter, shops.ts): two squares before a merchant, with the
 * counter between, found from the monster table and counterWithMerchant.
 */
export function findCounterStand(world: World, shopNumber: number): CounterStand | null {
  const m = world.monsters;
  const size = world.current.size;
  for (let slot = 0; slot < 32; slot++) {
    if (m.type(slot) !== MapValue.Merchant) continue;
    const mx = m.x(slot);
    const my = m.y(slot);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const stand = { x: mx - 2 * dx, y: my - 2 * dy };
      if (stand.x < 0 || stand.y < 0 || stand.x >= size || stand.y >= size) continue;
      if ((stand.y & 0x07) !== shopNumber) continue;
      if (!counterWithMerchant(world, stand.x + dx, stand.y + dy, dx, dy)) continue;
      if (!terrainOpen(world, stand.x, stand.y, false)) continue;
      return { ...stand, dx, dy };
    }
  }
  return null;
}

/** Stand beside a creature of `type` (Lord British), with the direction from the stand toward them. */
export function findPersonBeside(world: World, type: number): (CounterStand & { slot: number }) | null {
  const m = world.monsters;
  const size = world.current.size;
  for (let slot = 0; slot < 32; slot++) {
    if (m.type(slot) !== type) continue;
    const px = m.x(slot);
    const py = m.y(slot);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const stand = { x: px + dx, y: py + dy };
      if (stand.x < 0 || stand.y < 0 || stand.x >= size || stand.y >= size) continue;
      if (m.at(stand.x, stand.y) >= 0) continue;
      if (!terrainOpen(world, stand.x, stand.y, false)) continue;
      return { ...stand, dx: -dx, dy: -dy, slot };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The town routine's policy IO: answers the shops' semantic prompts from
// party state (mode, auto buttons, healer/guild/grocer needs), delegating
// everything else — printing included — to the real IO with its own `this`.
// ---------------------------------------------------------------------------

interface PolicyState {
  shopMode: 'B' | 'S';
  autoPressed: boolean;
  foodTarget: number;
  keysTarget: number;
  torchesTarget: number;
  powdersTarget: number;
  gemsTarget: number;
}

export function healerNeed(world: World): string | null {
  const members = [0, 1, 2, 3].filter((m) => world.party.memberSlot(m) >= 0);
  if (members.some((m) => world.member(m).status === 'A')) return '4'; // Recalling
  if (members.some((m) => world.member(m).status === 'D')) return '3'; // Resurrection
  if (members.some((m) => world.member(m).status === 'P')) return '1'; // Curing
  if (members.some((m) => world.memberAlive(m) && world.member(m).hitPoints * 2 < world.member(m).maxHitPoints)) return '2'; // Healing
  return null;
}

const HEALER_COST: Record<string, number> = { '1': 100, '2': 200, '3': 500, '4': 900 };

function guildChoice(world: World, state: PolicyState): string {
  if (world.party.keys < state.keysTarget && world.party.gold >= 50) return 'K';
  if (world.party.torches < state.torchesTarget && world.party.gold >= 30) return 'T';
  if (world.party.powders < state.powdersTarget && world.party.gold >= 90) return 'P';
  if (world.party.gems < state.gemsTarget && world.party.gold >= 75) return 'G';
  return 'N';
}

export function grocerAmount(world: World, target: number): number {
  const want = Math.max(0, target - world.party.food);
  return Math.max(0, Math.min(want, world.party.gold, FOOD_MAX - world.party.food));
}

function policyIo(world: World, io: GameIO, state: PolicyState): GameIO {
  const policy = Object.create(io) as Record<string, unknown>;
  const firstLiving = () => [0, 1, 2, 3].find((m) => world.memberAlive(m)) ?? 0;
  Object.assign(policy, {
    print: (t: string) => io.print(t),
    printMessage: (n: number) => io.printMessage(n),
    prompt: () => io.prompt(),
    music: (t: number) => io.music(t),
    fadeMusic: (s: number) => io.fadeMusic(s),
    sound: (n: string) => io.sound(n),
    redrawMap: () => io.redrawMap(),
    flashTiles: () => io.flashTiles(),
    flashMember: (m: number) => io.flashMember(m),
    flashMembers: (ms: number[]) => io.flashMembers(ms),
    highlightMember: (m: number, on: boolean) => io.highlightMember(m, on),
    updateStats: (f?: boolean) => io.updateStats(f),
    showWind: () => io.showWind(),
    showMoons: () => io.showMoons(),
    clearTiles: () => io.clearTiles(),
    showImage: (n: string) => io.showImage(n),
    pause: (ms: number) => io.pause(ms),
    waitKey: () => io.waitKey(),
    waitKeyOrTimeout: (ms: number) => io.waitKeyOrTimeout(ms),
    flushKeys: () => io.flushKeys(),
    queueKeys: (keys: string[]) => io.queueKeys(keys),
    showsMenus: io.showsMenus,
    lastSource: io.lastSource,
    chooseMember: async (only?: number[], preferred?: number) => (only?.length ? only[0] + 1 : (preferred ?? firstLiving()) + 1),
    chooseOption: async (options: MenuOption[], echo: 'none' | 'key' | 'line', place?: Parameters<GameIO['chooseOption']>[2]) => {
      const keys = options.map((o) => o.key);
      if (keys.includes('B') && keys.includes('S') && options.some((o) => o.label === 'Buy')) return state.shopMode;
      if (options.some((o) => o.label.startsWith('Curing'))) return healerNeed(world) ?? '0';
      if (options.some((o) => /^(Keys|Torches|Powders|Gems) \(/.test(o.label))) return guildChoice(world, state);
      if (keys.includes('Y') && keys.includes('N')) return 'Y';
      return io.chooseOption(options, echo, place);
    },
    chooseListed: async (options: MenuOption[], echo: 'none' | 'key' | 'line', title: string) => {
      if ((title === 'Buy' || title === 'Sell') && !state.autoPressed) {
        state.autoPressed = true;
        return '!';
      }
      if (title === 'Buy' || title === 'Sell') return ' ';
      return io.chooseListed(options, echo, title);
    },
    inputText: async (maxChars: number, numbersOnly: boolean, words?: string[]) =>
      numbersOnly ? String(grocerAmount(world, state.foodTarget)) : io.inputText(maxChars, numbersOnly, words),
  });
  return policy as unknown as GameIO;
}

export interface TownRoutineOptions extends JourneyOptions {
  /** Rations to top the party's food up to at the grocer. */
  foodTarget?: number;
  keysTarget?: number;
  torchesTarget?: number;
  /** Powders/gems are bought only to an explicit target; keys and torches are the routine's defaults. */
  powdersTarget?: number;
  gemsTarget?: number;
}

export interface TownRoutineResult {
  actions: string[];
  stopped: boolean;
}

/**
 * The town routine, from wherever the party stands in a town or castle:
 * sell spare gear, mend at the healer, stock keys/torches/powders/gems at
 * the guild, fill food at the grocer, auto-upgrade equipment, and take
 * level-ups from Lord British. Every stage re-derives its needs from the
 * live party (so a manual run that already shopped makes it a no-op), and
 * the stop flag is honoured between stages and between journeys. Returns
 * what it did, in words.
 */
export async function townRoutine(world: World, io: GameIO, hooks: TurnHooks, opts: TownRoutineOptions = {}): Promise<TownRoutineResult> {
  const result: TownRoutineResult = { actions: [], stopped: false };
  if (world.combat || !world.inTownOrCastle) return { actions: result.actions, stopped: true };
  const state: PolicyState = {
    shopMode: 'B',
    autoPressed: false,
    foodTarget: opts.foodTarget ?? 100,
    keysTarget: opts.keysTarget ?? 5,
    torchesTarget: opts.torchesTarget ?? 10,
    powdersTarget: opts.powdersTarget ?? 0,
    gemsTarget: opts.gemsTarget ?? 0,
  };
  const policy = policyIo(world, io, state);
  const isStopped = () => stopped(world, opts);

  const visitShop = async (shopNumber: number, mode: 'B' | 'S', label: string): Promise<boolean> => {
    if (isStopped()) {
      result.stopped = true;
      return false;
    }
    const stand = findCounterStand(world, shopNumber);
    if (!stand) {
      result.actions.push(`${label}: no counter found`);
      return false;
    }
    const arrived = await journeyTo(world, io, stand, hooks, opts);
    if (arrived !== 'arrived') {
      result.actions.push(`${label}: could not reach the counter (${arrived})`);
      if (arrived === 'stopped') result.stopped = true;
      return false;
    }
    state.shopMode = mode;
    state.autoPressed = false;
    await transactToward(world, policy, stand.dx, stand.dy);
    result.actions.push(label);
    return true;
  };

  // Sell spares first, in both equipment shops: gold for the rest.
  if (autoSellPlan(world, true).length) await visitShop(3, 'S', 'sold spare weapons');
  if (!result.stopped && autoSellPlan(world, false).length) await visitShop(4, 'S', 'sold spare armour');

  // The healer, while anyone needs curing, healing, resurrecting or recalling and the gold lasts.
  for (let attempt = 0; attempt < 8 && !result.stopped; attempt++) {
    const need = healerNeed(world);
    if (!need || world.party.gold < HEALER_COST[need]) break;
    const goldBefore = world.party.gold;
    if (!(await visitShop(2, 'B', 'healer'))) break;
    if (world.party.gold === goldBefore && healerNeed(world) === need) break;
  }

  // Guild supplies, then food.
  if (
    !result.stopped &&
    (world.party.keys < state.keysTarget ||
      world.party.torches < state.torchesTarget ||
      world.party.powders < state.powdersTarget ||
      world.party.gems < state.gemsTarget)
  ) {
    await visitShop(5, 'B', 'guild supplies');
  }
  if (!result.stopped && grocerAmount(world, state.foodTarget) > 0) await visitShop(1, 'B', 'bought food');

  // Auto-upgrade equipment, weapons then armour.
  if (!result.stopped && autoUpgradePlan(world, true).length) await visitShop(3, 'B', 'auto-upgraded weapons');
  if (!result.stopped && autoUpgradePlan(world, false).length) await visitShop(4, 'B', 'auto-upgraded armour');

  // Lord British's level-ups, one audience per member due.
  const lbSlot = Array.from({ length: 32 }, (_, i) => i).find((i) => world.monsters.type(i) === MapValue.LordBritish);
  if (!result.stopped && lbSlot !== undefined) {
    for (let audience = 0; audience < 24; audience++) {
      const due = [0, 1, 2, 3].filter((m) => world.memberAlive(m) && levelUpDue(world.member(m)));
      if (!due.length || isStopped()) {
        if (isStopped()) result.stopped = true;
        break;
      }
      const stand = findPersonBeside(world, MapValue.LordBritish);
      if (!stand) break;
      const arrived = await journeyTo(world, io, stand, hooks, opts);
      if (arrived !== 'arrived') {
        if (arrived === 'stopped') result.stopped = true;
        break;
      }
      const before = due.length;
      await transactToward(world, policy, stand.dx, stand.dy);
      const after = [0, 1, 2, 3].filter((m) => world.memberAlive(m) && levelUpDue(world.member(m))).length;
      if (after < before) result.actions.push('Lord British: level raised');
      else break;
    }
  }
  if (isStopped()) result.stopped = true;
  return result;
}
