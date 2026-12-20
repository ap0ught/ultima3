/**
 * navigate.ts
 *
 * NPC-aware navigation over the current 2D map (surface, Ambrosia and the
 * towns/castles), for the pilot bot (tools/pilot/bot.js, through the
 * window.u3 hook) and for the autoplay driver (autojourney.ts). Dungeons are first
 * person and out of scope here, as they are for the pilot.
 *
 * The problem it solves is townsfolk: they wander stochastically while you
 * walk, so a shortest path computed once is wrong a turn later, a
 * wanderer in the only doorway makes "no path" flicker, and stepping
 * blindly at a moving target (or at the square a wanderer is standing on)
 * either bumps into people or oscillates between two squares. So:
 *
 * - Creatures are classified fixed or movable. Stationary townsfolk
 *   (merchants behind counters, the King) never move: hard obstacles to
 *   route around. Wanderers, followers and (on the surface) every roaming
 *   creature move each turn: their squares are blocked for now, and every
 *   square one could step onto next turn is marked *danger*.
 * - Search is Dijkstra, not breadth-first: danger squares and tabu
 *   squares (recently visited, passed in by the caller) cost extra, so the
 *   path prefers a clear detour over brushing past/feeding a wanderer,
 *   and revisiting a square in an oscillation loop is discouraged without
 *   being forbidden (a corridor may still need it).
 * - Replan every step: callers re-ask after each turn the NPCs have moved.
 * - No path: `navStepAside` yields to a neighbouring square outside the
 *   danger set, letting the wanderer pass, instead of the caller merely
 *   passing its own turn in the doorway.
 */

import type { World } from './world.ts';
import { MapValue } from './tiles.ts';
import { Behaviour } from './monsterTable.ts';
import { PartyShape } from './commands.ts';
import { Location } from './party.ts';

export type NavDir = 'north' | 'south' | 'east' | 'west';

const DIRS: { dir: NavDir; dx: number; dy: number }[] = [
  { dir: 'north', dx: 0, dy: -1 },
  { dir: 'south', dx: 0, dy: 1 },
  { dir: 'east', dx: 1, dy: 0 },
  { dir: 'west', dx: -1, dy: 0 },
];

/** Cost of stepping onto a square a movable NPC could reach next turn, and of a tabu (recently visited) square. */
const DANGER_COST = 4;
const TABU_COST = 4;
/** Cost of entering a goal square someone is standing on (arriving there bumps them): a last resort, not a route. */
const OCCUPIED_GOAL_COST = 6;

const keyOf = (x: number, y: number) => `${x},${y}`;

/**
 * Whether the creature in `slot` moves on its own. Only real creatures count
 * (map value at least Serpent, as in commands.ts move()): the table also
 * holds horses, frigates and chests, which are walked onto like terrain.
 * On Sosaria every roaming creature heads for the party (monsters.ts);
 * elsewhere the behaviour bits decide (Stationary never moves).
 */
export function isMovableNpc(world: World, slot: number): boolean {
  const m = world.monsters;
  if (m.type(slot) < MapValue.Serpent) return false;
  if (world.party.location === Location.Sosaria) return true;
  return m.behaviour(slot) !== Behaviour.Stationary;
}

export interface NavBlockers {
  /** Squares a fixed creature stands on: never enterable (unless the goal itself). */
  fixed: Set<string>;
  /** Squares a movable creature stands on right now. */
  movable: Set<string>;
  /** Squares a movable creature could step onto next turn (its own square and neighbours). */
  danger: Set<string>;
  /**
   * Per-square step cost over the danger area. Off Sosaria: flat DANGER_COST
   * on the ring-1 squares (townsfolk behaviour unchanged). On Sosaria (every
   * roaming creature homes on the party): threat-weighted by monster shape
   * (experience table + shooter bonus), ring-1 full weight plus a
   * half-weight Chebyshev ring-2 (tuned weights — full weights measured
   * evasion loops in the synthetic open-field dig scene).
   */
  dangerCosts: Map<string, number>;
}

/** Threat weight of one movable creature's danger ring on Sosaria. */
function dangerWeight(world: World, slot: number): number {
  const type = world.monsters.type(slot);
  const exp = world.resources.misc.experience[(type >> 2) & 0x0f] ?? 0;
  let w = DANGER_COST + exp;
  if (type === MapValue.Pirate || type === MapValue.Dragon) w += 4; // fireball shooters threaten from range
  if (type === MapValue.Pirate) {
    // Weak parties (no member past 150 maxHP, the pirateDue threshold) cannot
    // afford Pirate fireball contact on Sosaria; seeds 8/19 died undergeared.
    // Strong parties keep the tuned base weight to avoid starving grind XP.
    const strong = world.members().some((p) => p.maxHitPoints > 150);
    if (!strong) w += 8;
  }
  return w;
}

/** Classify every creature on the current map. Squares are `"x,y"` keys, wrap-normalized on Sosaria. */
export function navBlockers(world: World): NavBlockers {
  const { size } = world.current;
  const wraps = world.party.location === Location.Sosaria;
  const norm = (v: number) => (wraps ? ((v % size) + size) % size : v);
  const fixed = new Set<string>();
  const movable = new Set<string>();
  const danger = new Set<string>();
  const dangerCosts = new Map<string, number>();
  const raise = (k: string, cost: number): void => {
    if (cost > (dangerCosts.get(k) ?? 0)) dangerCosts.set(k, cost);
  };
  const m = world.monsters;
  for (let slot = 0; slot < 32; slot++) {
    if (m.type(slot) < MapValue.Serpent) continue;
    const x = norm(m.x(slot));
    const y = norm(m.y(slot));
    if (isMovableNpc(world, slot)) {
      movable.add(keyOf(x, y));
      const weight = wraps ? dangerWeight(world, slot) : DANGER_COST;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = norm(x + dx);
          const ny = norm(y + dy);
          if (!wraps && (nx < 0 || ny < 0 || nx >= size || ny >= size)) continue;
          const k = keyOf(nx, ny);
          danger.add(k);
          raise(k, weight);
        }
      }
      if (wraps) {
        // Half-weight ring-2 (pre-contact: a 1-square ring mostly delays
        // contact by one turn against hunters). Tuned weights only — the
        // first full-weight ring-2 measured evasion loops in the synthetic
        // open-field dig scene (979 steps on a 55-step leg); real terrain
        // constrains evasion enough in the canonical batch (0 stalled).
        const ring2 = Math.ceil(weight / 2);
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
            raise(keyOf(norm(x + dx), norm(y + dy)), ring2);
          }
        }
        // Firing rays: Pirate/Dragon shooters fire up to 3 squares along
        // the 8 headings outside combat (monsters.ts shoot), out of melee
        // reach from the water — band1-4 canonical deaths are all such
        // volleys (18 Pirate/fireball, inCombatMonsterShape null). The
        // rings above reach only Chebyshev 2; give the lanes full weight
        // so coastal paths price the line of fire, not just adjacency.
        if (m.type(slot) === MapValue.Pirate || m.type(slot) === MapValue.Dragon) {
          for (const [rdx, rdy] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
            [1, 1],
            [1, -1],
            [-1, 1],
            [-1, -1],
          ] as const) {
            for (let d = 1; d <= 3; d++) {
              const k = keyOf(norm(x + rdx * d), norm(y + rdy * d));
              danger.add(k);
              raise(k, weight);
            }
          }
        }
      }
    } else {
      fixed.add(keyOf(x, y));
    }
  }
  return { fixed, movable, danger, dangerCosts };
}

/**
 * May the party stand on (x, y)? The pilot's rule, which is validDir's:
 * aboard a frigate only water; a moongate (it would whisk the party away)
 * only as the destination; a locked door is standable-by-unlocking (the
 * journey bump-unlocks it); a shrine is standable; lava,
 * forcefields, mountains and water are not (their map values are at or
 * past Whirlpool, or named here).
 */
export function terrainOpen(world: World, x: number, y: number, isGoal: boolean, allowMovable = false): boolean {
  let v = world.getXYVal(x, y);
  // When the routing policy permits bumping a movable occupant (noFight, towns,
  // ships, explicit allowMovable), judge the square by the terrain underneath
  // it: the creature's display tile is not the floor or water the party enters.
  const movableDefault = world.cheats.noFight && !world.inTownOrCastle;
  // A goal square may be occupied even when the policy is not marked
  // allowMovable (navPath's own occupied-goal exception): judge it by the
  // floor under the creature too, or the default API contract rejects it.
  if (allowMovable || movableDefault || isGoal) {
    const slot = world.monsters.at(x, y);
    if (slot >= 0 && isMovableNpc(world, slot)) v = world.monsters.tileUnder(slot);
  }
  if (world.party.shape === PartyShape.Frigate)
    return v === MapValue.Water || v === MapValue.Frigate || (isGoal && v === MapValue.Whirlpool);
  if (v === MapValue.MoonGate) return isGoal;
  // A locked door is routable: stepping into it bump-unlocks (journeyToGoal),
  // and a keyless party gives up there by the bump bound instead.
  if (v === MapValue.LetterI) return true;
  if (v === MapValue.Shrine) return true;
  // Lava and forcefields are walkable exactly when every living member bears
  // the protecting mark (validDir in commands.ts): Exodus' castle moats and
  // panels are reachable no other way. Unmarked parties route around them.
  if (v === MapValue.Lava)
    return [0, 1, 2, 3].every((m) => world.party.memberSlot(m) < 0 || !world.memberAlive(m) || (world.member(m).marks & 0x20) !== 0);
  if (v === MapValue.ForceField)
    return [0, 1, 2, 3].every((m) => world.party.memberSlot(m) < 0 || !world.memberAlive(m) || (world.member(m).marks & 0x10) !== 0);
  return v < MapValue.Whirlpool && v !== MapValue.Water && v !== MapValue.Mountains;
}

export interface NavOptions {
  /** Squares (``"x,y"``) visited recently: entering one costs extra, breaking oscillation loops without forbidding corridors. */
  tabu?: ReadonlySet<string>;
  /**
   * Inside a town or castle, do not route through edge squares (x=0 or y=0):
   * ending a turn there exits the town. The edge itself remains available
   * as a goal (leaving), which is the one legitimate reason to stand there.
   */
  avoidEdges?: boolean;
  /**
   * Treat movable NPCs/monsters as traversable (a bump handles them) instead of
   * hard walls. Default: only in noFight surface mode (where contact removes the
   * monster). Aboard a ship on Sosaria, routing through pirates is required to
   * avoid deadlocking on narrow sea lanes.
   */
  allowMovable?: boolean;
  /**
   * Ignore movable-NPC danger costs in path scoring. In towns/castles danger
   * is only "a wanderer might step here" (bump=talk, harmless) and the soft
   * penalty destabilises replanned paths into oscillation loops; Sosaria keeps
   * danger costs where they represent real combat threat.
   */
  ignoreDanger?: boolean;
}

/**
 * The full path (squares after the party's, goal last) to the nearest square
 * satisfying `goal`, by Dijkstra over the costs described at the head of
 * this file. Empty when already there, null when no route exists on this
 * turn's snapshot (a movable blocker may clear it next turn).
 */
export function navPath(world: World, goal: (x: number, y: number) => boolean, opts: NavOptions = {}): { x: number; y: number }[] | null {
  const { size } = world.current;
  const wraps = world.party.location === Location.Sosaria;
  const start = { x: world.x, y: world.y };
  if (goal(start.x, start.y)) return [];
  const norm = (v: number) => ((v % size) + size) % size;
  // Numeric cell keys internally (y*size+x): this runs per step over the whole
  // map, and string keys dominated headless driver time. Same heap/tie order
  // as the string version; blocker/tabu sets arrive as "x,y" strings and are
  // converted once per call.
  const numSet = (set: ReadonlySet<string>): Set<number> => {
    const out = new Set<number>();
    for (const k of set) {
      const comma = k.indexOf(',');
      out.add(Number(k.slice(comma + 1)) * size + Number(k.slice(0, comma)));
    }
    return out;
  };
  const tabuN = opts.tabu ? numSet(opts.tabu) : null;
  const blockers = navBlockers(world);
  const fixedN = numSet(blockers.fixed);
  const movableN = numSet(blockers.movable);
  const dangerCostN = new Map<number, number>();
  for (const [k, cost] of blockers.dangerCosts) {
    const comma = k.indexOf(',');
    dangerCostN.set(Number(k.slice(comma + 1)) * size + Number(k.slice(0, comma)), cost);
  }
  const startKey = start.y * size + start.x;
  // noFight: quick contact removes the monster (see attackMonster) so don't hard-wall the route; the journey bump will clear it.
  // In towns/castles bumps are persons (not removed), so keep them blocking.
  // Aboard a ship (or explicit allowMovable) movable blockers are bumpable (combat) rather than route-deadlocking.
  const allowMovable = opts.allowMovable ?? (world.cheats.noFight && !world.inTownOrCastle);
  const dist = new Float64Array(size * size).fill(Infinity);
  dist[startKey] = 0;
  const prev = new Int32Array(size * size).fill(-1);
  const heapCost: number[] = [0];
  const heapKey: number[] = [startKey];
  const push = (cost: number, k: number) => {
    heapCost.push(cost);
    heapKey.push(k);
    let i = heapCost.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapCost[parent] <= heapCost[i]) break;
      [heapCost[parent], heapCost[i]] = [heapCost[i], heapCost[parent]];
      [heapKey[parent], heapKey[i]] = [heapKey[i], heapKey[parent]];
      i = parent;
    }
  };
  const pop = (): [number, number] | undefined => {
    const topCost = heapCost[0];
    const topKey = heapKey[0];
    const lastCost = heapCost.pop()!;
    const lastKey = heapKey.pop()!;
    if (heapCost.length) {
      heapCost[0] = lastCost;
      heapKey[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < heapCost.length && heapCost[l] < heapCost[smallest]) smallest = l;
        if (r < heapCost.length && heapCost[r] < heapCost[smallest]) smallest = r;
        if (smallest === i) break;
        [heapCost[smallest], heapCost[i]] = [heapCost[i], heapCost[smallest]];
        [heapKey[smallest], heapKey[i]] = [heapKey[i], heapKey[smallest]];
        i = smallest;
      }
    }
    return heapCost.length || topKey !== undefined ? [topCost, topKey] : undefined;
  };

  let found = -1;
  while (heapCost.length) {
    const [cost, k] = pop()!;
    if (cost > dist[k]) continue;
    const x = k % size;
    const y = (k / size) | 0;
    if (k !== startKey && goal(x, y)) {
      found = k;
      break;
    }
    for (const { dx, dy } of DIRS) {
      let nx = x + dx;
      let ny = y + dy;
      if (wraps) {
        nx = norm(nx);
        ny = norm(ny);
      } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      const nk = ny * size + nx;
      const isGoal = goal(nx, ny);
      if (opts.avoidEdges && !isGoal && (nx === 0 || ny === 0)) continue;
      if (!terrainOpen(world, nx, ny, isGoal, allowMovable)) continue;
      if (fixedN.has(nk) && !isGoal) continue;
      if (movableN.has(nk) && !isGoal && !allowMovable) continue;
      let step = 1;
      if (!opts.ignoreDanger) step += dangerCostN.get(nk) ?? 0;
      if (tabuN?.has(nk)) step += TABU_COST;
      if ((fixedN.has(nk) || movableN.has(nk)) && isGoal) step += OCCUPIED_GOAL_COST;
      const next = cost + step;
      if (next < dist[nk]) {
        dist[nk] = next;
        prev[nk] = k;
        push(next, nk);
      }
    }
  }
  if (found < 0) return null;
  const path: { x: number; y: number }[] = [];
  for (let k = found; k !== startKey; ) {
    path.unshift({ x: k % size, y: (k / size) | 0 });
    k = prev[k];
  }
  return path;
}
/** The first step of `navPath`, or null (already there, or no route this turn). */
export function navFirstStep(world: World, goal: (x: number, y: number) => boolean, opts: NavOptions = {}): NavDir | null {
  const path = navPath(world, goal, opts);
  if (!path || !path.length) return null;
  const dx = path[0].x - world.x;
  const dy = path[0].y - world.y;
  const size = world.current.size;
  const step = (a: number, b: number) => (b - a + size * 2) % size;
  // On a wrapping map the first square may be across the edge: read the delta the short way round.
  const ddx = world.party.location === Location.Sosaria ? (step(world.x, path[0].x) > 1 ? -1 : step(world.x, path[0].x)) : dx;
  const ddy = world.party.location === Location.Sosaria ? (step(world.y, path[0].y) > 1 ? -1 : step(world.y, path[0].y)) : dy;
  return DIRS.find((d) => d.dx === ddx && d.dy === ddy)?.dir ?? null;
}

/**
 * A sidestep: the neighbouring square that best gets out of a movable NPC's
 * way — outside every danger square if possible, unoccupied, not tabu —
 * for when no route exists this turn, so the wanderer blocks the doorway
 * for one turn less. Null when no neighbour qualifies (pass instead).
 */
export function navStepAside(world: World, opts: NavOptions = {}): NavDir | null {
  const { size } = world.current;
  const wraps = world.party.location === Location.Sosaria;
  const tabu = opts.tabu ?? new Set<string>();
  const { fixed, movable, danger } = navBlockers(world);
  let best: { dir: NavDir; score: number } | null = null;
  const allowMovable = opts.allowMovable ?? (world.cheats.noFight && !world.inTownOrCastle);
  for (const { dir, dx, dy } of DIRS) {
    let nx = world.x + dx;
    let ny = world.y + dy;
    if (wraps) {
      nx = ((nx % size) + size) % size;
      ny = ((ny % size) + size) % size;
    } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
    const k = keyOf(nx, ny);
    if (opts.avoidEdges && (nx === 0 || ny === 0)) continue;
    if (!terrainOpen(world, nx, ny, false, allowMovable) || fixed.has(k) || (movable.has(k) && !allowMovable)) continue;
    const score = (!opts.ignoreDanger && danger.has(k) ? 100 : 0) + (tabu.has(k) ? 10 : 0);
    if (!best || score < best.score) best = { dir, score };
  }
  return best?.dir ?? null;
}
