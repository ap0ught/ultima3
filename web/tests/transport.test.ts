// Wind sailing rules (commands.validTrans / move aboard a frigate) and the
// roaming whirlpool's drift (turn.whirlpoolTick): the whirlpool moves on idle
// ticks while the player thinks, so its motion is tested at the tick, with
// the course roll controlled — the journey that chases it is in
// autojourney.test.ts.
import { describe, expect, it } from 'vitest';
import { newWorld, FakeIO } from './helpers.ts';
import { move, validTrans, PartyShape } from '../src/game/commands.ts';
import { whirlpoolTick, endTurn, type TurnHooks } from '../src/game/turn.ts';
import { MapValue } from '../src/game/tiles.ts';
import { Location } from '../src/game/party.ts';
import type { World } from '../src/game/world.ts';

describe('the wind actually blows', () => {
  it('endTurn rolls a new wind direction when the timer expires (doWind is called)', async () => {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Grass);
    world.monsters.bytes.fill(0);
    world.windDirection = 0;
    world.windTimer = 0;
    const io = new FakeIO(world.resources);
    const hooks: TurnHooks = {
      attack: async () => {},
      bombTrap: async () => {},
      showBall: async () => {},
      goWhirlpool: async () => {},
      dungeonTurn: async () => {},
      save: () => true,
    };
    await endTurn(world, io, hooks);
    expect(world.windTimer).toBe(32);
    expect(world.windDirection).not.toBe(0);
  });
});

describe('sailing into the wind', () => {
  /** A frigate at (10,10) on open water, wind enabled blowing east (2) unless told otherwise. */
  function frigate(windDirection = 2, windEnabled = true): { world: World; io: FakeIO } {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Water);
    world.monsters.bytes.fill(0);
    world.x = 10;
    world.y = 10;
    world.party.shape = PartyShape.Frigate;
    world.windEnabled = windEnabled;
    world.windDirection = windDirection;
    world.party.location = Location.Sosaria;
    return { world, io: new FakeIO(world.resources) };
  }

  it('validTrans blocks only the into-the-wind compass, and only aboard with wind on', () => {
    const { world } = frigate(2); // east wind
    expect(validTrans(world, 2)).toBe(false); // east, into it
    expect(validTrans(world, 1)).toBe(true); // north
    expect(validTrans(world, 3)).toBe(true); // south
    expect(validTrans(world, 4)).toBe(true); // west, with it
    world.windDirection = 0; // calm
    expect(validTrans(world, 2)).toBe(true);
    world.windDirection = 2;
    world.windEnabled = false; // wind simulated off: never blocked
    expect(validTrans(world, 2)).toBe(true);
    world.windEnabled = true;
    world.party.shape = PartyShape.OnFoot; // ashore, the wind does not govern walking
    expect(validTrans(world, 2)).toBe(true);
  });

  it('the wind no longer matters once Exodus is destroyed', () => {
    const { world } = frigate(2);
    world.party.bytes[15] = 1; // Exodus destroyed (Party[16])
    expect(validTrans(world, 2)).toBe(true);
  });

  it('a frigate sails north and west in an east wind, but a move east stays put', async () => {
    const { world, io } = frigate(2);
    await move(world, io, 'east');
    expect([world.x, world.y]).toEqual([10, 10]); // refused: still where she was
    await move(world, io, 'north');
    expect([world.x, world.y]).toEqual([10, 9]);
    await move(world, io, 'west');
    expect([world.x, world.y]).toEqual([9, 9]);
  });

  it('a diagonal step with a windward compass component is refused whole', async () => {
    const { world, io } = frigate(2); // east wind: the north-east step carries an east component
    world.setDiagonalMoves(true);
    await move(world, io, 'northeast');
    expect([world.x, world.y]).toEqual([10, 10]);
    await move(world, io, 'southwest'); // south component only, against a west... no: compass [3,4], east wind is 2
    expect([world.x, world.y]).toEqual([9, 11]);
  });

  it('in a calm the same eastward move sails', async () => {
    const { world, io } = frigate(0);
    await move(world, io, 'east');
    expect([world.x, world.y]).toEqual([11, 10]);
  });
});

describe('the whirlpool on the move', () => {
  /** Open water, the party far away at (40,40), the whirlpool at (10,10) heading east. */
  function sea(): { world: World; io: FakeIO; hooks: TurnHooks; swallowed: () => number } {
    const world = newWorld(5);
    world.current.tiles.fill(MapValue.Water);
    world.monsters.bytes.fill(0);
    world.x = 40;
    world.y = 40;
    world.party.location = Location.Sosaria;
    world.whirlpool = { x: 10, y: 10, dx: 1, dy: 0 };
    world.whirlpoolTimer = 4; // acts every fourth tick
    world.putXYVal(MapValue.Whirlpool, 10, 10);
    let swallowed = 0;
    const hooks: TurnHooks = {
      attack: async () => {},
      bombTrap: async () => {},
      showBall: async () => {},
      goWhirlpool: async () => {
        swallowed++;
      },
      dungeonTurn: async () => {},
    };
    return { world, io: new FakeIO(world.resources), hooks, swallowed: () => swallowed };
  }

  /** Advance the timer to the next acting tick (the ticks in between pass turns). */
  async function act(world: World, io: FakeIO, hooks: TurnHooks): Promise<void> {
    world.whirlpoolTimer = 1;
    await whirlpoolTick(world, io, hooks);
  }

  it('waits out its timer, then drifts one square, leaving water where it was', async () => {
    const { world, io, hooks } = sea();
    world.rng.range = () => 1; // never the new-course roll (0): it drifts on its course
    await whirlpoolTick(world, io, hooks); // timer 4 -> 3: nothing yet
    expect(world.whirlpool).toMatchObject({ x: 10, y: 10 });
    await act(world, io, hooks);
    expect(world.whirlpool).toMatchObject({ x: 11, y: 10 });
    expect(world.getXYVal(11, 10)).toBe(MapValue.Whirlpool);
    expect(world.getXYVal(10, 10)).toBe(MapValue.Water);
    expect(world.whirlpoolTimer).toBe(4); // re-armed
  });

  it('takes a new course when the water ahead runs out (land), and stays put that tick', async () => {
    const { world, io, hooks } = sea();
    world.putXYVal(MapValue.Grass, 11, 10); // land directly ahead
    const rolls = [1, 4]; // drift branch first, then the new course: dir 4 = (0,-1), due north
    world.rng.range = () => rolls.shift() ?? 1;
    await act(world, io, hooks);
    expect(world.whirlpool).toMatchObject({ x: 10, y: 10, dx: 0, dy: -1 });
    expect(world.getXYVal(10, 10)).toBe(MapValue.Whirlpool); // still shown where it waits
    expect(world.getXYVal(11, 10)).toBe(MapValue.Grass); // the land untouched
  });

  it('sinks a frigate it drifts onto, and tells of it — the party elsewhere is not swallowed', async () => {
    const { world, io, hooks, swallowed } = sea();
    world.rng.range = () => 1;
    world.putXYVal(MapValue.Frigate, 11, 10);
    await act(world, io, hooks);
    expect(world.whirlpool).toMatchObject({ x: 11, y: 10 });
    expect(world.getXYVal(11, 10)).toBe(MapValue.Whirlpool); // the ship's square taken
    expect(world.getXYVal(10, 10)).toBe(MapValue.Water);
    expect(io.output).toContain('destroyed');
    expect(swallowed()).toBe(0);
  });

  it('swallows the party when the ship it sinks is theirs', async () => {
    const { world, io, hooks, swallowed } = sea();
    world.rng.range = () => 1;
    world.putXYVal(MapValue.Frigate, 11, 10);
    world.x = 11;
    world.y = 10;
    world.party.shape = PartyShape.Frigate; // aboard her, at sea
    await act(world, io, hooks);
    expect(swallowed()).toBe(1);
  });

  it('swallows the party on foot when it drifts onto their square', async () => {
    const { world, io, hooks, swallowed } = sea();
    world.rng.range = () => 1;
    world.x = 11;
    world.y = 10; // standing on the water square ahead of the whirlpool
    await act(world, io, hooks);
    expect(world.whirlpool).toMatchObject({ x: 11, y: 10 });
    expect(swallowed()).toBe(1);
  });
});
