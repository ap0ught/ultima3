// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * main.ts: the u3 host's entry, upstream's main.ts without the browser: load the data, build the world, wire the
 * screen (nativeIO.ts), the pad and the keyboard, then run upstream's title menu, which starts the game.
 *
 * Settings are remembered in localStorage under upstream's key and in upstream's form ('ultima3.settings'), and the
 * game in upstream's save ('ultima3.save' through save.ts), both files in the host's save directory.
 *
 * Leaving (the graceful exit to MinUI): Quit on the title, Quit and save in the Pause menu (once the save has been
 * written), and the Pause menu's Quit (no save) where the game cannot save end the program with exit code 0. The
 * MENU button opens the Pause menu on its quit entry. On SIGTERM (MinUI powering off) the host calls
 * `__quitRequest()`: at the field prompt on the surface the game is saved first, as Quit and save would.
 *
 * Sound: upstream's SoundPlayer and MusicPlayer (ui/sound.ts, ui/music.ts), unmodified, on the Web Audio shim
 * (webaudio.ts) over the host's mixer. A handheld needs no gesture to start audio: both are unlocked at once.
 *
 * Game options (after the host's): --new (a new game, the save left alone until the game saves), --seed N (the
 * random numbers, for tests), --script FILE (script.ts), --at START (tests: upstream's development starts,
 * devStarts.ts, as its dev build's ?at=: place:NAME enters a town, castle or dungeon from its square).
 */
import { frameHooks } from './runtime.ts';
import './webaudio.ts';
import { N } from './native.ts';
import { resourcesFromBundle } from '../../third_party/ultima3/web/src/data/resources.ts';
import { World, STARVATION_MODES, TIMER_MODES, type Starvation, type Timer } from '../../third_party/ultima3/web/src/game/world.ts';
import { Game } from '../../third_party/ultima3/web/src/game/game.ts';
import { localSave } from '../../third_party/ultima3/web/src/game/save.ts';
import { AutoMap, MAP_MODES, type MapMode } from '../../third_party/ultima3/web/src/game/automap.ts';
import { chooseRules, mainMenu } from '../../third_party/ultima3/web/src/game/menu.ts';
import { Keyboard } from '../../third_party/ultima3/web/src/ui/input.ts';
import { GamepadReader } from '../../third_party/ultima3/web/src/ui/menus.ts';
import { parseAt, startAt } from '../../third_party/ultima3/web/src/game/devStarts.ts';
import { LEVELS, SoundPlayer, SOUND_SETS, validLevel, type SoundSet } from '../../third_party/ultima3/web/src/ui/sound.ts';
import { MusicPlayer, SONG_FILES } from '../../third_party/ultima3/web/src/ui/music.ts';
import { TextScreen, MENU_KEY } from './nativeIO.ts';
import { Script } from './script.ts';
import * as signs from './signs.ts';

const PREFS_KEY = 'ultima3.settings';

/** Upstream's Prefs (main.ts), every field kept so the file stays the browser's form. */
interface Prefs {
  inputMode: 'keyboard' | 'controller';
  tiles: string;
  scanlines: boolean;
  autoCombat: boolean;
  poisonKills: boolean;
  starvation: Starvation;
  balancedXp: boolean;
  timer: Timer;
  sound: boolean;
  soundSet: SoundSet;
  effectsLevel: number;
  music: boolean;
  musicLevel: number;
  dungeonMap: MapMode;
  touchPad: boolean;
  batterySaver: boolean;
}

const DEFAULT_PREFS: Prefs = {
  inputMode: 'controller',
  tiles: 'Standard',
  scanlines: false,
  autoCombat: false,
  poisonKills: false,
  starvation: 'mild',
  balancedXp: true,
  timer: 'fast',
  sound: true,
  soundSet: 'Standard',
  effectsLevel: LEVELS,
  music: true,
  musicLevel: LEVELS,
  dungeonMap: 'off',
  touchPad: false,
  batterySaver: false,
};

function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const prefs = { ...DEFAULT_PREFS, ...(raw ? (JSON.parse(raw) as Partial<Prefs>) : {}) };
    if (prefs.inputMode !== 'keyboard') prefs.inputMode = 'controller';
    if (!MAP_MODES.includes(prefs.dungeonMap)) prefs.dungeonMap = 'off';
    if (!STARVATION_MODES.includes(prefs.starvation)) prefs.starvation = 'mild';
    if (!TIMER_MODES.includes(prefs.timer)) prefs.timer = 'fast';
    if (!SOUND_SETS.includes(prefs.soundSet)) prefs.soundSet = 'Standard';
    prefs.effectsLevel = validLevel(prefs.effectsLevel);
    prefs.musicLevel = validLevel(prefs.musicLevel);
    return prefs;
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function option(name: string): string | null {
  const i = N.args.indexOf(name);
  return i >= 0 ? (N.args[i + 1] ?? '') : null;
}

function start(): void {
  const prefs = loadPrefs();
  const seed = option('--seed');
  const bundle = JSON.parse(N.readData('data/resources.json'));
  const resources = resourcesFromBundle(bundle);
  const world = new World(resources, seed !== null ? Number(seed) : undefined);
  signs.install(world, Object.fromEntries(Object.entries(bundle.maps as Record<string, { name: string }>).map(([id, m]) => [Number(id), m.name])));
  world.setDiagonalMoves(false);
  world.autoCombat = prefs.autoCombat;
  world.poisonKills = prefs.poisonKills;
  world.starvation = prefs.starvation;
  world.balancedXp = prefs.balancedXp;
  world.timer = prefs.timer;
  world.soundEnabled = prefs.sound;
  world.mapMode = prefs.dungeonMap;
  world.autoMap = new AutoMap();
  if (N.args.includes('--new') || !localSave.read(world)) {
    world.newGame();
    world.autoMap.clear();
  }

  // Sound, as upstream's main.ts sets it up: long effects duck the music.
  const sounds = new SoundPlayer();
  sounds.set = prefs.soundSet;
  sounds.level = prefs.effectsLevel;
  const music = new MusicPlayer();
  music.level = prefs.musicLevel;
  sounds.onLong = (seconds) => music.duck(seconds);
  music.enabled = prefs.music;
  sounds.unlock();
  music.unlock();
  // Upstream's player reads a tune's notes (parseQuickTimeMusic) when it is first asked for: 3 to 11 ms under QuickJS
  // on the device, a frame missed where the journey or a fight starts. So each is read ahead, one every 400 ms from
  // 1.5 s after start (the title, waiting), through the player's own loader, into its own cache.
  const ahead = Object.keys(SONG_FILES).map(Number);
  const readAhead = () => {
    const track = ahead.shift();
    if (track === undefined) return;
    void (music as unknown as { load(track: number): Promise<unknown> }).load(track);
    setTimeout(readAhead, 400);
  };
  setTimeout(readAhead, 1500);

  const keyboard = new Keyboard({ addEventListener() {} } as unknown as EventTarget);
  const screen = new TextScreen(keyboard, world, sounds, music);
  screen.inputMode = prefs.inputMode;
  screen.batterySaver = prefs.batterySaver;
  if (prefs.tiles !== 'Standard') screen.useTiles(prefs.tiles); // a name it does not know leaves Standard

  // The pad, as upstream's GamepadReader reads a standard-mapping gamepad: buttons[0] accepts (the RG35XX's A,
  // the right face button), [1] goes back (B, the bottom one); START, SELECT and MENU pause.
  const scriptPath = option('--script');
  const script = scriptPath ? new Script(scriptPath, keyboard) : null;
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }));
  const pad = { index: 0, id: 'RG35XX', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons, timestamp: 0 };
  const readPad = () => {
    const bits = N.pad() | (script?.bits ?? 0);
    for (let i = 0; i < 17; i++) buttons[i].pressed = (bits & (1 << i)) !== 0;
    return [pad as unknown as Gamepad];
  };
  const reader = new GamepadReader(keyboard, () => screen.useController(), () => performance.now(), readPad);
  if (script) frameHooks.push((now) => script.step(now));
  frameHooks.push(() => reader.poll());
  // MENU (bit 16, which upstream's reader does not read): a key of its own on each press (nativeIO.ts MENU_KEY).
  let menuWasDown = false;
  frameHooks.push(() => {
    const down = ((N.pad() | (script?.bits ?? 0)) & (1 << 16)) !== 0;
    if (down && !menuWasDown) keyboard.push(MENU_KEY, 'gamepad');
    menuWasDown = down;
  });
  (globalThis as { __key?: (k: string) => void }).__key = (k) => keyboard.push(k, 'keyboard');
  // Castilian: message text held for its line goes out by the end of the frame at the latest
  frameHooks.push(() => screen.flushText());

  const remember = () =>
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        ...prefs,
        inputMode: screen.inputMode,
        tiles: screen.tileSetName,
        autoCombat: world.autoCombat,
        poisonKills: world.poisonKills,
        starvation: world.starvation,
        balancedXp: world.balancedXp,
        timer: world.timer,
        sound: world.soundEnabled,
        soundSet: sounds.set,
        effectsLevel: sounds.level,
        music: music.enabled,
        musicLevel: music.level,
        dungeonMap: world.mapMode,
        batterySaver: screen.batterySaver,
      }),
    );
  screen.onSettingsChange = remember;
  world.onMapModeChange = remember;
  world.onRulesChange = remember;
  screen.onModeChange = remember;
  world.onAutoCombatChange = remember;

  // Whether the last save was written: Quit and save leaves for MinUI only when it was.
  let lastSaveWritten = false;
  const save = (w: World) => (lastSaveWritten = localSave.write(w));
  const game = new Game(world, screen, { save, load: (w) => localSave.read(w) });
  (globalThis as { u3?: unknown }).u3 = { world, screen, game, keyboard, sounds, music };

  // The game returns only through Quit and save (game.ts quit sets world.done), having just saved: back to MinUI.
  const play = async () => {
    await game.run();
    if (world.done && lastSaveWritten) {
      N.log('u3: quit and save: saved, leaving');
      N.quit(0);
    }
  };
  (globalThis as { __quitRequest?: () => void }).__quitRequest = () => {
    // Saved where Quit and save would save (game.ts quit: on the surface, out of a fight, between turns).
    if (screen.prompting === 'field' && world.party.formed && world.onSurface && !world.combat) {
      world.party.surfaceX = world.x;
      world.party.surfaceY = world.y;
      N.log(`u3: quit request: ${localSave.write(world) ? 'saved' : 'NOT saved'}, leaving`);
    } else N.log('u3: quit request: not at the field prompt, leaving with the last save');
    N.quit(0);
  };

  const run = async () => {
    // A game left mid-journey (the save) goes straight on from the title's Journey onward, as in the browser.
    const at = option('--at');
    if (at !== null) {
      // Upstream main.ts's development start: placed where asked, the start's first key played.
      const asked = parseAt(at);
      const placed = asked ? startAt(world, asked) : { key: null };
      if (typeof placed === 'string' || !asked) N.log(`u3: --at ${at}: ${typeof placed === 'string' ? placed : 'not a start'}`);
      if (world.party.formed && (!world.party.rulesPending || (await chooseRules(world, screen)))) {
        if (typeof placed !== 'string' && placed.key) keyboard.push(placed.key);
        await play();
      }
    } else if (N.args.includes('--play') && world.party.formed && (!world.party.rulesPending || (await chooseRules(world, screen)))) await play();
    await mainMenu(world, screen, play, { save, quit: () => N.quit(0) });
  };
  run().catch(fatal);
}

/** A failure on the screen and in the log; the program ends when a button is pressed (at once when headless). */
function fatal(err: unknown): void {
  const text = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  N.log(`u3: failed: ${text}`);
  N.fill(0, 0, 640, 384, 0);
  N.text(1, 1, 'Ultima III stopped:', 0xff4040);
  text
    .split('\n')
    .flatMap((l) => l.match(/.{1,38}/g) ?? [''])
    .slice(0, 20)
    .forEach((l, i) => N.text(1, 3 + i, l));
  N.text(1, 23, 'Press a button to quit');
  if (N.headless) return N.quit(1);
  const was = N.pad();
  frameHooks.length = 0;
  frameHooks.push(() => {
    if (N.pad() & ~was) N.quit(1);
  });
}

/** --glyphs (tests): the font's 108 glyphs and a line of Castilian, shot to glyphs.ppm/.txt, then out. */
function glyphs(): void {
  N.fill(0, 0, 640, 384, 0);
  let s = '';
  for (let c = 0x20; c < 0x7f; c++) s += String.fromCharCode(c);
  s += '\u2588ÁÉÍÓÚÑáéíóúñ';
  for (let i = 0; i * 38 < s.length; i++) N.text(1, 1 + i, s.slice(i * 38, i * 38 + 38));
  N.text(1, 6, 'Vuesa merced faga camino, que la');
  N.text(1, 7, 'mesnada de Exodus aguarda. AÑADIÓ');
  N.text(1, 8, 'canción, ¿niño? ¡pingüino!');
  N.shot('glyphs');
  N.quit(0);
}

try {
  if (N.args.includes('--glyphs')) glyphs();
  else start();
} catch (err) {
  fatal(err);
}
