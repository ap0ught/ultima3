// Chained multi-leg scenarios from the showcase saves (showcase/01..09):
// real parties at real sights, driven leg-to-leg with resource carry-over
// asserted between legs. Production bugs found here are fixed in their own
// slices; these tests pin the chains.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newWorld, FakeIO, makeHooks } from './helpers.ts';
import { parseExport, restore } from '../src/game/save.ts';
import { digExotics, ambrosiaLeg, evocareSerpent, insertExodusCards, prepareAtTown } from '../src/game/autoplay.ts';
import { journeyToPlace, journeyByShip, boardFrigate, takeOverAutoJourney } from '../src/game/autojourney.ts';
import { enter, PartyShape } from '../src/game/commands.ts';
import { exitToSurface, type TurnHooks } from '../src/game/turn.ts';
import { Location } from '../src/game/party.ts';
import { MapValue } from '../src/game/tiles.ts';
import { MapId } from '../src/data/resources.ts';
import type { World } from '../src/game/world.ts';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'showcase');

/** Game-faithful whirlpool crossing (game.ts goWhirlpool without music/pauses). */
function goWhirlpool(world: World): () => Promise<void> {
  return async () => {
    if (world.onSurface) {
      world.party.surfaceX = world.x;
      world.party.surfaceY = world.y;
      world.putXYVal(MapValue.Water, world.x, world.y);
      world.whirlpool.x = 2;
      world.whirlpool.y = 0x3e;
      world.party.shape = PartyShape.Frigate;
      world.enterMap(MapId.Ambrosia);
      world.party.shape = PartyShape.OnFoot;
      world.x = 32;
      world.y = 54;
      world.party.location = Location.Ambrosia;
      world.journal.ambrosia = true;
    } else if (world.party.location === Location.Ambrosia) {
      world.returnToSurface();
      world.x = world.party.surfaceX;
      world.y = world.party.surfaceY;
      world.party.location = Location.Sosaria;
      world.party.shape = PartyShape.Frigate;
    }
  };
}

function importShowcase(file: string): { world: World; io: FakeIO; hooks: TurnHooks } {
  const world = newWorld(1234);
  const { save } = parseExport(readFileSync(join(DIR, file), 'utf8'));
  if (!restore(world, save)) throw new Error(`restore failed for ${file}`);
  world.autoJourney = true;
  world.autoCombat = true;
  const io = new FakeIO(world.resources);
  const hooks = makeHooks(world, io, { goWhirlpool: goWhirlpool(world) });
  return { world, io, hooks };
}

const policyState = () => ({
  word: '',
  dirKey: '',
  cardLetter: '',
  memberOverride: null,
  shrine: false,
  shrineBudget: 1800,
  ambrosiaCardsSeen: 0,
  ambrosiaNoProgress: 0,
  ambrosiaStatNeedSeen: -1,
});
const alive = (w: World) => [0, 1, 2, 3].filter((m) => w.memberAlive(m));

describe('chained scenarios from showcase saves', () => {
  it('05-frigate: digs both exotic sites, then prepares with sane resources', async () => {
    const { world, io, hooks } = importShowcase('05-frigate.json');
    expect(world.party.shape).toBe(PartyShape.Frigate);
    expect(await digExotics(world, io, hooks, {}, policyState())).toBe('ok');
    expect(world.party.gear(true, 15)).toBeGreaterThanOrEqual(alive(world).length);
    expect(world.party.gear(false, 7)).toBeGreaterThanOrEqual(alive(world).length);
    const goldBefore = world.party.gold;
    expect(await prepareAtTown(world, io, hooks, {})).toBe('ok');
    expect(world.party.food).toBeGreaterThan(0);
    expect(world.party.gold).toBeGreaterThanOrEqual(0);
    expect(world.party.gold).toBeLessThanOrEqual(goldBefore + 5000);
    expect(alive(world).length).toBe(4);
    expect(world.member(0).marks & 0x80).not.toBe(0); // Kings mark carried through
  }, 300000);

  // Ambrosia hardening (step 1): capture is component-gated (wrong-lake
  // pirates/frigates refused), the shrine tour is nearest-neighbour by foot
  // distance with foot-first attempts, and journeyByShip hops disconnected
  // lakes via intermediate beaches — the north-lake pirate's old shore
  // freeze no longer strands the tour, because the party walks to the
  // north lake's east beach and waits where greedy heading sails in.
  it('07-whirlpool: crosses to Ambrosia, searches all cards, sails home alive', async () => {
    const { world, io, hooks } = importShowcase('07-whirlpool.json');
    // Planner rhythm (runAutoplay): one shrine per whirlpool entry, town
    // prepare between entries, hurt re-prepares and retries — a single-entry
    // tour bled this party to death across four shrine roads (measured).
    const state = policyState();
    const cardsOf = () =>
      [0, 1, 2, 3].reduce((bits, i) => bits | (alive(world).some((m) => (world.member(m).marks & (1 << i)) !== 0) ? 1 << i : 0), 0);
    let shrineSpend = 0;
    let entries = 0;
    let hurtStreak = 0;
    for (let entry = 0; entry < 12 && cardsOf() !== 0x0f; entry++) {
      entries++;
      const goldBeforeEntry = world.party.gold;
      const leg = await ambrosiaLeg(world, io, hooks, {}, state);
      shrineSpend += goldBeforeEntry - world.party.gold;
      if (leg === 'hurt') {
        expect(++hurtStreak).toBeLessThanOrEqual(4);
        expect(await prepareAtTown(world, io, hooks, {})).toBe('ok');
        continue;
      }
      hurtStreak = 0;
      expect(leg).toBe('ok');
      if (cardsOf() === 0x0f) break;
      expect(await prepareAtTown(world, io, hooks, {})).toBe('ok');
    }
    expect(world.party.location).toBe(Location.Sosaria);
    expect(alive(world).length).toBe(4);
    expect(cardsOf()).toBe(0x0f);
    // Shrine spends bounded per entry: the 1800 budget resets at each
    // whirlpool entry (ambrosiaLeg), so the cumulative bound is 1800 x entries
    // (net of chest loot during the legs; town healing is prepare's business).
    expect(shrineSpend).toBeLessThanOrEqual(1800 * Math.max(1, entries));
    expect(state.shrineBudget).toBeGreaterThanOrEqual(0);
    expect(world.party.food).toBeGreaterThan(0);
  }, 300000);

  it('08-serpent: EVOCARE aboard, sail to Exodus, INSERT x4 destroys it', async () => {
    const { world, io, hooks } = importShowcase('08-serpent.json');
    expect(await evocareSerpent(world, io, hooks, {}, policyState())).toBe('ok');
    expect(world.journal.serpentParted).toBe(true);
    const out = await journeyToPlace(world, io, 'exodus', hooks, {});
    expect(out.result).toBe('arrived');
    expect(out.entered).toBe('castle');
    expect(await insertExodusCards(world, io, hooks, {}, policyState())).toBe('ok');
    expect(world.party.exodusDestroyed).toBe(true);
  }, 300000);

  it('interrupted chain: takeover while armed does not cancel; mid-run takeover stops, resume continues', async () => {
    const { world, io, hooks } = importShowcase('05-frigate.json');
    world.autoJourneyDestination = { kind: 'town' };
    expect(takeOverAutoJourney(world)).toBe(false); // armed in menu: not a takeover
    expect(world.autoJourney).toBe(true);
    world.autoJourneyRunning = true;
    expect(takeOverAutoJourney(world)).toBe(true); // genuinely running: takeover lands
    expect(world.autoJourney).toBe(false);
    world.autoJourney = true; // resume: the dig leg still completes from here
    world.autoJourneyRunning = false;
    expect(await digExotics(world, io, hooks, {}, policyState())).toBe('ok');
    expect(world.party.gear(true, 15)).toBeGreaterThanOrEqual(1);
  }, 300000);

  it('death mid-dungeon: town healer resurrects, next leg continues', async () => {
    const { world, io, hooks } = importShowcase('04-perinian-depths.json');
    expect(enter(world, io)).toBe('dungeon');
    world.member(1).status = 'D';
    world.member(1).hitPoints = 0;
    exitToSurface(world, io, hooks);
    expect(world.party.location).toBe(Location.Sosaria);
    const goldBefore = world.party.gold;
    expect(await prepareAtTown(world, io, hooks, {})).toBe('ok');
    expect(world.memberAlive(1)).toBe(true);
    expect(world.party.gold).toBeLessThan(goldBefore); // resurrection paid
    expect(alive(world).length).toBe(4);
  }, 300000);

  it('ship lost on the coast: pirate recapture then sail ashore', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Water);
    const rect = (x0: number, x1: number, y0: number, y1: number) => {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) world.current.tiles[y * world.current.size + x] = MapValue.Grass;
    };
    rect(2, 6, 10, 10);
    rect(18, 22, 10, 10);
    world.monsters.bytes.fill(0);
    world.windEnabled = false;
    world.x = 3;
    world.y = 10;
    for (let m = 0; m < 4; m++) {
      const p = world.member(m);
      p.bytes[28] = 1;
      p.bytes[29] = 0x90; // 400 max HP: ship help sends a pirate past 150
      p.hitPoints = 400;
      p.bytes[48] = 6;
      p.bytes[40] = 4;
      p.status = 'G';
    }
    world.autoJourney = true;
    world.autoCombat = true;
    const io = new FakeIO(world.resources);
    const hooks = makeHooks(world, io);
    expect(await boardFrigate(world, io, hooks)).toBe('arrived'); // captured home
    expect(world.party.shape).toBe(PartyShape.Frigate);
    expect(await journeyByShip(world, io, { x: 20, y: 10 }, hooks)).toBe('arrived');
    expect([world.x, world.y]).toEqual([20, 10]);
    expect(alive(world).length).toBe(4);
  });
});
