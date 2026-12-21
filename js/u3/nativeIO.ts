// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * nativeIO.ts: upstream's GameIO for the u3 host, Phase 1 (text mode).
 *
 * This is upstream's `ui/screen.ts` (the browser's Screen) carried over to the host's raster: the same 40 x 24
 * layout, the same message area with its folding of repeated turns, the same prompts, menus, pickers, pages and
 * party panel, the same key handling. The game logic cannot tell it from the browser's.
 *
 * What differs is only how things are drawn: the canvas calls became `__native` calls (native.ts), and the tile
 * sheet is drawn by the host's blitter through tiles.ts (upstream's GraphicsSet, animation state included). Menus use upstream's own layout and key logic
 * (ui/menus.ts: layoutMenu, applyMenuKey, moveCursor), keys come through upstream's Keyboard queue (ui/input.ts),
 * fed by upstream's GamepadReader from the pad, so A accepts and B goes back exactly as upstream decides.
 *
 * The first-person dungeon is composed by the host from the sheet upstream paints, baked at build time
 * (dungeonView.ts); the map page's chart is baked the same way (js/tools/prebake.ts).
 *
 * Sound and music are upstream's players (ui/sound.ts, ui/music.ts) on the Web Audio shim (webaudio.ts), driven as
 * upstream's Screen drives them: the Audio settings with their level dials, the music held while the game is paused.
 *
 * Castilian (Phase 6, i18n.ts): every string is asked for in the chosen language just before it is laid out (menu
 * labels before the window is sized, message lines before they are wrapped, paragraphs before pages are), so the
 * game and its saves stay English. In English every hook gives the text back as it came.
 */
import {
  Key,
  Sound,
  CARD_ROWS,
  CARD_WIDTH,
  type Card,
  type CardTone,
  type GameIO,
  type MenuOption,
  type CommandScope,
  type MenuPlacement,
  type SpellFlash,
} from '../../third_party/ultima3/web/src/game/io.ts';
import {
  controllerKeyFor,
  COMMAND_MENUS,
  BUTTON_SHORTCUTS,
  DIRECTION_KEYS,
  OSK_DELETE,
  OSK_DONE,
  OSK_KEYS,
  layoutKeyboard,
  layoutMenu,
  moveCursor,
  applyMenuKey,
  MENU_SOUNDS,
  type MenuWindow,
  HINT_ROWS,
  wrapText,
} from '../../third_party/ultima3/web/src/ui/menus.ts';
import type { Keyboard } from '../../third_party/ultima3/web/src/ui/input.ts';
import { LEVELS, levelLabel, type SoundPlayer } from '../../third_party/ultima3/web/src/ui/sound.ts';
import type { MusicPlayer } from '../../third_party/ultima3/web/src/ui/music.ts';
import { World, holdCombatMark, STARVATION_MODES, TIMER_MODES, DungeonCell } from '../../third_party/ultima3/web/src/game/world.ts';
import { type PlayerRecord, levelUpDue, statusLetter } from '../../third_party/ultima3/web/src/game/player.ts';
import { memberShape } from '../../third_party/ultima3/web/src/game/combat.ts';
import { markerColour, displayOf } from '../../third_party/ultima3/web/src/ui/display.ts';
import { fileStem } from '../../third_party/ultima3/web/src/ui/graphics.ts';
import { DUNGEON_STYLES } from '../../third_party/ultima3/web/src/ui/dungeonArt.ts';
import { commandMenu } from '../../third_party/ultima3/web/src/game/context.ts';
import { hasMagic } from '../../third_party/ultima3/web/src/game/whom.ts';
import { helpPages, PAGE_ROWS, PAGE_WIDTH, TILE_SETS } from '../../third_party/ultima3/web/src/ui/help.ts';
import { journalCard, journalSnapshot, journalTop, wordCard, type JournalLine } from '../../third_party/ultima3/web/src/game/journal.ts';
import { TIPS, tipPages, type Tip } from '../../third_party/ultima3/web/src/game/tips.ts';
import { CHEATS } from '../../third_party/ultima3/web/src/game/cheats.ts';
import { Location } from '../../third_party/ultima3/web/src/game/party.ts';
import { buildViewport, VIEW_SIZE, VIEW_CENTRE, type Viewport } from '../../third_party/ultima3/web/src/game/viewport.ts';
import { recordView } from '../../third_party/ultima3/web/src/game/automap.ts';
import { aroundParty, wholeLevel } from '../../third_party/ultima3/web/src/game/dungeonLayout.ts';
import { buildDungeonView, secretMessage } from '../../third_party/ultima3/web/src/game/dungeon.ts';
import { mapPages, marksOn, stepMark, pageTitle, type MapPage, type MapMark, type Direction } from '../../third_party/ultima3/web/src/game/worldMap.ts';
import { MAP_SIDE } from '../../third_party/ultima3/web/src/game/automap.ts';
import { MapId } from '../../third_party/ultima3/web/src/data/resources.ts';
import { MOON_STYLES, moonPixel } from '../../third_party/ultima3/web/src/ui/moonArt.ts';
import { cardWrap, gearName } from '../../third_party/ultima3/web/src/game/cards.ts';
import { N, CELL, TILE_GREEN, rgb } from './native.ts';
import * as i18n from './i18n.ts';
import { NativeTiles } from './tiles.ts';
import { NativeDungeonView } from './dungeonView.ts';

export const COLUMNS = 40;
export const ROWS = 24;

/** Border pieces in row 0 of the UI sheet, by their 1-based number in `DrawFramePiece()`. */
const Piece = {
  TopLeft: 1,
  TopTee: 2,
  TopRight: 3,
  LeftTee: 4,
  RightTee: 6,
  BottomLeft: 7,
  BottomTee: 8,
  BottomRight: 9,
  Horizontal: 10,
  Vertical: 11,
  CapLeft: 12,
  CapRight: 13,
} as const;

const BOX_ROWS = 2;
const PAGE_LEFT = 2;
const PAGE_TOP = 1;
const BOX_PITCH = 3;
const BOX_SEPARATORS = [3, 6, 9, 12];
const BOXES_BOTTOM = 12;
const TEXT_LEFT = 24;
const TEXT_RIGHT = 40; // exclusive
const TEXT_TOP = 13;
const TEXT_BOTTOM = 24; // exclusive

const ANIMATION_INTERVAL_MS = 1000 / 12;
/**
 * How early a step may come: the host's frames jitter by a fraction of a millisecond, and a step due at 83.33 ms
 * would otherwise often miss the fifth vsync (83.35) and wait for the sixth, 10 steps a second instead of 12.
 */
const STEP_SLACK_MS = 2;
/** How long after the last press Battery saver lets the map rest. */
export const BATTERY_SAVER_REST_MS = 60_000;
/** The 4 x 6 grid of small tiles used for the dungeon map, in row 1 of the UI sheet. */
const DUNGEON_MAP_PIECE_COLUMN = 7;
/** The Top down view's cells each way from the party: 21 a side, in the 22 of the window. */
const TOP_DOWN_REACH = 10;
/** The auto-map's 5x5 overlay: the top-right corner of the message area, under the fourth box. */
const MAP_OVERLAY_SIZE = 5;
const MAP_OVERLAY_LEFT = 35;
const MAP_OVERLAY_TOP = 13;
/** The sprite the map page's art is composed into, once a page. */
const MAP_ART_SPRITE = 20;
/** The chart's ink (chart.ts INK), for the signs of places not yet seen. */
const INK = 0x4a3524;

const onOff = (on: boolean): string => (on ? 'On' : 'Off');

/**
 * The MinUI MENU button's key (not one of upstream's: main.ts pushes it on a MENU press). Everywhere it reads as
 * upstream's Pause key, so a menu backs out and the field opens the Pause menu, but the screen remembers it was MENU:
 * the Pause menu then opens on its quit entry, and a menu with a quit entry jumps to it (a second MENU takes it).
 */
export const MENU_KEY = '\x06';
/** The menu entries MENU goes to: the title's Quit, the Pause menu's Quit and save, and this port's Quit (no save). */
const QUIT_KEYS = ['Q', 'X'];

type PanelLine = 'hp' | 'xp' | 'weapon' | 'armour';
const PANEL_LINES: Partial<Record<string, PanelLine>> = { Z: 'xp', R: 'weapon', W: 'armour' };
const CARD_TONES: Record<CardTone, string> = { better: '#40ff40', worse: '#ff4040', dim: '#b0b0b0' };

const BLACK = 0x000000;
const WHITE = 0xffffff;

/**
 * Which of the nine map pieces (UI sheet row 1 from column 7) draws a dungeon cell: door, secret door, wall, both
 * ladders, up, down, open, anything else; piece 8 is the party marker. (Upstream's dungeonMapPiece.)
 */
function dungeonMapPiece(value: number): number {
  switch (value) {
    case DungeonCell.Door:
      return 0;
    case DungeonCell.SecretDoor:
      return 1;
    case DungeonCell.Wall:
      return 2;
    case DungeonCell.LadderUp | DungeonCell.LadderDown:
      return 3;
    case DungeonCell.LadderUp:
      return 4;
    case DungeonCell.LadderDown:
      return 5;
    case DungeonCell.Open:
      return 6;
    default:
      return 7;
  }
}

export class TextScreen implements GameIO {
  private view: Viewport | null = null;
  private dirty = true;
  private get viewDirty(): boolean {
    return this.dirty;
  }
  private set viewDirty(value: boolean) {
    this.dirty = value;
    if (value) this.wake();
  }
  private frameAsked = false;
  /** The timer that asks for the frame of the map's next animation step. */
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  private stepDue = false;
  private lastFrame = 0;
  private readonly gfx = new NativeTiles();
  private readonly dungeonView = new NativeDungeonView();
  /** Auto-map: the 5x5 overlay is on screen, so text under it is held back. */
  private overlayShown = false;
  private viewCovered = false;
  private frameShown = false;
  private titleText: { x: number; y: number; text: string }[] = [];
  private pulse: { x: number; y: number; w: number; h: number } | null = null;

  private cursorX = TEXT_LEFT + 1;
  private cursorY = ROWS - 1;
  private textRows: string[][] = [];
  private prevTurn: { texts: string[]; rows: number[]; counts: number[] } | null = null;
  private thisTurn: { texts: string[]; rows: number[] } = { texts: [], rows: [] };
  private foldedThisTurn = 0;
  private brokenThisTurn = false;
  private linesSincePrompt = 0;

  private statsCache: string[] = ['', '', '', ''];
  private selectedMember = -1;
  private highlighted = new Set<number>();
  private panelLine: PanelLine = 'hp';
  private card: Card | null = null;

  /** 'controller' (the default): the d-pad and pop-up menus. 'keyboard': the Apple II letter commands. */
  inputMode: 'keyboard' | 'controller' = 'controller';
  onModeChange: (() => void) | null = null;
  onSettingsChange: (() => void) | null = null;
  /** Battery saver (Gameplay): the map rests, nothing animating, a minute after the last press, until the next. */
  batterySaver = false;
  private pauseShown = false;
  private menu: MenuWindow | null = null;
  private underMenu = -1;
  private macro: string[] = [];
  /** The key `readKey` last read was the MENU button (it reads as Pause). */
  private menuPressed = false;
  /** The game is reading a field, combat or dungeon command (`waitCommand`): its state is whole, as between turns. */
  prompting: CommandScope | null = null;
  /** The last sound played (tests read it). */
  lastSound = '';

  constructor(
    private readonly keyboard: Keyboard,
    private readonly world: World,
    private readonly sounds: SoundPlayer,
    private readonly musicPlayer: MusicPlayer,
  ) {
    for (let r = 0; r < TEXT_BOTTOM - TEXT_TOP; r++) this.textRows.push(Array<string>(TEXT_RIGHT - TEXT_LEFT).fill(' '));
    // A pause (the Pause menu) holds the music where it is, as upstream's Screen does.
    keyboard.onPause = () => this.musicPlayer.pause();
    keyboard.onResume = (pausedMs) => {
      this.musicPlayer.resume();
      const c = this.world.combat;
      if (c && !c.markedFrozenAt) c.markedAt += pausedMs;
      this.wake();
    };
    // A press starts the map again after Battery saver's rest.
    keyboard.onKey = () => this.wake();
    N.fill(0, 0, COLUMNS * CELL, ROWS * CELL, BLACK);
  }

  useController(): void {
    if (this.inputMode === 'controller') return;
    this.inputMode = 'controller';
    this.onModeChange?.();
  }

  /** Ask for a frame: the next the display draws, one at a time. */
  private wake(): void {
    if (this.frameAsked) return;
    this.frameAsked = true;
    if (this.stepTimer !== null) {
      clearTimeout(this.stepTimer);
      this.stepTimer = null;
    }
    requestAnimationFrame((t) => {
      this.frameAsked = false;
      this.frame(t);
    });
  }

  /** The map's next animation step (twelve a second), unless no map is shown or Battery saver lets it rest. */
  private nextStep(time: number): void {
    if (this.stepTimer !== null) clearTimeout(this.stepTimer);
    this.stepTimer = null;
    if (this.viewCovered || this.resting(time)) return;
    this.stepTimer = setTimeout(
      () => {
        this.stepTimer = null;
        this.stepDue = true;
        this.wake();
      },
      Math.max(0, this.lastFrame + ANIMATION_INTERVAL_MS - STEP_SLACK_MS - time),
    );
  }

  private resting(time: number): boolean {
    return this.batterySaver && time - this.keyboard.lastInputAt >= BATTERY_SAVER_REST_MS;
  }

  // -------------------------------------------------------------------------
  // Drawing primitives (the canvas's, in cells)
  // -------------------------------------------------------------------------

  private piece(n: number, x: number, y: number): void {
    N.piece(n - 1, 0, x, y);
  }

  private black(x: number, y: number, w: number, h: number): void {
    N.fill(x * CELL, y * CELL, w * CELL, h * CELL, BLACK);
  }

  private invert(x: number, y: number, w: number, h: number): void {
    N.invert(x * CELL, y * CELL, w * CELL, h * CELL);
  }

  /** Draw a string with the bitmap font at cell (x, y), no wrapping, in an optional colour. */
  drawText(text: string, x: number, y: number, colour?: string): void {
    if (this.overlayShown && y >= MAP_OVERLAY_TOP && y < MAP_OVERLAY_TOP + MAP_OVERLAY_SIZE && x + text.length > MAP_OVERLAY_LEFT) {
      // Only the part left of the overlay is drawn; the overlay repaints itself.
      const keep = Math.max(0, MAP_OVERLAY_LEFT - x);
      if (keep === 0) return;
      text = text.slice(0, keep);
    }
    if (text.length) N.text(x, y, text, colour ? rgb(colour) : WHITE, BLACK);
  }

  // -------------------------------------------------------------------------
  // Frames and title screen
  // -------------------------------------------------------------------------

  showGameFrame(): void {
    this.viewCovered = false;
    this.frameShown = true;
    this.black(0, 0, COLUMNS, ROWS);
    const piece = (n: number, x: number, y: number) => this.piece(n, x, y);
    for (let x = 1; x < 23; x++) {
      piece(Piece.Horizontal, x, 0);
      piece(Piece.Horizontal, x, 23);
    }
    for (let y = 1; y < 23; y++) {
      piece(Piece.Vertical, 0, y);
      piece(Piece.Vertical, 23, y);
    }
    piece(Piece.TopLeft, 0, 0);
    piece(Piece.TopRight, 39, 0);
    piece(Piece.BottomLeft, 0, 23);
    piece(Piece.TopTee, 23, 0);
    piece(Piece.BottomRight, 23, 23);
    this.card = null;
    this.drawPanelFrame();
    this.textRows.forEach((row) => row.fill(' '));
    this.prevTurn = null;
    this.thisTurn = { texts: [], rows: [] };
    this.foldedThisTurn = 0;
    this.redrawTextArea();
    this.showWind();
    this.showMoons();
    this.statsCache = ['', '', '', ''];
    this.updateStats(true);
    this.viewDirty = true;
  }

  showTitle(): void {
    this.viewCovered = true;
    this.frameShown = false;
    this.titleText = [];
    this.view = null;
    this.black(0, 0, COLUMNS, ROWS);
    for (let x = 1; x < 39; x++) {
      this.piece(Piece.Horizontal, x, 0);
      this.piece(Piece.Horizontal, x, 23);
    }
    for (let y = 1; y < 23; y++) {
      this.piece(Piece.Vertical, 0, y);
      this.piece(Piece.Vertical, 39, y);
    }
    this.piece(Piece.TopLeft, 0, 0);
    this.piece(Piece.TopRight, 39, 0);
    this.piece(Piece.BottomLeft, 0, 23);
    this.piece(Piece.BottomRight, 39, 23);
    // The Exodus logo where upstream draws it: (5.25, 1.25) cells, 29.5 x 8.375 cells.
    if (!this.setPicture('Exodus', 84, 20, 472, 134)) this.drawText('ULTIMA III: EXODUS', 11, 4);
  }

  clearBottom(): void {
    this.black(1, 10, 38, 13);
    this.titleText = this.titleText.filter((t) => t.y < 10);
  }

  private drawPanelFrame(): void {
    const piece = (n: number, x: number, y: number) => this.piece(n, x, y);
    for (let x = 24; x < 39; x++) {
      piece(Piece.Horizontal, x, 0);
      for (const y of BOX_SEPARATORS) piece(Piece.Horizontal, x, y);
    }
    for (let y = 1; y < BOXES_BOTTOM; y++) {
      piece(Piece.Vertical, 23, y);
      piece(Piece.Vertical, 39, y);
    }
    for (const y of BOX_SEPARATORS) piece(Piece.LeftTee, 23, y);
    for (const y of BOX_SEPARATORS.slice(0, 3)) piece(Piece.RightTee, 39, y);
    piece(Piece.BottomRight, 39, BOXES_BOTTOM);
    for (let i = 0; i < 4; i++) {
      piece(Piece.CapLeft, 30, i * BOX_PITCH);
      piece(Piece.CapRight, 32, i * BOX_PITCH);
      this.drawText(String(i + 1), 31, i * BOX_PITCH);
    }
  }

  private showCard(card: Card | null): void {
    if (!this.frameShown || (!card && !this.card)) return;
    this.card = card;
    if (!card) {
      this.drawPanelFrame();
      this.updateStats(true);
      return;
    }
    for (const y of BOX_SEPARATORS.slice(0, 3)) {
      this.black(24, y, CARD_WIDTH, 1);
      this.piece(Piece.Vertical, 23, y);
      this.piece(Piece.Vertical, 39, y);
    }
    for (let x = 24; x < 39; x++) this.piece(Piece.Horizontal, x, 0);
    const title = card.title.slice(0, CARD_WIDTH);
    const tx = 24 + Math.floor((CARD_WIDTH - title.length) / 2);
    if (title.length <= CARD_WIDTH - 2) {
      this.piece(Piece.CapLeft, tx - 1, 0);
      this.piece(Piece.CapRight, tx + title.length, 0);
    }
    this.black(tx, 0, title.length, 1);
    this.drawText(title, tx, 0);
    this.black(24, 1, CARD_WIDTH, CARD_ROWS);
    card.lines.slice(0, CARD_ROWS).forEach((line, i) => {
      this.drawText(line.text.slice(0, CARD_WIDTH), 24, 1 + i, line.tone ? CARD_TONES[line.tone] : undefined);
    });
  }

  private setPanelLine(line: PanelLine): void {
    if (line === this.panelLine) return;
    this.panelLine = line;
    this.updateStats(true);
  }

  /** The tile set in use (help.ts TILE_SETS). */
  get tileSetName(): string {
    return this.gfx.name;
  }

  /** Switch to the named tile set and lay the screen out again in it; false if it cannot load (the one in use stays). */
  useTiles(name: string): boolean {
    const t0 = performance.now();
    if (!TILE_SETS.includes(name) || !this.gfx.load(name)) return false;
    this.dungeonView.style = name === 'Lairware' ? null : (DUNGEON_STYLES[name] ?? DUNGEON_STYLES.Standard);
    this.dungeonView.forget();
    this.statsCache.fill('');
    this.redrawAll();
    this.viewDirty = true;
    N.log(`u3: tiles ${name} (${Math.round(performance.now() - t0)} ms)`);
    return true;
  }

  /** One of the set's pictures (graphics/<set>-<name>.png), else Standard's (Lairware has no logo of its own). */
  private setPicture(name: string, px: number, py: number, w: number, h: number): boolean {
    return N.picture(`graphics/${fileStem(this.gfx.name)}-${name}.png`, px, py, w, h) || N.picture(`graphics/Standard-${name}.png`, px, py, w, h);
  }

  private redrawAll(): void {
    if (this.frameShown) {
      const rows = this.textRows.map((r) => [...r]);
      const cx = this.cursorX;
      const cy = this.cursorY;
      this.showGameFrame();
      this.textRows = rows;
      this.cursorX = cx;
      this.cursorY = cy;
      this.redrawTextArea();
      this.highlighted.forEach((m) => this.invert(24, m * BOX_PITCH + 1, 15, BOX_ROWS));
    } else {
      const texts = this.titleText;
      this.showTitle();
      for (const t of texts) this.drawText(t.text, t.x, t.y);
      this.titleText = texts;
    }
    this.showMenuNow();
  }

  // -------------------------------------------------------------------------
  // Text
  // -------------------------------------------------------------------------

  textAt(x: number, y: number, text: string): void {
    this.placeText(x, y, i18n.ui(text, COLUMNS - 2 - x));
  }

  centreText(y: number, text: string): void {
    text = i18n.ui(text, 38);
    this.placeText(20 - Math.floor(text.length / 2), y, text);
  }

  private placeText(x: number, y: number, text: string): void {
    this.drawText(text, x, y);
    if (!this.frameShown) this.titleText.push({ x, y, text });
  }

  private redrawTextArea(): void {
    for (let r = 0; r < this.textRows.length; r++) this.drawText(this.textRows[r].join(''), TEXT_LEFT, TEXT_TOP + r);
  }

  private scrollText(): void {
    this.textRows.shift();
    this.textRows.push(Array<string>(TEXT_RIGHT - TEXT_LEFT).fill(' '));
    if (this.prevTurn) {
      this.prevTurn.rows = this.prevTurn.rows.map((r) => r - 1);
      if (this.prevTurn.rows[0] < 0) this.prevTurn = null;
    }
    this.thisTurn.rows = this.thisTurn.rows.map((r) => r - 1);
    while (this.thisTurn.rows.length && this.thisTurn.rows[0] < 0) {
      this.thisTurn.rows.shift();
      this.thisTurn.texts.shift();
    }
    this.redrawTextArea();
    this.piece(Piece.BottomRight, 23, 23);
  }

  /**
   * The message area. In English, upstream's print. Translating, output is held by line: a whole line is
   * translated (its entry or a pattern) and wrapped from where the cursor stands; a fragment the game leaves
   * standing (a prompt like "Attack-") goes out when it waits (flushText). A print of several lines at once (a
   * person's reply, a rhyme) is first tried as one paragraph.
   */
  print(text: string): void {
    if (!i18n.translating()) return this.printRaw(text);
    if (!this.pendingText && text.split('\n').filter((l) => l.trim()).length > 1) {
      const t = i18n.text(text, 'reply', TEXT_RIGHT - TEXT_LEFT);
      if (t !== null) {
        const lead = /^\n*/.exec(text)![0];
        const tail = /[ \n]*$/.exec(text)![0]; // its blank lines after, or the space a prompt leaves before the answer
        this.printRaw(lead + i18n.wrap(t, TEXT_RIGHT - TEXT_LEFT).join('\n') + tail);
        return;
      }
    }
    this.pendingText += text;
    for (let i = this.pendingText.indexOf('\n'); i >= 0; i = this.pendingText.indexOf('\n')) {
      const line = this.pendingText.slice(0, i);
      this.pendingText = this.pendingText.slice(i + 1);
      this.emitLine(line, true);
    }
  }

  /** What print holds goes out (the game is about to wait, or the frame ends). */
  flushText(): void {
    if (!this.pendingText) return;
    const line = this.pendingText;
    this.pendingText = '';
    this.emitLine(line, false);
  }

  /** A line translated and wrapped from the cursor's column (its leading spaces kept), then its newline. */
  private emitLine(line: string, newline: boolean): void {
    if (!line.trim()) return this.printRaw(line + (newline ? '\n' : ''));
    const lead = /^ */.exec(line)![0];
    const t = i18n.msg(line.slice(lead.length)) ?? line.slice(lead.length);
    const words = (lead + t).split(' ');
    let out = '';
    let col = this.cursorX;
    for (let w = 0; w < words.length; w++) {
      const word = words[w];
      const gap = w > 0 ? 1 : 0;
      if (col + gap + word.length > TEXT_RIGHT && col > TEXT_LEFT && word) {
        out += '\n';
        col = TEXT_LEFT;
      } else if (gap) {
        out += ' ';
        col++;
      }
      out += word;
      col += word.length;
    }
    this.printRaw(out + (newline ? '\n' : ''));
  }

  private printRaw(text: string): void {
    let run = '';
    let runX = this.cursorX;
    const flush = () => {
      if (run) this.drawText(run, runX, this.cursorY);
      run = '';
    };
    for (const ch of text) {
      if (ch === '\n') {
        flush();
        if (!this.foldRepeat()) this.newline();
        runX = this.cursorX;
        continue;
      }
      if (ch < ' ') continue;
      if (this.cursorX >= TEXT_RIGHT) continue; // the original simply ran off the edge
      this.textRows[this.cursorY - TEXT_TOP][this.cursorX - TEXT_LEFT] = ch;
      if (!run) runX = this.cursorX;
      run += ch;
      this.cursorX++;
    }
    flush();
  }

  private newline(): void {
    this.cursorX = TEXT_LEFT;
    this.cursorY++;
    if (this.cursorY >= TEXT_BOTTOM) {
      this.cursorY = TEXT_BOTTOM - 1;
      this.scrollText();
    }
  }

  private setRow(row: number, text: string): void {
    const width = TEXT_RIGHT - TEXT_LEFT;
    const padded = text.slice(0, width).padEnd(width);
    this.textRows[row] = padded.split('');
    this.drawText(padded, TEXT_LEFT, TEXT_TOP + row);
  }

  private countLabel(text: string, count: number): string {
    return count > 1 && text.trim() ? `${text} (x${count})` : text;
  }

  private foldRepeat(): boolean {
    const row = this.cursorY - TEXT_TOP;
    const raw = this.textRows[row].join('').trimEnd();
    const k = this.linesSincePrompt++;
    const prev = this.prevTurn;
    const contiguous = prev !== null && prev.rows[prev.rows.length - 1] === row - 1;
    if (!this.brokenThisTurn && prev && contiguous && k === this.foldedThisTurn && k < prev.texts.length && prev.texts[k] === raw) {
      prev.counts[k]++;
      this.setRow(row, '');
      this.setRow(prev.rows[k], this.countLabel(prev.texts[k], prev.counts[k]));
      this.foldedThisTurn++;
      this.cursorX = TEXT_LEFT;
      return true;
    }
    if (this.foldedThisTurn > 0) this.unfold(raw);
    this.brokenThisTurn = true;
    this.thisTurn.texts.push(raw);
    this.thisTurn.rows.push(row);
    return false;
  }

  private unfold(pending: string | null): void {
    const prev = this.prevTurn!;
    const lines = prev.texts.slice(0, this.foldedThisTurn);
    lines.forEach((text, i) => {
      prev.counts[i]--;
      this.setRow(prev.rows[i], this.countLabel(text, prev.counts[i]));
    });
    this.foldedThisTurn = 0;
    for (const text of lines) {
      this.setRow(this.cursorY - TEXT_TOP, text);
      this.thisTurn.texts.push(text);
      this.thisTurn.rows.push(this.cursorY - TEXT_TOP);
      this.newline();
    }
    if (pending !== null) this.setRow(this.cursorY - TEXT_TOP, pending);
  }

  private pendingText = '';

  printMessage(n: number): void {
    const s = this.world.resources.strings.Messages[n - 1];
    this.print(s ?? `[msg ${n}]`);
  }

  prompt(): void {
    this.flushText();
    this.endTurn();
    this.piece(Piece.BottomTee, 23, 23);
    this.piece(Piece.CapLeft, 24, 23);
    this.textRows[TEXT_BOTTOM - 1 - TEXT_TOP].fill(' ');
    this.drawText(' '.repeat(TEXT_RIGHT - TEXT_LEFT - 1), TEXT_LEFT + 1, TEXT_BOTTOM - 1);
    this.cursorX = TEXT_LEFT + 1;
    this.cursorY = TEXT_BOTTOM - 1;
  }

  private endTurn(): void {
    const prev = this.prevTurn;
    if (this.foldedThisTurn > 0 && prev && this.foldedThisTurn < prev.texts.length) this.unfold(null);
    if (this.thisTurn.texts.length > 0) {
      this.prevTurn = { texts: this.thisTurn.texts, rows: this.thisTurn.rows, counts: this.thisTurn.texts.map(() => 1) };
    }
    this.thisTurn = { texts: [], rows: [] };
    this.foldedThisTurn = 0;
    this.brokenThisTurn = false;
    this.linesSincePrompt = 0;
  }

  // -------------------------------------------------------------------------
  // Keys
  // -------------------------------------------------------------------------

  private async readKey(timeoutMs?: number): Promise<string | null> {
    this.flushText();
    const scripted = this.macro.shift();
    if (scripted !== undefined) return scripted;
    const key = timeoutMs === undefined ? await this.keyboard.nextKey() : await this.keyboard.nextKeyOrTimeout(timeoutMs);
    this.menuPressed = key === MENU_KEY;
    if (key === null) return null;
    if (key === MENU_KEY) return Key.Pause;
    return this.inputMode === 'controller' ? controllerKeyFor(key) : key;
  }

  async waitKey(): Promise<string> {
    return (await this.readKey()) as string;
  }

  waitKeyOrTimeout(ms: number): Promise<string | null> {
    return this.readKey(ms);
  }

  flushKeys(): void {
    this.keyboard.flush();
    this.macro.length = 0;
  }

  queueKeys(keys: string[]): void {
    this.macro = [...keys];
  }

  private get promptMode(): 'keyboard' | 'controller' {
    return this.macro.length > 0 ? 'keyboard' : this.inputMode;
  }

  // -------------------------------------------------------------------------
  // Menus
  // -------------------------------------------------------------------------

  private async runMenu(
    title: string,
    options: MenuOption[],
    columns = 1,
    place?: MenuPlacement,
    cursor = 0,
    onCursor?: (option: MenuOption | undefined) => void,
  ): Promise<number> {
    const visible = options.filter((o) => !o.hidden);
    const room = this.frameShown ? 18 : 34; // over the map, or placed on the title screen (for the harvest)
    const menu = layoutMenu(
      i18n.ui(title, room),
      visible.map((o) => i18n.ui(o.label, room)),
      columns,
    );
    if (visible.some((o) => o.hint)) menu.hints = visible.map((o) => o.hint && (i18n.text(o.hint, 'hint', 38 * HINT_ROWS) ?? o.hint));
    if (visible.some((o) => o.hintColour)) menu.hintColours = visible.map((o) => o.hintColour);
    if (visible.some((o) => o.disabled)) menu.disabled = visible.map((o) => !!o.disabled);
    if (visible.some((o) => o.colour)) menu.colours = visible.map((o) => o.colour);
    if (place) this.placeMenu(menu, place);
    else if (cursor > 0 && cursor < menu.items.length) {
      menu.cursor = cursor;
      if (menu.cursor >= menu.visibleRows) menu.top = menu.cursor - menu.visibleRows + 1;
    }
    this.openMenu(menu);
    const feedback = !this.frameShown;
    const cards = this.frameShown && visible.some((o) => o.card);
    const watch = () => {
      if (cards) {
        this.showCard(translateCard(visible[menu.cursor]?.card ?? null));
        this.showMenuNow();
      }
      onCursor?.(visible[menu.cursor]);
    };
    watch();
    try {
      for (;;) {
        const key = await this.readKey();
        if (key === null) continue;
        if (this.menuPressed) {
          // MENU goes to the menu's quit entry, if it has one; on it already, MENU takes it.
          const quit = visible.findIndex((o) => QUIT_KEYS.includes(o.key) && !o.disabled);
          if (quit >= 0 && quit === menu.cursor) return options.indexOf(visible[quit]);
          if (quit >= 0) {
            menu.cursor = quit;
            if (quit < menu.top) menu.top = quit;
            if (quit >= menu.top + menu.visibleRows) menu.top = quit - menu.visibleRows + 1;
            this.showMenuNow();
            watch();
            continue;
          }
        }
        const action = applyMenuKey(menu, options, visible, key);
        if (action.kind === 'move') {
          if (feedback) this.sound(MENU_SOUNDS.move);
          this.showMenuNow();
          watch();
        } else if (action.kind === 'choose') {
          if (feedback) this.sound(MENU_SOUNDS.choose);
          return action.index;
        } else if (action.kind === 'back') {
          if (feedback) this.sound(MENU_SOUNDS.back);
          return -1;
        } else if (action.kind === 'refused') {
          this.sound(Sound.Error1);
        }
      }
    } finally {
      this.closeMenu();
      if (cards) this.showCard(null);
    }
  }

  private placeMenu(menu: MenuWindow, place: MenuPlacement): void {
    if (place.title !== undefined && place.title === menu.title) menu.title = i18n.ui(place.title, 18);
    const longest = Math.max(menu.title.length, ...menu.items.map((s) => s.length));
    if (menu.columns === 1) menu.width = Math.min(COLUMNS - 2, longest + 4);
    menu.y = place.row;
    menu.x = Math.floor((COLUMNS - menu.width) / 2);
    const available = ROWS - 1 - place.row - 2 - (menu.hints ? HINT_ROWS : 0);
    menu.visibleRows = Math.max(1, Math.min(menu.visibleRows, available));
    if (place.cursor !== undefined && place.cursor >= 0 && place.cursor < menu.items.length) {
      menu.cursor = place.cursor;
      if (menu.cursor >= menu.visibleRows) menu.top = menu.cursor - menu.visibleRows + 1;
    }
    if (!this.frameShown) this.black(1, place.row, COLUMNS - 2, menu.visibleRows + 2 + (menu.hints ? HINT_ROWS : 0));
  }

  /** Where a grid's short last row is laid across the window (upstream's spreadRow in menus.ts). */
  private spreadRow(menu: MenuWindow): number {
    const n = menu.items.length;
    const c = menu.columns;
    return menu.spreadLastRow && c > 1 && n % c !== 0 ? Math.floor(n / c) * c : -1;
  }

  /** Upstream's drawMenu (menus.ts), in cells: the window, its title, the items, the cursor bar, the hint. */
  private drawMenu(menu: MenuWindow): void {
    const { x, y, width } = menu;
    const height = menu.visibleRows + 2;
    this.black(x, y, width, height);
    for (let i = 1; i < width - 1; i++) {
      this.piece(Piece.Horizontal, x + i, y);
      this.piece(Piece.Horizontal, x + i, y + height - 1);
    }
    for (let j = 1; j < height - 1; j++) {
      this.piece(Piece.Vertical, x, y + j);
      this.piece(Piece.Vertical, x + width - 1, y + j);
    }
    this.piece(Piece.TopLeft, x, y);
    this.piece(Piece.TopRight, x + width - 1, y);
    this.piece(Piece.BottomLeft, x, y + height - 1);
    this.piece(Piece.BottomRight, x + width - 1, y + height - 1);
    const title = menu.title.slice(0, width - 4);
    this.drawText(title, x + Math.floor((width - title.length) / 2), y);

    const colWidth = Math.floor((width - 3) / menu.columns);
    const spread = this.spreadRow(menu);
    for (let row = 0; row < menu.visibleRows; row++) {
      for (let col = 0; col < menu.columns; col++) {
        const index = (menu.top + row) * menu.columns + col;
        if (index >= menu.items.length) continue;
        let px = x + 2 + col * colWidth;
        const py = y + 1 + row;
        let label = menu.items[index].slice(0, menu.columns > 1 ? colWidth - 1 : width - 4);
        if (spread >= 0 && index >= spread) {
          label = menu.items[index];
          if (index === menu.items.length - 1 && index > spread) px = x + 2 + (menu.columns - 1) * colWidth + 1 - label.length;
        }
        const tint = menu.disabled?.[index] ? '#707070' : menu.colours?.[index];
        if (index === menu.cursor) {
          // The cursor: the item inverted, from the cell before it, in the item's colour.
          const bar = tint ? rgb(tint) : WHITE;
          N.text(px - 1, py, ' ' + label, BLACK, bar);
        } else N.text(px, py, label, tint ? rgb(tint) : WHITE, BLACK);
      }
    }
    if (menu.top > 0) this.drawText('^', x + width - 2, y + 1);
    if ((menu.top + menu.visibleRows) * menu.columns < menu.items.length) this.drawText('v', x + width - 2, y + height - 2);

    const hint = menu.hints?.[menu.cursor];
    if (menu.hints) {
      this.black(1, y + height, 38, HINT_ROWS);
      if (hint) {
        const tint = menu.hintColours?.[menu.cursor];
        wrapText(hint, 38, HINT_ROWS).forEach((line, i) => {
          this.drawText(line, Math.max(1, 20 - Math.floor(line.length / 2)), y + height + i, tint);
        });
      }
    }
  }

  private openMenu(menu: MenuWindow): void {
    const x = menu.hints ? 1 : menu.x;
    const w = menu.hints ? COLUMNS - 2 : menu.width;
    const h = menu.visibleRows + 2 + (menu.hints ? HINT_ROWS : 0);
    if (this.underMenu >= 0) N.restore(this.underMenu); // never left behind
    this.underMenu = N.save(x * CELL, menu.y * CELL, w * CELL, Math.min(h, ROWS - menu.y) * CELL);
    this.menu = menu;
    this.showMenuNow();
  }

  private closeMenu(): void {
    this.menu = null;
    if (this.underMenu >= 0) N.restore(this.underMenu);
    this.underMenu = -1;
    if (!this.viewCovered) this.viewDirty = true;
  }

  private showMenuNow(): void {
    if (!this.menu) return;
    if (this.viewCovered) this.drawMenu(this.menu);
    else this.viewDirty = true;
  }

  // -------------------------------------------------------------------------
  // Pause, Settings, pages
  // -------------------------------------------------------------------------

  async showPause(): Promise<string | null> {
    if (this.pauseShown) return null;
    this.pauseShown = true;
    const byMenu = this.menuPressed; // opened with MENU: the cursor starts on the way out
    const release = holdCombatMark(this.world.combat);
    this.keyboard.pause('menu');
    try {
      return await this.settingsMenu('Paused', byMenu);
    } finally {
      this.keyboard.resume('menu');
      this.pauseShown = false;
      release();
    }
  }

  async showSettings(): Promise<void> {
    await this.settingsMenu('Settings');
  }

  /** Upstream's Tiles list: pick a set and switch to it, the cursor starting on the one in use. */
  private async chooseTiles(): Promise<void> {
    const options = TILE_SETS.map((name) => ({ key: '', label: name }));
    const current = Math.max(0, TILE_SETS.indexOf(this.gfx.name));
    const place: MenuPlacement | undefined = this.frameShown ? undefined : { row: 13, title: 'Tiles', cursor: current };
    const picked = await this.runMenu('Tiles', options, 1, place, current);
    if (picked >= 0 && this.useTiles(TILE_SETS[picked])) this.onSettingsChange?.();
  }

  /** Upstream's settings list: Visuals opens the tile sets straight away (upstream's Scanlines is not here). */
  private async settingsMenu(title: 'Settings' | 'Paused', quitFirst = false): Promise<string | null> {
    const w = this.world;
    const place: MenuPlacement | undefined = this.frameShown ? undefined : { row: 13, title };
    const resume: MenuOption[] = title === 'Paused' ? [{ key: 'E', label: 'Resume' }] : [];
    const canQuit = title === 'Paused' && w.onSurface && !w.combat;
    // Quit and save where the game allows it (the field loop saves, and main.ts then leaves for MinUI); elsewhere
    // (towns, castles, dungeons, a fight) this port's Quit (no save), the game as it was at the last door.
    const quit: MenuOption[] =
      title !== 'Paused' ? [] : canQuit ? [{ key: 'Q', label: 'Quit and save' }] : [{ key: 'X', label: 'Quit (no save)' }];
    const cheats: MenuOption[] = title === 'Paused' ? [{ key: 'C', label: 'Cheats' }] : [];
    let cursor = -1;
    for (;;) {
      const options: MenuOption[] = [
        ...resume,
        { key: 'A', label: `Auto combat: ${onOff(w.autoCombat)}` },
        { key: 'V', label: 'Visuals' },
        { key: 'P', label: 'Gameplay' },
        { key: 'U', label: 'Audio' },
        { key: 'L', label: `Language: ${i18n.LANGUAGE_NAMES[i18n.language()]}` },
        { key: 'G', label: 'Tips' },
        { key: 'H', label: 'Help' },
        ...cheats,
        ...quit,
        { key: 'B', label: 'Back' },
      ];
      if (cursor < 0) cursor = quitFirst ? Math.max(0, options.findIndex((o) => QUIT_KEYS.includes(o.key))) : 0;
      const picked = await this.runMenu(title, options, 1, place && { ...place, cursor }, cursor);
      if (picked < 0) return null;
      cursor = picked;
      switch (options[picked].key) {
        case 'E':
          return null;
        case 'Q':
          return 'Q';
        case 'X':
          if (await this.confirmQuit()) {
            N.log('u3: quit without saving (the last save stands)');
            N.quit(0);
            return null;
          }
          break;
        case 'A':
          w.autoCombat = !w.autoCombat;
          w.onAutoCombatChange?.();
          break;
        case 'V':
          await this.chooseTiles();
          break;
        case 'P':
          await this.gameplayMenu();
          break;
        case 'U':
          await this.audioMenu();
          break;
        case 'L': {
          // English, Castellano, round again; everything on the screen is laid out again in it
          const all = i18n.LANGUAGES;
          i18n.setLanguage(all[(all.indexOf(i18n.language()) + 1) % all.length]);
          this.redrawAll();
          break;
        }
        case 'G':
          await this.showTips();
          break;
        case 'H':
          await this.showHelp();
          break;
        case 'C': {
          const done = await this.cheatMenu();
          if (done) {
            this.updateStats(true);
            this.redrawMap();
            this.printWrapped(done);
          }
          break;
        }
        default:
          return null;
      }
      this.onSettingsChange?.();
    }
  }

  /** Quit (no save), asked again: what the game was at the last door is what comes back. */
  private async confirmQuit(): Promise<boolean> {
    const picked = await this.runMenu('Last save stays', [
      { key: 'Y', label: 'Quit' },
      { key: 'N', label: 'Back' },
    ]);
    return picked === 0;
  }

  private async settingsList(
    title: string,
    lines: () => MenuOption[],
    act: (key: string, place: MenuPlacement | undefined) => Promise<void> | void,
  ): Promise<void> {
    const place: MenuPlacement | undefined = this.frameShown ? undefined : { row: 13, title };
    let cursor = 0;
    for (;;) {
      const options: MenuOption[] = [...lines(), { key: 'B', label: 'Back' }];
      const picked = await this.runMenu(title, options, 1, place && { ...place, cursor }, cursor);
      if (picked < 0 || options[picked].key === 'B') return;
      cursor = picked;
      await act(options[picked].key, place);
      this.onSettingsChange?.();
    }
  }

  /** Upstream's Audio: the sound effects and their level, the music and its level, each level a dial heard as it turns. */
  private async audioMenu(): Promise<void> {
    const w = this.world;
    await this.settingsList(
      'Audio',
      () => [
        { key: 'S', label: `Sound FX: ${w.soundEnabled ? this.sounds.set : 'Off'}` },
        { key: 'F', label: `FX level: ${levelLabel(this.sounds.level)}` },
        { key: 'M', label: `Music: ${onOff(this.musicPlayer.enabled)}` },
        { key: 'U', label: `Music level: ${levelLabel(this.musicPlayer.level)}` },
      ],
      async (key, place) => {
        switch (key) {
          case 'S':
            // Standard, Lairware, Off, round again.
            if (!w.soundEnabled) {
              w.soundEnabled = true;
              this.sounds.set = 'Standard';
            } else if (this.sounds.set === 'Standard') {
              this.sounds.set = 'Lairware';
            } else {
              w.soundEnabled = false;
            }
            break;
          case 'M':
            this.musicPlayer.enabled = !this.musicPlayer.enabled; // the player stops or resumes the current track itself
            break;
          case 'F':
            // Each step is heard: a footstep at the new level, where sound effects are on.
            await this.dialLevel('FX level', this.sounds.level, place, (n) => {
              this.sounds.level = n;
              this.sound(MENU_SOUNDS.move);
            });
            break;
          case 'U':
            // The music is heard while the dial turns, though the Pause menu holds it.
            this.musicPlayer.hear(true);
            try {
              await this.dialLevel('Music level', this.musicPlayer.level, place, (n) => (this.musicPlayer.level = n));
            } finally {
              this.musicPlayer.hear(false);
            }
            break;
        }
      },
    );
  }

  /**
   * Upstream's level dial (FX level, Music level): up or right a step louder, down or left a step quieter, each step
   * taken up at once through `apply`, so it is heard as it turns. A keeps it; B puts back the level it started at.
   */
  private async dialLevel(title: string, start: number, place: MenuPlacement | undefined, apply: (n: number) => void): Promise<void> {
    let value = start;
    const label = () => `${i18n.ui(levelLabel(value)).padStart(4)}  ${i18n.ui('up/down', 12)}`;
    const menu = layoutMenu(title, [label()]);
    if (place) this.placeMenu(menu, { ...place, title });
    menu.cursor = -1;
    this.openMenu(menu);
    try {
      for (;;) {
        const key = await this.readKey();
        if (key === null) continue;
        if (key === Key.A || key === Key.Enter) return;
        if (key === Key.B || key === Key.Escape) {
          if (value !== start) apply(start);
          return;
        }
        let next = value;
        if (key === Key.Up || key === Key.Right) next = Math.min(LEVELS, value + 1);
        else if (key === Key.Down || key === Key.Left) next = Math.max(0, value - 1);
        if (next === value) continue;
        value = next;
        apply(value);
        menu.items[0] = label();
        this.showMenuNow();
      }
    } finally {
      this.closeMenu();
    }
  }

  private async gameplayMenu(): Promise<void> {
    const w = this.world;
    const named = (mode: string) => `${mode[0].toUpperCase()}${mode.slice(1)}`;
    await this.settingsList(
      'Gameplay',
      () => [
        ...(this.keyboard.lastSource === 'keyboard'
          ? [{ key: 'I', label: `Input: ${this.inputMode === 'controller' ? 'Controller' : 'Keyboard'}` }]
          : []),
        { key: 'P', label: `Poison kills: ${onOff(w.poisonKills)}` },
        { key: 'V', label: `Starving: ${named(w.starvation)}` },
        { key: 'X', label: `Balanced XP: ${onOff(w.balancedXp)}` },
        { key: 'R', label: `Timer: ${named(w.timer)}` },
        { key: 'S', label: `Battery saver: ${onOff(this.batterySaver)}` },
      ],
      (key) => {
        switch (key) {
          case 'I':
            this.inputMode = this.inputMode === 'controller' ? 'keyboard' : 'controller';
            this.onModeChange?.();
            break;
          case 'P':
            w.poisonKills = !w.poisonKills;
            break;
          case 'V':
            w.starvation = STARVATION_MODES[(STARVATION_MODES.indexOf(w.starvation) + 1) % STARVATION_MODES.length];
            break;
          case 'X':
            w.balancedXp = !w.balancedXp;
            break;
          case 'R':
            w.timer = TIMER_MODES[(TIMER_MODES.indexOf(w.timer) + 1) % TIMER_MODES.length];
            break;
          case 'S':
            this.batterySaver = !this.batterySaver;
            break;
        }
      },
    );
  }

  private openPage(): boolean {
    const wasCovered = this.viewCovered;
    this.viewCovered = true;
    if (!this.frameShown) {
      this.black(1, 1, COLUMNS - 2, ROWS - 2);
      for (let y = 1; y < 23; y++) this.piece(Piece.Vertical, 23, y);
      this.piece(Piece.TopTee, 23, 0);
      this.piece(Piece.BottomTee, 23, 23);
    }
    return wasCovered;
  }

  private closePage(wasCovered: boolean): void {
    this.viewCovered = wasCovered;
    this.redrawAll();
  }

  private drawPage(title: string, lines: string[], footer: string[], note = '', cursor = -1): void {
    title = i18n.ui(title, PAGE_WIDTH);
    footer = footer.map((f) => i18n.ui(f, PAGE_WIDTH));
    note = i18n.ui(note, PAGE_WIDTH);
    this.black(1, 0, 22, 23);
    for (let x = 1; x <= 22; x++) this.piece(Piece.Horizontal, x, 0);
    const t = title.slice(0, PAGE_WIDTH);
    const tx = 1 + Math.floor((22 - t.length) / 2);
    this.black(tx, 0, t.length, 1);
    this.drawText(t, tx, 0);
    lines.slice(0, PAGE_ROWS).forEach((line, i) => this.drawText(line.slice(0, PAGE_WIDTH), PAGE_LEFT, PAGE_TOP + i));
    if (cursor >= 0 && cursor < Math.min(lines.length, PAGE_ROWS)) this.invert(PAGE_LEFT - 1, PAGE_TOP + cursor, PAGE_WIDTH + 2, 1);
    if (note) this.drawText(note.slice(0, PAGE_WIDTH), PAGE_LEFT, PAGE_TOP + PAGE_ROWS);
    footer.forEach((line, i) => this.drawText(line.slice(0, PAGE_WIDTH), PAGE_LEFT, PAGE_TOP + PAGE_ROWS + 1 + i));
  }

  private async showHelp(): Promise<void> {
    const pages = helpPages(this.inputMode, this.gfx.name);
    const footer = this.inputMode === 'controller' ? ['A next  B close'] : ['Any key next  Esc'];
    const wasCovered = this.openPage();
    try {
      for (let index = 0; index < pages.length; ) {
        this.drawPage(pages[index].title, i18n.page(pages[index].lines, PAGE_WIDTH, 'help'), footer);
        const key = await this.readKey();
        if (key === Key.Escape || key === Key.B) break;
        index++;
      }
    } finally {
      this.closePage(wasCovered);
    }
  }

  async showJournal(): Promise<void> {
    const controller = this.inputMode === 'controller';
    const wasCovered = this.openPage();
    type Level = { title: string; lines?: JournalLine[]; text?: string[]; from?: JournalLine; selected: number; top: number };
    const stack: Level[] = [{ title: 'Journal', lines: journalTop(this.world), selected: 0, top: 0 }];
    try {
      for (;;) {
        const level = stack[stack.length - 1];
        const line = level.lines ? level.lines[level.selected] : level.from;
        let rows: string[];
        let cursor = -1;
        if (level.lines) {
          rows = level.lines.map((l) => i18n.ui(l.label, PAGE_WIDTH));
          if (level.selected < level.top) level.top = level.selected;
          if (level.selected >= level.top + PAGE_ROWS) level.top = level.selected - PAGE_ROWS + 1;
          cursor = level.selected - level.top;
        } else {
          rows = (level.text ?? []).flatMap((p, i) => [...(i ? [''] : []), ...wrapText(flat(i18n.text(p, 'journal', PAGE_WIDTH) ?? p), PAGE_WIDTH, 12)]);
          level.top = Math.max(0, Math.min(rows.length - PAGE_ROWS, level.top));
        }
        const opens = !!line?.open && !!level.lines;
        const inner = stack.length > 1;
        const footer = [controller ? 'Y hint' : 'H hint', ''];
        const note = !level.lines && rows.length > PAGE_ROWS ? 'Up/Down: scroll' : '';
        this.drawPage(level.title, rows.slice(level.top), footer, note, cursor);
        this.showCard(translateCard(line ? journalCard(line) : null));
        const key = await this.readKey();
        if (key === null) continue;
        if (key === Key.Escape || key === 'j' || key === 'J') break;
        if (key === Key.B || key === Key.Backspace || key === Key.Left) {
          if (inner) stack.pop();
          else if (key !== Key.Left) break;
        } else if (key === Key.Up || key === Key.Down) {
          const step = key === Key.Up ? -1 : 1;
          if (level.lines) level.selected = (level.selected + step + level.lines.length) % level.lines.length;
          else level.top += step;
        } else if (key === Key.A || key === Key.Enter || key === Key.Right) {
          const open = opens ? line?.open : undefined;
          if (open) stack.push({ title: open.title, lines: open.lines, text: open.text, from: line, selected: 0, top: 0 });
        } else if (line && (key === Key.Y || key === 'h' || key === 'H')) this.printWrapped(line.hint);
      }
    } finally {
      this.showCard(null);
      journalSnapshot(this.world);
      this.closePage(wasCovered);
    }
  }

  private async showTips(): Promise<void> {
    const wasCovered = this.openPage();
    let selected = 0;
    try {
      for (;;) {
        this.drawPage(
          'Tips',
          TIPS.map((t) => i18n.ui(t.topic, PAGE_WIDTH)),
          [],
          '',
          selected,
        );
        const key = await this.readKey();
        if (key === null) continue;
        if (key === Key.Escape || key === Key.B || key === Key.Backspace) break;
        if (key === Key.Up) selected = (selected + TIPS.length - 1) % TIPS.length;
        else if (key === Key.Down) selected = (selected + 1) % TIPS.length;
        else if ((key === Key.A || key === Key.Enter || key === Key.Right) && !(await this.readTip(TIPS[selected]))) break;
      }
    } finally {
      this.closePage(wasCovered);
    }
  }

  private async readTip(tip: Tip): Promise<boolean> {
    const shown: Tip = { topic: tip.topic, text: tip.text.map((p) => flat(i18n.text(p, 'tip', PAGE_WIDTH) ?? p)) };
    const pages = tipPages(shown, PAGE_WIDTH, PAGE_ROWS, wrapText);
    for (let index = 0; index < pages.length; ) {
      this.drawPage(tip.topic, pages[index], []);
      const key = await this.readKey();
      if (key === null) continue;
      if (key === Key.Escape) return false;
      if (key === Key.B || key === Key.Backspace || key === Key.Left) return true;
      if (key === Key.A || key === Key.Enter || key === Key.Right) index++;
    }
    return true;
  }

  private printWrapped(text: string): void {
    this.flushText();
    this.printRaw('\n');
    const t = i18n.text(text, 'text', TEXT_RIGHT - TEXT_LEFT) ?? text;
    for (const line of wrapText(t, TEXT_RIGHT - TEXT_LEFT, TEXT_BOTTOM - TEXT_TOP - 2)) this.printRaw(`${line}\n`);
  }

  /**
   * Upstream's map page (worldMap.ts): over the whole screen until closed; no turn passes. The page fills the map's
   * box - a map of 64 squares at 5.5 pixels in the tile set's tiles over Sosaria's chart (chart.ts, baked), or a
   * dungeon's level as its auto-map - and the boxes beside it are its legend. The d-pad moves between the marks, A
   * opens the map of a town or castle the party has been in and B comes back from it, Y comes back to the party,
   * X turns to the next map, and B on the first page, Escape or # closes. The party blinks.
   */
  async showMap(): Promise<void> {
    const { world } = this;
    const controller = this.inputMode === 'controller';
    const wasCovered = this.openPage();
    const pages = mapPages(world);
    const back: MapPage[] = [];
    let turned = 0;
    let page = pages[0];
    let marks: MapMark[] = [];
    let selected = 0;
    const show = (next: MapPage) => {
      page = next;
      marks = marksOn(world, page);
      selected = 0;
      if (page.kind === 'map') this.mapArt(page.id, marks);
    };
    show(page);
    // The whole page after a key; between keys (the party's blink) only the art, the party's box and the cursor.
    const paint = (legend: boolean) =>
      this.paintWorldMap(page, marks, selected, { back: back.length > 0, more: pages.length > 1, controller }, N.now(), legend);
    let legend = true;
    try {
      for (;;) {
        paint(legend);
        const key = await this.readKey(175);
        legend = key !== null;
        if (key === null) continue;
        const letter = key.length === 1 ? key.toLowerCase() : '';
        if (key === Key.Escape || key === Key.Pause || key === '#') break;
        if (key === Key.B || key === Key.Backspace) {
          if (back.length === 0) {
            if (key === Key.B) break;
            continue;
          }
          show(back.pop()!);
        } else if (key === Key.Up || key === Key.Down || key === Key.Left || key === Key.Right) {
          const dir: Direction = key === Key.Up ? 'up' : key === Key.Down ? 'down' : key === Key.Left ? 'left' : 'right';
          const wraps = page.kind === 'map' && (page.id === MapId.Sosaria || page.id === MapId.Ambrosia);
          selected = stepMark(marks, selected, dir, page.kind === 'map' ? MAP_SIDE : 16, wraps);
        } else if (key === Key.Y || key === Key.Space || letter === 'y') {
          selected = Math.max(
            0,
            marks.findIndex((m) => m.kind === 'party' || m.party),
          );
        } else if (key === Key.X || letter === 'x') {
          back.length = 0;
          turned = (turned + 1) % pages.length;
          show(pages[turned]);
        } else if (key === Key.A || key === Key.Enter) {
          const opens = marks[selected]?.opens;
          if (opens !== undefined) {
            back.push(page);
            show({ kind: 'map', id: opens });
          }
        }
      }
    } finally {
      this.closePage(wasCovered);
    }
  }

  /**
   * Upstream's mapArt: what the party has seen of a map, square by square in the tile set's tiles (the ground under
   * anyone standing on it), over Sosaria's chart or, elsewhere, the dark; with the page's marks that never change
   * while it is open (the signs of places not yet seen, the moongates' moons), composed once into a sprite.
   */
  private mapArt(id: number, marks: MapMark[]): void {
    const { world } = this;
    const sq = (22 * CELL) / MAP_SIDE;
    const size = Math.round(sq * MAP_SIDE);
    const state = id === MapId.Sosaria ? world.surface : id === world.current.id ? world.current : world.loadMapState(id);
    if (id !== MapId.Sosaria || !N.picture('graphics/Standard-Chart.png', CELL, CELL, size, size)) N.fill(CELL, CELL, size, size, BLACK);
    for (let y = 0; y < MAP_SIDE; y++) {
      const y0 = Math.floor(y * sq);
      const y1 = Math.floor((y + 1) * sq);
      for (let x = 0; x < MAP_SIDE; x++) {
        if (!world.autoMap.squareSeen(id, x, y)) continue;
        const someone = state.monsters.at(x, y);
        const value = someone >= 0 ? state.monsters.tileUnder(someone) : state.tiles[y * MAP_SIDE + x];
        const x0 = Math.floor(x * sq);
        this.gfx.drawSquare((value >> 2) * 2, CELL + x0, CELL + y0, Math.floor((x + 1) * sq) - x0, y1 - y0);
      }
    }
    for (const m of marks) {
      if (m.unseen) this.drawPlaceSign(CELL + m.x * sq + sq / 2, CELL + m.y * sq + sq / 2, sq, m.kind === 'castle');
    }
    for (const m of marks) {
      if (m.kind === 'moongate' && m.phase !== undefined) this.drawMoonMark(CELL + m.x * sq + sq / 2, CELL + m.y * sq + sq / 2, sq * 0.9, m.phase);
    }
    N.spriteCapture(MAP_ART_SPRITE, CELL, CELL, size, size);
  }

  /** Upstream's paintWorldMap: the page, its marks and the cursor, and the legend beside it. */
  private paintWorldMap(
    page: MapPage,
    marks: MapMark[],
    selected: number,
    can: { back: boolean; more: boolean; controller: boolean },
    time: number,
    legend: boolean,
  ): void {
    const { world } = this;
    const cell = CELL;
    const dungeon = page.kind === 'dungeon';
    if (dungeon) this.black(1, 1, 22, 22);
    const level = dungeon ? wholeLevel(world) : null;
    const sq = level ? cell : (22 * cell) / MAP_SIDE;
    const [left, top] = level
      ? [cell + Math.round(((22 - level.cols) * cell) / 2), cell + Math.round(((22 - level.rows) * cell) / 2)]
      : [cell, cell];
    if (level) this.paintAutoMap((i, j) => level.at(i, j), [0, 0], [level.cols, level.rows], [left, top], level.party);
    else N.sprite(MAP_ART_SPRITE, cell, cell); // the art, with the signs and the moongates' moons (mapArt)
    const corner = (m: MapMark) => {
      const [x, y] = level && m.kind === 'party' ? level.party : [m.x, m.y];
      return [left + x * sq, top + y * sq];
    };
    // The party, blinking: a white box round its square.
    const party = marks.find((m) => m.kind === 'party' || m.party);
    if (party && Math.floor(time / 350) % 2 === 0) {
      const [x, y] = corner(party);
      const lw = Math.max(2, Math.round(sq / 5));
      const [bx, by, bs] = [Math.round(x - 1 - lw / 2), Math.round(y - 1 - lw / 2), Math.round(sq + 2 + lw)];
      N.fill(bx, by, bs, lw, WHITE);
      N.fill(bx, by + bs - lw, bs, lw, WHITE);
      N.fill(bx, by, lw, bs, WHITE);
      N.fill(bx + bs - lw, by, lw, bs, WHITE);
    }
    // The cursor: brackets round the mark it is on, three squares across, in the frame's two edge colours (upstream's).
    const chosen = marks[selected];
    const places = marks.length > 1;
    if (chosen && places) {
      const [x, y] = corner(chosen);
      const r = sq * 1.5;
      const [cx, cy] = [x + sq / 2, y + sq / 2];
      const band = Math.max(1, Math.round((2 * cell) / 32));
      const [light, dark] = N.chrome();
      const inward = [dark, light];
      const t = band * inward.length;
      const arm = Math.max(t * 2, Math.round(r * 0.7));
      const [l, tp] = [Math.round(cx - r), Math.round(cy - r)];
      const [right, bottom] = [Math.round(cx + r) - t, Math.round(cy + r) - t];
      for (const [sx, sy] of [
        [l, tp],
        [right, tp],
        [l, bottom],
        [right, bottom],
      ]) {
        const [atLeft, atTop] = [sx === l, sy === tp];
        const across = atTop ? inward : [...inward].reverse();
        const down = atLeft ? inward : [...inward].reverse();
        const ax = atLeft ? sx + t : sx + t - arm;
        const ay = atTop ? sy + t : sy + t - arm;
        for (let k = 0; k < inward.length; k++) {
          N.fill(ax, sy + k * band, arm - t, band, across[k]);
          N.fill(sx + k * band, ay, band, arm - t, down[k]);
        }
        for (let dy = 0; dy < t; dy++) {
          for (let dx = 0; dx < t; dx++) {
            const fromSide = atLeft ? dx : t - 1 - dx;
            const fromEnd = atTop ? dy : t - 1 - dy;
            const [bands, at] = fromEnd < fromSide ? [across, dy] : [down, dx];
            N.fill(sx + dx, sy + dy, 1, 1, bands[Math.floor(at / band)]);
          }
        }
      }
    }
    // The legend, in one box beside the map's: drawn again only when something in it can have changed.
    if (!legend) return;
    const LEFT = 24;
    const WIDTH = 15;
    this.black(LEFT, 1, WIDTH + 1, 23);
    for (let x = LEFT; x < 39; x++) {
      this.piece(Piece.Horizontal, x, 0);
      this.piece(Piece.Horizontal, x, 23);
    }
    for (let y = 1; y < 23; y++) {
      this.piece(Piece.Vertical, 23, y);
      this.piece(Piece.Vertical, 39, y);
    }
    this.piece(Piece.TopTee, 23, 0);
    this.piece(Piece.BottomTee, 23, 23);
    this.piece(Piece.TopRight, 39, 0);
    this.piece(Piece.BottomRight, 39, 23);
    const centred = (text: string, row: number, colour?: string) => this.drawText(text, LEFT + Math.floor((WIDTH - text.length) / 2), row, colour);
    const grey = '#b0b0b0';
    wrapText(i18n.ui(pageTitle(world, page), WIDTH * 2), WIDTH, 2).forEach((line, i) => centred(line, 1 + i));
    let row = 4;
    if (chosen) {
      for (const line of wrapText(i18n.ui(chosen.label, WIDTH * 3), WIDTH, 3)) this.drawText(line, LEFT, row++);
      for (const line of wrapText(i18n.ui(chosen.detail, WIDTH * 2), WIDTH, 2)) this.drawText(line, LEFT, row++, grey);
      if (chosen.kind === 'moongate' && chosen.phase !== undefined) this.drawMoonMark((LEFT + 1) * cell, (row + 0.6) * cell, cell * 0.55, chosen.phase);
    }
    const keys = can.controller
      ? [
          places ? 'D-pad: places' : '',
          chosen?.opens !== undefined ? 'A: its map' : '',
          places ? 'Y: the party' : '',
          can.more ? 'X: next map' : '',
          can.back ? 'B: back' : 'B: close',
        ]
      : [
          places ? 'Arrows: places' : '',
          chosen?.opens !== undefined ? 'Enter: its map' : '',
          places ? 'Space: party' : '',
          can.more ? 'X: next map' : '',
          can.back ? 'Bksp: back' : 'Esc: close',
        ];
    keys.filter(Boolean).forEach((line, i, all) => this.drawText(i18n.ui(line, WIDTH), LEFT, 23 - all.length + i, grey));
  }

  /** chart.ts drawPlaceSign: a town a ring about a dot, a castle a square about a dot, in the chart's ink. */
  private drawPlaceSign(cx: number, cy: number, sq: number, castle: boolean): void {
    const r = sq * 0.8;
    const lw = Math.max(1.5, sq * 0.22);
    if (castle) {
      const w = Math.max(1, Math.round(lw));
      const [x0, y0, s] = [Math.round(cx - r - lw / 2), Math.round(cy - r - lw / 2), Math.round(2 * r + lw)];
      N.fill(x0, y0, s, w, INK);
      N.fill(x0, y0 + s - w, s, w, INK);
      N.fill(x0, y0, w, s, INK);
      N.fill(x0 + s - w, y0, w, s, INK);
    } else N.circle(cx, cy, r, lw, INK);
    N.circle(cx, cy, Math.max(1.2, sq * 0.24), 0, INK);
  }

  /** Upstream's drawMoonMark: the moon (Trammel's `phase`) that opens a gate, in a round frame, centred on (x, y). */
  private drawMoonMark(x: number, y: number, radius: number, phase: number): void {
    const style = MOON_STYLES[this.gfx.name] ?? MOON_STYLES.Standard;
    const [lit, dark] = [rgb(style.trammel), rgb(style.dark)];
    const size = radius * 2;
    for (let py = Math.floor(y - radius); py < Math.ceil(y + radius); py++) {
      for (let px = Math.floor(x - radius); px < Math.ceil(x + radius); px++) {
        const [dx, dy] = [px + 0.5 - x, py + 0.5 - y];
        if (dx * dx + dy * dy > radius * radius) continue; // clipped to the circle
        // The 16-pixel moon (moonArt.ts) scaled to the circle; off its disc the painted strip is black.
        const on = moonPixel(phase & 7, Math.floor(((px - (x - radius)) * 16) / size), Math.floor(((py - (y - radius)) * 16) / size));
        N.fill(px, py, 1, 1, on === null ? BLACK : on ? lit : dark);
      }
    }
    N.circle(x, y, radius, Math.max(2, CELL / 12), 0xf0e0a0);
  }

  private async cheatMenu(): Promise<string> {
    const cheats = CHEATS.filter((c) => c.available(this.world));
    const options: MenuOption[] = [...cheats.map((c) => ({ key: c.key, label: c.label })), { key: 'B', label: 'Back' }];
    const picked = await this.runMenu('Cheats', options, 1, { row: 8, title: 'Cheats' });
    if (picked < 0 || picked >= cheats.length) return '';
    return await cheats[picked].apply(this.world, this);
  }

  // -------------------------------------------------------------------------
  // Semantic prompts
  // -------------------------------------------------------------------------

  async chooseFromList(options: MenuOption[], place?: MenuPlacement): Promise<string> {
    const picked = await this.runMenu(place?.title ?? 'Choose', options, 1, place);
    return picked < 0 ? '' : options[picked].key;
  }

  async allocatePoints(labels: string[], total: number, min: number, max: number, place: MenuPlacement): Promise<number[] | null> {
    const n = labels.length;
    const values = labels.map((_, i) => Math.floor(total / n) + (i < total % n ? 1 : 0));
    const left = () => total - values.reduce((a, b) => a + b, 0);
    labels = labels.map((l) => i18n.ui(l, 8));
    const width = Math.max(...labels.map((l) => l.length));
    const items = () => [...labels.map((l, i) => `${l.padEnd(width)}  < ${String(values[i]).padStart(2)} >`), i18n.ui('O.K.', 8)];
    const hints = () => {
      const hint = i18n.ui(left() > 0 ? `${left()} points left to spend` : 'All points spent', 38);
      return [...labels.map(() => hint), left() === 0 ? i18n.ui('Press A or Enter to accept', 38) : hint];
    };
    const menu = layoutMenu(place.title, items(), 1);
    menu.hints = hints();
    this.placeMenu(menu, place);
    this.openMenu(menu);
    try {
      for (;;) {
        const key = await this.readKey();
        if (key === null) continue;
        if (key === Key.Left || key === Key.Right) {
          if (menu.cursor < n) {
            const delta = key === Key.Right ? 1 : -1;
            const next = Math.max(min, Math.min(max, values[menu.cursor] + delta));
            if (delta > 0 && left() <= 0) this.sound(Sound.Error1);
            else values[menu.cursor] = next;
            menu.items = items();
            menu.hints = hints();
            this.showMenuNow();
          }
          continue;
        }
        if (moveCursor(menu, key)) {
          this.showMenuNow();
          continue;
        }
        if (key === Key.A || key === Key.Enter) {
          if (menu.cursor < n) {
            menu.cursor++;
            this.showMenuNow();
            continue;
          }
          if (left() === 0) return values;
          continue;
        }
        if (key === Key.B || key === Key.Escape) return null;
      }
    } finally {
      this.closeMenu();
    }
  }

  async waitCommand(scope: CommandScope, timeoutMs?: number): Promise<string | null> {
    this.prompting = scope;
    try {
      return await this.readCommand(scope, timeoutMs);
    } finally {
      this.prompting = null;
    }
  }

  private async readCommand(scope: CommandScope, timeoutMs?: number): Promise<string | null> {
    this.setPanelLine('hp');
    let left = timeoutMs;
    for (;;) {
      const asked = this.keyboard.activeTime();
      const key = await this.readKey(left);
      if (key === null || this.promptMode === 'keyboard') return key;
      if (DIRECTION_KEYS.includes(key)) return key;
      const shortcuts = BUTTON_SHORTCUTS[scope];
      if (key === Key.B) return shortcuts.B;
      if (key === Key.X) return shortcuts.X;
      if (key === Key.Y) return shortcuts.Y;
      if (key !== Key.A) return key;
      if (left !== undefined) left = Math.max(0, left - (this.keyboard.activeTime() - asked));
      const c = this.world.combat;
      const fading = c && c.markedFor > 0 && !c.markedFrozenAt ? c : null;
      if (fading) fading.markedFrozenAt = performance.now();
      const options = commandMenu(this.world, scope, COMMAND_MENUS[scope]);
      const picked = await this.runMenu('Command', options, 1, undefined, 0, (o) => this.setPanelLine(PANEL_LINES[o?.key ?? ''] ?? 'hp'));
      if (picked >= 0) return options[picked].key;
      this.setPanelLine('hp');
      if (fading) {
        fading.markedAt += performance.now() - fading.markedFrozenAt;
        fading.markedFrozenAt = 0;
      }
    }
  }

  async chooseMember(only?: number[], preferred?: number): Promise<number> {
    const offered = [0, 1, 2, 3].filter((m) => this.world.party.memberSlot(m) >= 0 && (!only || only.includes(m)));
    if (!this.frameShown) return this.chooseMemberByKey();
    this.borderPrompt(this.promptMode === 'controller' ? 'Who? B: Cancel' : 'Who? Esc Cancel');
    let at = preferred === undefined ? 0 : Math.max(0, offered.indexOf(preferred));
    let n = 0;
    try {
      for (;;) {
        this.selectedMember = offered[at] ?? -1;
        this.updateStats();
        const key = await this.waitKey();
        if (key === Key.Escape || key === Key.B) break;
        if (key >= '1' && key <= '4' && key.length === 1) {
          n = Number(key);
          break;
        }
        if (!offered.length) continue;
        if (key === Key.Up) at = (at + offered.length - 1) % offered.length;
        else if (key === Key.Down) at = (at + 1) % offered.length;
        else if (key === Key.Enter || key === Key.A) {
          n = offered[at] + 1;
          break;
        }
      }
    } finally {
      this.selectedMember = -1;
      this.updateStats();
      this.restoreBorder();
    }
    this.print(n ? `${n}\n` : ' \n');
    return n;
  }

  private async chooseMemberByKey(): Promise<number> {
    const key = (await this.waitKey()).toUpperCase();
    this.print(key.length === 1 && key >= ' ' ? key : ' ');
    this.print('\n');
    return key.charCodeAt(0) - '0'.charCodeAt(0);
  }

  private borderPrompt(label: string): void {
    for (let x = 1; x <= 22; x++) this.piece(Piece.Horizontal, x, 23);
    const text = i18n.ui(label, 22).slice(0, 22);
    const x = 1 + Math.floor((22 - text.length) / 2);
    this.black(x, 23, text.length, 1);
    this.drawText(text, x, 23);
  }

  private restoreBorder(): void {
    for (let x = 1; x <= 22; x++) this.piece(Piece.Horizontal, x, 23);
    this.showWind();
  }

  async chooseDirection(allowNone: boolean, allowDiagonal: boolean): Promise<string | null> {
    const accepted = allowDiagonal ? [...DIRECTION_KEYS, '1', '2', '3', '4', '6', '7', '8', '9'] : [...DIRECTION_KEYS, '2', '4', '6', '8'];
    this.borderPrompt(this.promptMode === 'controller' ? 'Direction? B: Cancel' : 'Direction? Esc Cancel');
    try {
      for (;;) {
        const key = await this.waitKey();
        if (accepted.includes(key)) return key;
        if (allowNone && (key === Key.Space || key === Key.A)) return Key.Space;
        if (key === Key.B || key === Key.Escape) return null;
      }
    } finally {
      this.restoreBorder();
    }
  }

  async chooseOption(options: MenuOption[], echo: 'none' | 'key' | 'line', place?: MenuPlacement): Promise<string> {
    let key = '';
    for (;;) {
      if (this.promptMode === 'controller') {
        const picked = await this.runMenu(place?.title ?? 'Choose', options, 1, place);
        key = picked < 0 ? '' : options[picked].key;
        break;
      }
      const k = (await this.waitKey()).toUpperCase();
      if (k === Key.Escape) break;
      const hit = options.find((o) => o.key === k);
      if (hit?.disabled) {
        this.sound(Sound.Error1);
        continue;
      }
      if (hit) {
        key = k;
        break;
      }
    }
    if (echo !== 'none') this.print(key || ' ');
    if (echo === 'line') this.print('\n');
    return key;
  }

  private async readLine(x: number, y: number, maxChars: number, numbersOnly: boolean, echo: (s: string) => void): Promise<string> {
    let text = '';
    let frame = 0;
    for (;;) {
      echo(text);
      const cx = x + text.length;
      let key: string | null = null;
      while (key === null) {
        frame = (frame + 1) % 7;
        if (cx < COLUMNS) N.piece(frame, 1, cx, y);
        key = await this.keyboard.nextKeyOrTimeout(120);
      }
      if (cx < COLUMNS) this.drawText(' ', cx, y);
      if (key === Key.Enter || key === Key.Escape) return text;
      if (key === Key.Backspace) {
        text = text.slice(0, -1);
        continue;
      }
      if (key.length !== 1 || key < ' ') continue;
      if (numbersOnly && (key < '0' || key > '9')) continue;
      if (text.length < maxChars) text += key;
    }
  }

  async inputText(maxChars: number, numbersOnly: boolean, words?: string[]): Promise<string> {
    this.flushText();
    const x = this.cursorX;
    const y = this.cursorY;
    let result: string;
    if (this.inputMode === 'controller') result = await this.controllerInput(maxChars, numbersOnly, words);
    else result = await this.readLine(x, y, maxChars, numbersOnly, (s) => this.drawText((s + '   ').slice(0, maxChars + 1), x, y));
    this.cursorX = x;
    // Echoed as shown (a chosen word in Spanish), given to the game as it checks it (English)
    this.printRaw(numbersOnly ? result : i18n.shownWord(i18n.gameWord(result)));
    return numbersOnly ? result : i18n.gameWord(result);
  }

  async inputTextAt(x: number, y: number, maxChars: number, numbersOnly: boolean): Promise<string> {
    if (this.inputMode === 'controller') {
      const result = await this.controllerInput(maxChars, numbersOnly, undefined, y - 1);
      this.drawText((result + ' ').padEnd(maxChars + 1), x, y);
      return result;
    }
    return this.readLine(x, y, maxChars, numbersOnly, (s) => this.drawText((s + ' ').padEnd(maxChars + 1), x, y));
  }

  private async controllerInput(maxChars: number, numbersOnly: boolean, words?: string[], row?: number): Promise<string> {
    if (numbersOnly) {
      const max = Math.pow(10, maxChars) - 1;
      let value = 0;
      const updown = i18n.ui('up/down', 12);
      const menu = layoutMenu(i18n.ui('Amount', 18), [`${String(0).padStart(maxChars, ' ')}  ${updown}`]);
      menu.cursor = -1;
      this.openMenu(menu);
      const show = () => {
        menu.items[0] = `${String(value).padStart(maxChars, ' ')}  ${updown}`;
        this.showMenuNow();
      };
      try {
        for (;;) {
          const key = await this.readKey();
          if (key === Key.Up) value = Math.min(max, value + 1);
          else if (key === Key.Down) value = Math.max(0, value - 1);
          else if (key === Key.Right) value = Math.min(max, value + 10);
          else if (key === Key.Left) value = Math.max(0, value - 10);
          else if (key === Key.A) return String(value);
          else if (key === Key.B) return '';
          else if (key !== null && key >= '0' && key <= '9') value = Math.min(max, value * 10 + Number(key));
          show();
        }
      } finally {
        this.closeMenu();
      }
    }
    if (words) {
      const none = cardWrap('None learnt yet. Townsfolk say them: walk into everyone.').map((text) => ({ text }));
      const options = words.length
        ? words.map((w) => ({ key: w[0], label: i18n.shownWord(w), card: wordCard(w) }))
        : [{ key: '-', label: 'None known', disabled: true, card: { title: 'Words', lines: none } }];
      const picked = await this.runMenu('Word', options);
      return picked < 0 ? '' : (words[picked] ?? '');
    }
    const keys = OSK_KEYS;
    let text = '';
    let cursor = 0;
    for (;;) {
      const menu = layoutKeyboard(text ? i18n.asIs(text) : i18n.translating() ? i18n.ui('Type (keyboard)', 18) : 'Type');
      menu.items = menu.items.map((k) => (k.length > 1 ? i18n.ui(k, 4) : k)); // DEL, DONE
      if (row !== undefined) this.placeMenu(menu, { row, title: menu.title });
      menu.cursor = cursor;
      this.openMenu(menu);
      let picked = -1;
      try {
        for (;;) {
          const key = await this.readKey();
          if (key === null) continue;
          if (moveCursor(menu, key)) {
            this.showMenuNow();
            continue;
          }
          if (key === Key.A) {
            picked = menu.cursor;
            break;
          }
          if (key === Key.B) {
            picked = keys.indexOf(OSK_DELETE);
            break;
          }
          if (key === Key.X || key === Key.Y) {
            picked = keys.indexOf(OSK_DONE);
            break;
          }
          if (key.length === 1 && key >= ' ') {
            text = (text + key).slice(0, maxChars);
            break;
          }
        }
      } finally {
        cursor = menu.cursor;
        this.closeMenu();
      }
      if (picked < 0) continue;
      const k = keys[picked];
      if (k === OSK_DONE) return text;
      if (k === OSK_DELETE) {
        if (!text) return '';
        text = text.slice(0, -1);
      } else if (text.length < maxChars) text += k;
    }
  }

  sound(name: string): void {
    if (!this.world.soundEnabled) return;
    this.lastSound = name;
    this.sounds.play(name);
  }

  music(track: number): void {
    this.musicPlayer.play(track);
  }

  pause(ms: number): Promise<void> {
    this.flushText();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // -------------------------------------------------------------------------
  // Map viewport (text mode)
  // -------------------------------------------------------------------------

  redrawMap(): void {
    this.viewCovered = false;
    this.view = buildViewport(this.world);
    recordView(this.world, this.view);
    this.viewDirty = true;
  }

  clearTiles(): void {
    this.view = null;
    this.viewCovered = true;
    this.black(1, 1, 22, 22);
  }

  private frame(time: number): void {
    if (this.stepDue || time - this.lastFrame >= ANIMATION_INTERVAL_MS - STEP_SLACK_MS) {
      this.stepDue = false;
      this.lastFrame = time;
      this.gfx.tick();
      if (!this.viewCovered) this.dirty = true; // painted below, in this frame
    }
    if (this.viewDirty && !this.viewCovered) {
      this.paintViewport();
      this.drawPulse();
      this.viewDirty = false;
      if (this.menu) this.drawMenu(this.menu);
    }
    this.nextStep(time);
  }

  /**
   * Upstream's partyStyle: how the party on foot is drawn here. 'grid' is the 2x2 of members (Standard, overworld),
   * 'line' the leader with the others following in a line (Standard in towns and castles, Nintendo everywhere),
   * 'symbol' the Apple II's single figure.
   */
  private get partyStyle(): 'grid' | 'line' | 'symbol' {
    if (this.gfx.name === 'Nintendo') return 'line';
    if (this.gfx.name === 'Standard') return this.world.inTownOrCastle ? 'line' : 'grid';
    return 'symbol';
  }

  /** Upstream's paintViewport: the cached viewport in tiles, or the dungeon. */
  private paintViewport(): void {
    const { world, gfx } = this;
    const inDungeon = world.party.location === Location.Dungeon && !world.combat;
    const overlay = inDungeon && world.mapMode !== 'off'; // small: the 5x5 map; full: the small first-person view
    if (this.overlayShown && !overlay) {
      // The overlay has gone: bring back the text it was covering.
      this.overlayShown = false;
      this.redrawTextArea();
    }
    if (inDungeon) {
      this.paintDungeon();
      return;
    }
    if (!this.view) return;
    const tile = CELL * 2;
    for (let i = 0; i < this.view.cells.length; i++) {
      const c = this.view.cells[i];
      const dx = CELL + (i % VIEW_SIZE) * tile;
      const dy = CELL + Math.floor(i / VIEW_SIZE) * tile;
      gfx.drawShape(c.base, dx, dy, tile);
      const style = this.partyStyle;
      if (c.follower !== undefined && style === 'line') this.drawMember(c.follower, dx, dy, tile);
      if (c.hit && this.gfx.name !== 'Standard') {
        // The Apple II way: the ball's "HIT" frame replaces whatever was hit.
        gfx.drawShape(c.hit.shape, dx, dy, tile, { masked: true, altFrame: true });
        continue;
      }
      if (c.party && style !== 'symbol') this.drawParty(dx, dy, tile, style);
      else if (c.overlay !== undefined) gfx.drawShape(c.overlay, dx, dy, tile, { masked: true, flip: c.flip, altFrame: c.altFrame });
      if (c.hit) this.drawBurst(dx, dy, tile, c.hit.frame); // Standard's red burst over what was hit
    }
    this.markActiveMember();
  }

  private drawParty(dx: number, dy: number, tile: number, style: 'grid' | 'line'): void {
    const { world } = this;
    if (style === 'line') {
      const leader = [0, 1, 2, 3].find((m) => world.party.memberSlot(m) >= 0 && world.memberAlive(m));
      if (leader !== undefined) this.drawMember(leader, dx, dy, tile);
      return;
    }
    const q = tile / 2;
    for (let m = 0; m < 4; m++) {
      if (world.party.memberSlot(m) < 0) continue;
      this.drawMember(m, dx + (m % 2) * q, dy + Math.floor(m / 2) * q, q);
    }
  }

  /** One member's class figure: green if poisoned, nothing if dead or ashes. */
  private drawMember(m: number, x: number, y: number, size: number): void {
    const p = this.world.member(m);
    if (p.status === 'D' || p.status === 'A') return;
    const shape = memberShape(this.world, p.classLetter);
    this.gfx.drawShape(shape, x, y, size, { masked: true, flags: p.status === 'P' ? TILE_GREEN : 0 });
  }

  /** Upstream's drawBurst: a red burst growing over three frames, on the 16-pixel grid of the era's tiles. */
  private drawBurst(dx: number, dy: number, tile: number, frame: number): void {
    const gp = tile / 16;
    const radius = [0, 2.6, 4.6, 6.8][frame] ?? 6.8;
    const inner = frame === 3 ? 4.6 : frame === 2 ? 3.0 : 0;
    for (let py = 0; py < 16; py++) {
      for (let px = 0; px < 16; px++) {
        const d = Math.hypot(px - 7.5, py - 7.5);
        if (d > radius) continue;
        if (frame === 3 && d <= inner) continue;
        N.fill(dx + px * gp, dy + py * gp, gp, gp, d <= inner ? 0xa01818 : d > radius - 1.2 ? 0xff5040 : 0xe02020);
      }
    }
  }

  /**
   * Upstream's markActiveMember: in combat, a rounded outline two game pixels wide just outside the tile of the
   * member whose turn it is, white fading to grey over the time the member has (the outline doubles as the timer).
   */
  private markActiveMember(): void {
    const c = this.world.combat;
    if (!c || c.markedMember < 0) return;
    const me = c.members[c.markedMember];
    if (me.x > 10 || me.y > 10) return;
    const tile = 2 * CELL;
    const gamePixel = tile / 16;
    const width = 2 * gamePixel;
    const now = c.markedFrozenAt || performance.now();
    const elapsed = c.markedFor > 0 ? (now - c.markedAt) / c.markedFor : 0;
    const [r, g, b] = markerColour(displayOf(this.gfx.name), elapsed);
    // The canvas strokes a rounded rectangle centred on the tile's edge plus half the line: the ring covers the
    // `width` pixels just outside the tile, its corners rounded 3 game pixels on the path, so 4 outside, 2 inside.
    const x = (1 + 2 * me.x) * CELL - width;
    const y = (1 + 2 * me.y) * CELL - width;
    N.ring(x, y, tile + 2 * width, tile + 2 * width, width, 3 * gamePixel + width / 2, (r << 16) | (g << 8) | b, CELL, CELL, 22 * CELL, 22 * CELL);
  }

  /**
   * Upstream's dungeon branch of paintViewport: the first-person view (lit by a torch) in the window, with the
   * auto-map's 5x5 overlay beside the messages (map mode small); or the level top down in the window and the view
   * small in the overlay's place (full).
   */
  private paintDungeon(): void {
    const { world } = this;
    const lit = world.dungeon.torch > 0;
    const secret = secretMessage(world);
    const view = lit && this.dungeonView.render(buildDungeonView(world), world.dungeon.torch, i18n.secretBand(secret ? world.resources.strings.Messages.indexOf(secret) : -1));
    if (world.mapMode === 'full') {
      this.overlayShown = true;
      this.black(1, 1, 22, 22);
      const span = TOP_DOWN_REACH * 2 + 1;
      const edge = CELL + Math.round(((22 - span) * CELL) / 2);
      this.paintAutoMap(aroundParty(world), [-TOP_DOWN_REACH, -TOP_DOWN_REACH], [span, span], [edge, edge], [0, 0]);
      this.black(MAP_OVERLAY_LEFT, MAP_OVERLAY_TOP, MAP_OVERLAY_SIZE, MAP_OVERLAY_SIZE);
      if (view) {
        const w = MAP_OVERLAY_SIZE * CELL;
        const h = Math.round((w * 512) / 600);
        N.dngShow(MAP_OVERLAY_LEFT * CELL, MAP_OVERLAY_TOP * CELL + Math.floor((MAP_OVERLAY_SIZE * CELL - h) / 2), w, h);
      }
      return;
    }
    if (world.mapMode !== 'off') {
      this.overlayShown = true;
      const half = MAP_OVERLAY_SIZE >> 1;
      this.paintAutoMap(aroundParty(world), [-half, -half], [MAP_OVERLAY_SIZE, MAP_OVERLAY_SIZE], [MAP_OVERLAY_LEFT * CELL, MAP_OVERLAY_TOP * CELL], [0, 0]);
    }
    this.black(1, 1, 22, 22);
    if (!view) return;
    // The original drew the 600x512 view at (84, 128) for 32-pixel cells, scaling with the cell size.
    const mult = CELL / 32;
    N.dngShow(84 * mult, 128 * mult, 600 * mult, 512 * mult);
  }

  /** Upstream's paintAutoMap: the seen cells of the level from the map pieces, the leader's figure where the party is. */
  private paintAutoMap(
    at: (i: number, j: number) => number,
    [i0, j0]: [number, number],
    [w, h]: [number, number],
    [left, top]: [number, number],
    party: [number, number],
  ): void {
    const { world } = this;
    N.fill(left, top, w * CELL, h * CELL, BLACK);
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const c = at(i0 + col, j0 + row);
        if (c < 0) continue;
        const value = world.getXYDng(c & 0x0f, c >> 4);
        const [dx, dy] = [left + col * CELL, top + row * CELL];
        if (value === DungeonCell.SecretDoor) {
          // Upstream's secretDoor(): the wall piece with one pixel (one Apple-scale pixel) out of place.
          N.piecePx(DUNGEON_MAP_PIECE_COLUMN + 2, 1, dx, dy);
          N.fill(dx + Math.floor(CELL * 0.6), dy + Math.floor(CELL * 0.35), 1, 1, BLACK);
        } else N.piecePx(DUNGEON_MAP_PIECE_COLUMN + dungeonMapPiece(value), 1, dx, dy);
      }
    }
    const [col, row] = [party[0] - i0, party[1] - j0];
    const leader = this.livingLeader();
    if (leader !== undefined && col >= 0 && col < w && row >= 0 && row < h) this.drawMember(leader, left + col * CELL, top + row * CELL, CELL);
  }

  private livingLeader(): number | undefined {
    for (let m = 0; m < 4; m++) {
      if (this.world.party.memberSlot(m) < 0) continue;
      const s = this.world.member(m).status;
      if (s !== 'D' && s !== 'A') return m;
    }
    return undefined;
  }

  async flashTiles(): Promise<void> {
    this.invert(1, 1, 22, 22);
    await this.pause(100);
    this.viewDirty = true;
    if (this.viewCovered) this.invert(1, 1, 22, 22);
  }

  async flashSpell(kind: SpellFlash, member: number, sound: string): Promise<void> {
    const rect = this.gfx.name === 'Standard' && !this.viewCovered ? this.spellFlashRect(kind, member) : null;
    if (!rect) {
      await this.flashTiles();
      this.sound(sound);
      await this.flashTiles();
      return;
    }
    this.pulse = rect;
    this.drawPulse();
    this.sound(sound);
    await this.pause(100);
    this.pulse = null;
    this.viewDirty = true;
  }

  private drawPulse(): void {
    if (!this.pulse) return;
    const { x, y, w, h } = this.pulse;
    N.blend(x * CELL, y * CELL, w * CELL, h * CELL, WHITE, 128);
  }

  private spellFlashRect(kind: SpellFlash, member: number): { x: number; y: number; w: number; h: number } {
    const whole = { x: 1, y: 1, w: 22, h: 22 };
    if (kind === 'window') return whole;
    const c = this.world.combat;
    if (c) {
      const p = c.members[member];
      if (!p || p.x > 10 || p.y > 10) return whole;
      return { x: 1 + p.x * 2, y: 1 + p.y * 2, w: 2, h: 2 };
    }
    if (this.world.party.location === Location.Dungeon) return whole;
    return { x: 1 + VIEW_CENTRE * 2, y: 1 + VIEW_CENTRE * 2, w: 2, h: 2 };
  }

  // -------------------------------------------------------------------------
  // Pictures, mini maps, the ending
  // -------------------------------------------------------------------------

  showImage(name: string): void {
    this.viewCovered = true;
    this.view = null;
    this.black(1, 1, 22, 22);
    if (!this.setPicture(name, CELL, CELL, 22 * CELL, 22 * CELL)) this.drawText(`[${name}]`, 2, 11);
  }

  async showMiniMap(): Promise<void> {
    const { world } = this;
    this.viewCovered = true;
    this.view = null;
    const size = world.mapSize;
    const mini = Math.max(1, Math.floor((CELL * 22) / size));
    const left = 12 * CELL - mini * (size / 2);
    const top = left;
    this.black(1, 1, 22, 22);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) this.gfx.drawShape((world.getXYVal(x, y) >> 2) * 2, left + x * mini, top + y * mini, mini);
    }
    let bright = true;
    for (;;) {
      N.fill(left + world.x * mini, top + world.y * mini, mini, mini, bright ? WHITE : 0x444444);
      bright = !bright;
      const key = await this.readKey(150);
      if (key !== null) break;
    }
    this.redrawMap();
  }

  /** Mirrors `DrawMiniDng()`: the current level as a 16x16 map from the UI sheet's small pieces. */
  async showMiniDungeon(): Promise<void> {
    const { world } = this;
    this.viewCovered = true;
    this.view = null;
    this.black(1, 1, 22, 22);
    const draw = (xs: number, ys: number, piece: number) => N.piece(piece + DUNGEON_MAP_PIECE_COLUMN, 1, xs + 4, ys + 4);
    let under = 6;
    for (let ys = 0; ys < 16; ys++) {
      for (let xs = 0; xs < 16; xs++) {
        const piece = dungeonMapPiece(world.getXYDng(xs, ys));
        draw(xs, ys, piece);
        if (xs === world.x && ys === world.y) under = piece;
      }
    }
    let shown = true;
    for (;;) {
      if (!shown) this.black(world.x + 4, world.y + 4, 1, 1); // the pieces are drawn over what is there
      draw(world.x, world.y, shown ? 8 : under);
      shown = !shown;
      const key = await this.keyboard.nextKeyOrTimeout(160);
      if (key !== null) break;
    }
    this.print('\n');
    this.redrawMap();
  }

  async playEnding(): Promise<void> {
    this.viewCovered = true;
    this.view = null;
    for (let i = 0; i <= 20; i++) {
      N.fill(CELL, CELL, 22 * CELL, 22 * CELL, ((Math.random() * 0xffffff) | 0) & 0xffffff);
      this.sound('Hit');
      await this.pause(120);
    }
    this.black(1, 1, 22, 22);
    const lines = [
      '   And so it came to',
      'pass  that  on  this',
      'day EXODUS,hell-born',
      'incarnate  of  evil,',
      'was vanquished  from',
      'SOSARIA.   What  now',
      'lies  ahead  in  the',
      'ULTIMA saga can only',
      'be pure speculation!',
      'Onward to ULTIMA IV!',
    ];
    i18n.page(lines, 20, 'ending').forEach((line, i) => this.drawText(line, 2, 3 + i * 2));
    await this.keyboard.nextKey();
    this.redrawMap();
  }

  // -------------------------------------------------------------------------
  // Stats boxes, wind, moons
  // -------------------------------------------------------------------------

  updateStats(force = false): void {
    if (this.card) {
      this.statsCache = ['', '', '', ''];
      this.showMoons();
      return;
    }
    for (let m = 0; m < 4; m++) {
      const slot = this.world.party.memberSlot(m);
      const p = slot >= 0 ? this.world.roster.get(slot) : null;
      const due = p ? levelUpDue(p) : false;
      const selected = m === this.selectedMember;
      const line = this.panelLine;
      const key = p
        ? `${p.name}|${p.status}|${due}|${p.hitPoints}|${p.maxHitPoints}|${p.mana}|${selected}|${line}|${p.bytes[30]}|${p.bytes[31]}|${p.bytes[48]}|${p.bytes[40]}`
        : '';
      if (!force && key === this.statsCache[m]) continue;
      this.statsCache[m] = key;

      const top = m * BOX_PITCH + 1;
      this.black(24, top, 15, BOX_ROWS);
      for (const row of [top, top + 1]) {
        if (selected) {
          this.drawText('>', 23, row);
          this.drawText('<', 39, row);
        } else {
          this.black(23, row, 1, 1);
          this.black(39, row, 1, 1);
          this.piece(Piece.Vertical, 23, row);
          this.piece(Piece.Vertical, 39, row);
        }
      }
      if (p) {
        // Upstream's: the Standard set tells a member's state by colour (the name green poisoned, grey dead, dark grey
        // ashes, blue with a level due; hit points yellow under a quarter, red under a tenth). Every other set does
        // as the Apple II did (`classic`): the status letter at the end of the name row and no colour at all.
        const classic = this.gfx.name !== 'Standard';
        const nameColour = classic ? undefined : memberColour(p, due);
        this.drawText(p.name, 24, top, nameColour);
        if (classic) this.drawText(statusLetter(p), 38, top);
        const gone = p.status === 'D' || p.status === 'A';
        if (this.panelLine === 'xp') {
          const xp = p.bytes[30] * 100 + p.bytes[31];
          const next = xp >= 9899 ? ` ${i18n.ui('MAX', 4)}` : `/${(p.bytes[30] + 1) * 100}`;
          this.drawText(`${i18n.ui('XP', 3)} ${xp}${next}`, 24, top + 1, classic ? undefined : gone ? nameColour : due ? memberColour(p, due) : undefined);
        } else if (this.panelLine !== 'hp') {
          const weapon = this.panelLine === 'weapon';
          this.drawText(i18n.ui(gearName(this.world, weapon, p.bytes[weapon ? 48 : 40]), 15), 24, top + 1, gone && !classic ? nameColour : undefined);
        } else {
          const hp = p.hitPoints;
          const max = Math.max(1, p.maxHitPoints);
          const hpColour = classic ? undefined : gone ? nameColour : hp < max / 10 ? '#ff4040' : hp < max / 4 ? '#ffe040' : undefined;
          this.drawText(`${hp}/${p.maxHitPoints}`, 24, top + 1, hpColour);
          if (hasMagic(this.world, p)) {
            const mana = `${i18n.ui('M:', 2)}${p.mana}`;
            this.drawText(mana, 39 - mana.length, top + 1, gone && !classic ? nameColour : undefined);
          }
        }
      }
      if (this.highlighted.has(m)) this.invert(24, top, 15, BOX_ROWS);
    }
    this.showMoons();
  }

  async flashMember(member: number): Promise<void> {
    if (this.card) return;
    const top = member * BOX_PITCH + 1;
    this.invert(24, top, 15, BOX_ROWS);
    await this.pause(100);
    this.invert(24, top, 15, BOX_ROWS);
  }

  highlightMember(member: number, on: boolean): void {
    if (this.highlighted.has(member) === on) return;
    if (on) this.highlighted.add(member);
    else this.highlighted.delete(member);
    if (!this.card) this.invert(24, member * BOX_PITCH + 1, 15, BOX_ROWS);
  }

  showWind(): void {
    const w = this.world;
    const mm = w.resources.strings.MoreMessages;
    if (w.party.location === Location.Dungeon) {
      this.piece(Piece.CapLeft, 6, 23);
      this.piece(Piece.CapRight, 17, 23);
      const label = i18n.ui(mm[48] + mm[49 + w.dungeon.heading], 10).padEnd(10);
      this.drawText(label, 7, 23);
      return;
    }
    if (w.party.location === Location.Combat || !w.windEnabled) {
      for (let x = 6; x <= 17; x++) this.piece(Piece.Horizontal, x, 23);
      return;
    }
    this.piece(Piece.CapLeft, 6, 23);
    this.piece(Piece.CapRight, 17, 23);
    this.drawText(i18n.ui(mm[42 + w.windDirection] ?? '', 10).padEnd(10), 7, 23);
  }

  showMoons(): void {
    const w = this.world;
    if (!this.frameShown) return;
    for (let x = 1; x <= 22; x++) this.piece(Piece.Horizontal, x, 0);
    this.drawText(`${i18n.ui('G:', 2)}${w.party.gold}`, 1, 0);
    if (w.party.location === Location.Dungeon) this.drawText(`${i18n.ui('Lvl:', 4)}${w.dungeon.level + 1}`.padEnd(6), 9, 0);
    else {
      this.piece(Piece.CapLeft, 9, 0);
      // The Standard set's moons, painted (moonArt.ts): Trammel, then Felucca.
      this.gfx.drawMoon(0, w.moonPhase[0], 10 * CELL, 0);
      this.gfx.drawMoon(1, w.moonPhase[1], 11 * CELL, 0);
      this.piece(Piece.CapRight, 12, 0);
    }
    const food = `${i18n.ui('F:', 2)}${w.party.food}`;
    this.drawText(food, 23 - food.length, 0);
  }
}

/** A paragraph laid out again on a page: the line breaks an entry has for the 16-column message area (a townsperson's
 * reply quoted in the journal) made spaces. */
function flat(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ');
}

/** A card in the chosen language: its title as a label, each run of lines in one tone as a paragraph in 15 columns. */
function translateCard(card: Card | null): Card | null {
  if (!card || !i18n.translating()) return card;
  const lines: Card['lines'] = [];
  for (let i = 0; i < card.lines.length; ) {
    let j = i;
    while (j < card.lines.length && card.lines[j].tone === card.lines[i].tone && card.lines[j].text.trim()) j++;
    if (j === i) {
      lines.push(card.lines[i++]);
      continue;
    }
    const tone = card.lines[i].tone;
    for (const text of i18n.page(card.lines.slice(i, j).map((l) => l.text), CARD_WIDTH, 'card')) lines.push(tone ? { text, tone } : { text });
    i = j;
  }
  return { ...card, title: i18n.ui(card.title, CARD_WIDTH), lines };
}

function memberColour(p: PlayerRecord, due = false): string | undefined {
  if (p.status === 'P') return '#40ff40';
  if (p.status === 'D') return '#b0b0b0';
  if (p.status === 'A') return '#606060';
  return due ? '#60a0ff' : undefined;
}
