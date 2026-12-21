/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * raster.c: the u3 host's screen (see raster.h). Upstream's sheets are drawn for 32-pixel cells; they are
 * area-averaged once at load to the 16-pixel cells of the 640x384 screen (the font is kept at 32 too, for the
 * text-mode map's tiles). Pixels are RGB565; the sheets are kept as premultiplied RGBA or as coverage masks.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <math.h>
#include <SDL.h>
#include <SDL_image.h>
#include "raster.h"

uint16_t fb[FB_W * FB_H];
int fb_dirty = 1;

static char grid[ROWS][COLS];
static uint8_t inv[ROWS][COLS]; /* the cell shows dark on light: a cursor bar, an inverted box */
static char data_root[512];

/*
 * The font: upstream's 96 glyphs (space to '~' and its block), then the twelve the Castilian text needs, in the
 * order of the port's sheet (Standard-Font-Spa.png, upstream's sheet with them appended): ÁÉÍÓÚÑáéíóúñ. With
 * upstream's own sheet only, an accented letter is drawn as its plain one.
 */
#define GLYPHS 108
static const uint16_t EXTRA[GLYPHS - 96] = { 0xc1, 0xc9, 0xcd, 0xd3, 0xda, 0xd1, 0xe1, 0xe9, 0xed, 0xf3, 0xfa, 0xf1 };
static const char EXTRA_PLAIN[] = "AEIOUNaeioun";
static uint8_t font16[GLYPHS][CELL * CELL]; /* coverage 0..255 */
static uint8_t font32[GLYPHS][32 * 32];
static int glyphs = 96; /* how many the sheet has */
#define UI_COLS 16
#define UI_ROWS 3
static uint8_t ui16[UI_ROWS * UI_COLS][CELL * CELL * 4]; /* premultiplied RGBA */

/*
 * The tile sheet (graphics.ts): 12 columns x 16 rows; sheet cell `column * 16 + row`. Each cell is kept at the map's
 * 32 pixels (premultiplied RGBA for masked drawing, and RGB565 over black for opaque terrain) and at 16 pixels (the
 * party's half-size figures), plus its average colour over black for the mini map's few-pixel squares.
 */
#define TILE_COLS 12
#define TILE_ROWS 16
#define TILE_CELLS (TILE_COLS * TILE_ROWS)
static uint8_t tiles32[TILE_CELLS][32 * 32 * 4];
static uint16_t opaque32[TILE_CELLS][32 * 32];
static uint8_t tiles16[TILE_CELLS][16 * 16 * 4];
static uint16_t tile_average[TILE_CELLS];
static int tile_source; /* sheet pixels per tile (64 for Standard): what scroll offsets are counted in */
static int tiles_loaded;

static inline uint16_t rgb565(uint32_t c) { return (uint16_t)(((c >> 8) & 0xf800) | ((c >> 5) & 0x07e0) | ((c >> 3) & 0x001f)); }
static inline void unpack(uint16_t p, int *r, int *g, int *b)
{
    *r = (p >> 8 & 0xf8) | (p >> 13);
    *g = (p >> 3 & 0xfc) | (p >> 9 & 3);
    *b = (p << 3 & 0xf8) | (p >> 2 & 7);
}
static inline uint16_t pack(int r, int g, int b) { return (uint16_t)(((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3)); }

/* clip a rectangle to the screen; 0 if nothing is left */
static int clip(int *x, int *y, int *w, int *h)
{
    if (*x < 0) { *w += *x; *x = 0; }
    if (*y < 0) { *h += *y; *y = 0; }
    if (*x + *w > FB_W) *w = FB_W - *x;
    if (*y + *h > FB_H) *h = FB_H - *y;
    return *w > 0 && *h > 0;
}

/* the cells a pixel rectangle covers completely */
static void covered(int px, int py, int w, int h, int *c0, int *r0, int *c1, int *r1)
{
    *c0 = (px + CELL - 1) / CELL;
    *r0 = (py + CELL - 1) / CELL;
    *c1 = (px + w) / CELL;
    *r1 = (py + h) / CELL;
    if (*c1 > COLS) *c1 = COLS;
    if (*r1 > ROWS) *r1 = ROWS;
}

static void grid_clear(int px, int py, int w, int h)
{
    int c0, r0, c1, r1;
    covered(px, py, w, h, &c0, &r0, &c1, &r1);
    for (int r = r0; r < r1; r++)
        for (int c = c0; c < c1; c++)
            grid[r][c] = ' ', inv[r][c] = 0;
}

/* --- loading ------------------------------------------------------------------------------------------------------ */

static SDL_Surface *load_rgba(const char *file)
{
    char path[1024];
    snprintf(path, sizeof path, "%s/%s", data_root, file);
    SDL_Surface *s = IMG_Load(path);
    if (!s) {
        fprintf(stderr, "u3: cannot load %s: %s\n", path, IMG_GetError());
        return NULL;
    }
    SDL_Surface *c = SDL_ConvertSurfaceFormat(s, SDL_PIXELFORMAT_RGBA32, 0);
    SDL_FreeSurface(s);
    return c;
}

/*
 * Area-average the (sx, sy, sw, sh) part of an RGBA32 surface into a dw x dh premultiplied RGBA buffer: exact box
 * filtering for the 2:1 sheets, a fair average for any other ratio.
 */
static void resample(const SDL_Surface *s, int sx, int sy, int sw, int sh, uint8_t *dst, int dw, int dh)
{
    const uint8_t *px = s->pixels;
    /* the sheets' own cases, exactly and fast: 1:1 and 2:1 (premultiplied integer averages) */
    if ((sw == dw && sh == dh) || (sw == 2 * dw && sh == 2 * dh)) {
        int f = sw / dw, n = f * f;
        for (int y = 0; y < dh; y++)
            for (int x = 0; x < dw; x++) {
                unsigned acc[4] = { 0, 0, 0, 0 };
                for (int yy = 0; yy < f; yy++)
                    for (int xx = 0; xx < f; xx++) {
                        const uint8_t *p = px + (sy + y * f + yy) * s->pitch + (sx + x * f + xx) * 4;
                        acc[0] += p[0] * p[3];
                        acc[1] += p[1] * p[3];
                        acc[2] += p[2] * p[3];
                        acc[3] += p[3];
                    }
                uint8_t *d = dst + (y * dw + x) * 4;
                for (int i = 0; i < 3; i++)
                    d[i] = (uint8_t)((acc[i] + 255 * n / 2) / (255 * n));
                d[3] = (uint8_t)((acc[3] + n / 2) / n);
            }
        return;
    }
    for (int y = 0; y < dh; y++) {
        double y0 = sy + (double)y * sh / dh, y1 = sy + (double)(y + 1) * sh / dh;
        for (int x = 0; x < dw; x++) {
            double x0 = sx + (double)x * sw / dw, x1 = sx + (double)(x + 1) * sw / dw;
            double acc[4] = { 0, 0, 0, 0 }, area = 0;
            for (int yy = (int)y0; yy < y1 && yy < s->h; yy++) {
                double wy = (yy + 1 < y1 ? yy + 1 : y1) - (yy > y0 ? yy : y0);
                for (int xx = (int)x0; xx < x1 && xx < s->w; xx++) {
                    double wx = (xx + 1 < x1 ? xx + 1 : x1) - (xx > x0 ? xx : x0);
                    const uint8_t *p = px + yy * s->pitch + xx * 4;
                    double wgt = wx * wy, a = p[3] / 255.0;
                    acc[0] += p[0] * a * wgt;
                    acc[1] += p[1] * a * wgt;
                    acc[2] += p[2] * a * wgt;
                    acc[3] += p[3] * wgt;
                    area += wgt;
                }
            }
            uint8_t *d = dst + (y * dw + x) * 4;
            for (int i = 0; i < 4; i++)
                d[i] = area > 0 ? (uint8_t)(acc[i] / area + 0.5) : 0;
        }
    }
}

/* a glyph's coverage: how much white it puts down (the sheets are white letters on transparent or on black) */
static void coverage(const uint8_t *rgba, uint8_t *mask, int n)
{
    for (int i = 0; i < n; i++) {
        const uint8_t *p = rgba + i * 4;
        int m = p[0] > p[1] ? p[0] : p[1];
        if (p[2] > m) m = p[2];
        mask[i] = (uint8_t)m; /* premultiplied: already scaled by alpha */
    }
}

/* a premultiplied RGBA square of side s averaged 2:1 */
static void halve(const uint8_t *src, int s, uint8_t *dst)
{
    int h = s / 2;
    for (int y = 0; y < h; y++)
        for (int x = 0; x < h; x++)
            for (int i = 0; i < 4; i++) {
                const uint8_t *p = src + ((2 * y) * s + 2 * x) * 4 + i;
                dst[(y * h + x) * 4 + i] = (uint8_t)((p[0] + p[4] + p[s * 4] + p[s * 4 + 4] + 2) / 4);
            }
}

static char set_name[64]; /* the tile set's file stem ("Macintosh BW") */
static uint16_t *dng_sheet;   /* 1500x256 colour */
static uint8_t *dng_alpha;    /* 1500x256: the mask (255 where it does not reach) */
static int dng_ready = -1;    /* -1 not tried, 0 missing, 1 loaded */

/* graphics/<set>-<part>.png; with `fallback`, Standard's when the set has none */
static SDL_Surface *load_part(const char *part, int fallback)
{
    char file[256], path[1024];
    snprintf(file, sizeof file, "graphics/%s-%s.png", set_name, part);
    snprintf(path, sizeof path, "%s/%s", data_root, file);
    if (fallback && access(path, R_OK) != 0)
        snprintf(file, sizeof file, "graphics/Standard-%s.png", part);
    return load_rgba(file);
}

int r_init(const char *data_dir, const char *set)
{
    snprintf(data_root, sizeof data_root, "%s", data_dir);
    memset(grid, ' ', sizeof grid);
    return r_set(set);
}

/*
 * Load a tile set (its file stem): the font (its Castilian sheet, else its own, else Standard's), the UI pieces and the
 * tile sheet, at the screen's sizes; the dungeon sheet is read when a dungeon first asks for it. On failure the set in
 * use stays.
 */
int r_set(const char *set)
{
    char was[sizeof set_name];
    snprintf(was, sizeof was, "%s", set_name);
    snprintf(set_name, sizeof set_name, "%s", set);
    char path[1024];
    snprintf(path, sizeof path, "%s/graphics/%s-Tiles.png", data_root, set);
    if (access(path, R_OK) != 0) {
        snprintf(set_name, sizeof set_name, "%s", was);
        return -1;
    }
    snprintf(path, sizeof path, "%s/graphics/%s-Font-Spa.png", data_root, set);
    int spa = access(path, R_OK) == 0;
    snprintf(path, sizeof path, "%s/graphics/%s-Font.png", data_root, set);
    int own = access(path, R_OK) == 0;
    SDL_Surface *font = spa ? load_part("Font-Spa", 0) : own ? load_part("Font", 0) : NULL;
    if (!font) {
        spa = 1;
        font = load_rgba("graphics/Standard-Font-Spa.png");
    }
    if (!font) {
        spa = 0;
        font = load_rgba("graphics/Standard-Font.png");
    }
    SDL_Surface *ui = load_part("UI", 1);
    if (!font || !ui) {
        if (font) SDL_FreeSurface(font);
        if (ui) SDL_FreeSurface(ui);
        snprintf(set_name, sizeof set_name, "%s", was);
        return -1;
    }
    /*
     * The port's Castilian sheets hold 108 glyphs: those made by tools/spanishfonts.py exactly 108 of the font's own
     * width; Standard's in square cells, padded at its end. Upstream's hold 96.
     */
    int gh = font->h, gw;
    if (spa && font->w % GLYPHS == 0)
        gw = font->w / GLYPHS;
    else
        gw = font->w / gh >= GLYPHS ? gh : font->w / 96;
    glyphs = spa && font->w / gw >= GLYPHS ? GLYPHS : 96;
    static uint8_t tmp[32 * 32 * 4];
    for (int g = 0; g < glyphs; g++) {
        resample(font, g * gw, 0, gw, gh, tmp, CELL, CELL);
        coverage(tmp, font16[g], CELL * CELL);
        resample(font, g * gw, 0, gw, gh, tmp, 32, 32);
        coverage(tmp, font32[g], 32 * 32);
    }
    int us = ui->w / UI_COLS;
    for (int r = 0; r < UI_ROWS; r++)
        for (int c = 0; c < UI_COLS; c++)
            resample(ui, c * us, r * us, us, us, ui16[r * UI_COLS + c], CELL, CELL);
    SDL_FreeSurface(font);
    SDL_FreeSurface(ui);

    SDL_Surface *tiles = load_part("Tiles", 0);
    if (!tiles)
        return -1;
    tile_source = tiles->w / TILE_COLS;
    for (int c = 0; c < TILE_COLS; c++)
        for (int r = 0; r < TILE_ROWS; r++) {
            int cell = c * TILE_ROWS + r;
            resample(tiles, c * tile_source, r * tile_source, tile_source, tile_source, tiles32[cell], 32, 32);
            halve(tiles32[cell], 32, tiles16[cell]);
            unsigned acc[3] = { 0, 0, 0 };
            for (int i = 0; i < 32 * 32; i++) {
                const uint8_t *p = &tiles32[cell][i * 4];
                opaque32[cell][i] = pack(p[0], p[1], p[2]); /* premultiplied over black is the colour itself */
                acc[0] += p[0], acc[1] += p[1], acc[2] += p[2];
            }
            tile_average[cell] = pack(acc[0] / 1024, acc[1] / 1024, acc[2] / 1024);
        }
    SDL_FreeSurface(tiles);
    tiles_loaded = 1;
    /* the dungeon sheet is the set's: read again when next asked for */
    free(dng_sheet);
    free(dng_alpha);
    dng_sheet = NULL;
    dng_alpha = NULL;
    dng_ready = -1;
    fb_dirty = 1;
    return 0;
}

int r_tile_source(void) { return tile_source; }

/* --- drawing ------------------------------------------------------------------------------------------------------ */

void r_fill(int px, int py, int w, int h, uint32_t rgb)
{
    grid_clear(px, py, w, h);
    if (!clip(&px, &py, &w, &h))
        return;
    uint16_t c = rgb565(rgb);
    for (int y = py; y < py + h; y++) {
        uint16_t *p = fb + y * FB_W + px;
        for (int x = 0; x < w; x++)
            p[x] = c;
    }
    fb_dirty = 1;
}

/* the canvas's 'difference' with white: every channel c becomes 255 - c, which in RGB565 is all bits flipped */
void r_invert(int px, int py, int w, int h)
{
    int c0, r0, c1, r1;
    covered(px, py, w, h, &c0, &r0, &c1, &r1);
    for (int r = r0; r < r1; r++)
        for (int c = c0; c < c1; c++)
            inv[r][c] ^= 1;
    if (!clip(&px, &py, &w, &h))
        return;
    for (int y = py; y < py + h; y++) {
        uint16_t *p = fb + y * FB_W + px;
        for (int x = 0; x < w; x++)
            p[x] ^= 0xffff;
    }
    fb_dirty = 1;
}

void r_blend(int px, int py, int w, int h, uint32_t rgb, int alpha)
{
    if (!clip(&px, &py, &w, &h))
        return;
    int cr = rgb >> 16 & 255, cg = rgb >> 8 & 255, cb = rgb & 255;
    for (int y = py; y < py + h; y++) {
        uint16_t *p = fb + y * FB_W + px;
        for (int x = 0; x < w; x++) {
            int r, g, b;
            unpack(p[x], &r, &g, &b);
            p[x] = pack(r + ((cr - r) * alpha >> 8), g + ((cg - g) * alpha >> 8), b + ((cb - b) * alpha >> 8));
        }
    }
    fb_dirty = 1;
}

/* a coverage mask of size s x s at (px, py): fg where the glyph is, bg where it is not */
static void draw_mask(const uint8_t *mask, int s, int px, int py, uint32_t fg, uint32_t bg)
{
    int fr = fg >> 16 & 255, fgc = fg >> 8 & 255, fb_ = fg & 255;
    int br = bg >> 16 & 255, bgc = bg >> 8 & 255, bb = bg & 255;
    for (int y = 0; y < s; y++) {
        int yy = py + y;
        if (yy < 0 || yy >= FB_H)
            continue;
        for (int x = 0; x < s; x++) {
            int xx = px + x;
            if (xx < 0 || xx >= FB_W)
                continue;
            int a = mask[y * s + x];
            fb[yy * FB_W + xx] = pack(br + ((fr - br) * a + 127) / 255, bgc + ((fgc - bgc) * a + 127) / 255, bb + ((fb_ - bb) * a + 127) / 255);
        }
    }
}

/* a character's glyph: ASCII as upstream's sheet has it, the Castilian letters after it (or as their plain letters) */
static int glyph_index(int ch)
{
    if (ch >= 0x20 && ch < 0x80)
        return ch - 0x20;
    for (int i = 0; i < GLYPHS - 96; i++)
        if (EXTRA[i] == ch)
            return glyphs > 96 + i ? 96 + i : EXTRA_PLAIN[i] - 0x20;
    if (ch == 0xfc || ch == 0xdc) /* ü Ü */
        return (ch == 0xfc ? 'u' : 'U') - 0x20;
    return '?' - 0x20;
}

/* the next character of UTF-8 text (a lone byte that is not UTF-8 is taken as Latin-1) */
static int utf8_next(const unsigned char *s, int n, int *i)
{
    int c = s[*i];
    if (c >= 0xc0 && c < 0xe0 && *i + 1 < n && (s[*i + 1] & 0xc0) == 0x80) {
        c = (c & 0x1f) << 6 | (s[*i + 1] & 0x3f);
        *i += 2;
    }
    else if (c >= 0xe0 && c < 0xf0 && *i + 2 < n) {
        c = (c & 0x0f) << 12 | (s[*i + 1] & 0x3f) << 6 | (s[*i + 2] & 0x3f);
        *i += 3;
    }
    else if (c >= 0xf0 && *i + 3 < n) {
        c = 0xfffd;
        *i += 4;
    }
    else
        (*i)++;
    return c;
}

/* how a character reads in the text grid: itself if ASCII or Latin-1 (the dump writes those as UTF-8), else '?' */
static char grid_char(int ch) { return (ch >= 0x20 && ch < 0x7f) || (ch >= 0xa0 && ch < 0x100) ? (char)ch : '?'; }

static int brightness(uint32_t c) { return (c >> 16 & 255) + (c >> 8 & 255) + (c & 255); }

void r_text(int cx, int cy, const char *s, int n, uint32_t fg, uint32_t bg)
{
    int dark_on_light = brightness(bg) > brightness(fg);
    for (int i = 0; i < n; cx++) {
        int ch = utf8_next((const unsigned char *)s, n, &i);
        if (cx >= 0 && cx < COLS && cy >= 0 && cy < ROWS) {
            grid[cy][cx] = grid_char(ch);
            inv[cy][cx] = dark_on_light;
        }
        draw_mask(font16[glyph_index(ch)], CELL, cx * CELL, cy * CELL, fg, bg);
    }
    fb_dirty = 1;
}

void r_glyph32(int px, int py, int ch, uint32_t fg, uint32_t bg)
{
    grid_clear(px, py, 32, 32);
    if (px % CELL == 0 && py % CELL == 0 && px / CELL < COLS && py / CELL < ROWS && px >= 0 && py >= 0)
        grid[py / CELL][px / CELL] = grid_char(ch), inv[py / CELL][px / CELL] = brightness(bg) > brightness(fg);
    draw_mask(font32[glyph_index(ch)], 32, px, py, fg, bg);
    fb_dirty = 1;
}

/* how a UI piece reads in the text grid */
static char piece_letter(int col, int row)
{
    if (row == 0)
        return col <= 8 ? '+' : col == 9 ? '-' : col == 10 ? '|' : col == 11 ? '[' : col == 12 ? ']' : ' ';
    if (row == 1)
        return col < 7 ? '_' : '.';
    return 'o';
}

/* a premultiplied RGBA image of w x h composited at (px, py), clipped to the screen */
static void blend_rgba(const uint8_t *src, int w, int h, int px, int py)
{
    for (int y = 0; y < h; y++) {
        int yy = py + y;
        if (yy < 0 || yy >= FB_H)
            continue;
        const uint8_t *s = src + (size_t)y * w * 4;
        uint16_t *row = fb + yy * FB_W;
        for (int x = 0; x < w; x++, s += 4) {
            int xx = px + x, a = s[3], r, g, b;
            if (a == 0 || xx < 0 || xx >= FB_W)
                continue;
            if (a == 255) {
                row[xx] = pack(s[0], s[1], s[2]);
                continue;
            }
            unpack(row[xx], &r, &g, &b);
            row[xx] = pack(s[0] + r * (255 - a) / 255, s[1] + g * (255 - a) / 255, s[2] + b * (255 - a) / 255);
        }
    }
    fb_dirty = 1;
}

void r_piece_px(int col, int row, int px, int py)
{
    if (col < 0 || col >= UI_COLS || row < 0 || row >= UI_ROWS)
        return;
    if (px % CELL == 0 && py % CELL == 0 && px >= 0 && py >= 0 && px < FB_W && py < FB_H) {
        grid[py / CELL][px / CELL] = piece_letter(col, row);
        inv[py / CELL][px / CELL] = 0;
    }
    blend_rgba(ui16[row * UI_COLS + col], CELL, CELL, px, py);
}

void r_piece(int col, int row, int cx, int cy)
{
    if (cx < 0 || cy < 0 || cx >= COLS || cy >= ROWS)
        return;
    r_piece_px(col, row, cx * CELL, cy * CELL);
}

/* upstream's chrome(): the frame's light edge (the lightest of the top half of its straight piece's middle column)
   and its dark edge (the darkest of the bottom half), as 0xRRGGBB */
void r_ui_chrome(uint32_t *light, uint32_t *dark)
{
    const uint8_t *piece = ui16[9]; /* Horizontal, piece 10 */
    double most = -1, least = 1e9;
    *light = 0xffffff, *dark = 0;
    for (int y = 0; y < CELL; y++) {
        const uint8_t *p = piece + (y * CELL + CELL / 2) * 4;
        if (p[3] < 128)
            continue;
        int r = p[0] * 255 / p[3], g = p[1] * 255 / p[3], b = p[2] * 255 / p[3];
        double lum = 0.299 * r + 0.587 * g + 0.114 * b;
        uint32_t c = (uint32_t)(r << 16 | g << 8 | b);
        if (y < CELL / 2 && lum > most) most = lum, *light = c;
        if (y >= CELL / 2 && lum < least) least = lum, *dark = c;
    }
}

/* --- tiles -------------------------------------------------------------------------------------------------------- */

void r_tile(int cell, int px, int py, int size, int flags, int scroll, int letter, int height)
{
    if (!tiles_loaded || cell < 0 || cell >= TILE_CELLS)
        return;
    if (letter && px % CELL == 0 && py % CELL == 0 && px >= 0 && py >= 0 && px < FB_W && py < FB_H) {
        grid[py / CELL][px / CELL] = (char)letter;
        inv[py / CELL][px / CELL] = 0;
    }
    fb_dirty = 1;
    if (size != 32 && size != 16) {
        /* a few pixels (the mini map): the tile's average colour */
        int x = px, y = py, w = size, h = height > 0 ? height : size;
        if (!clip(&x, &y, &w, &h))
            return;
        for (int yy = y; yy < y + h; yy++)
            for (int xx = x; xx < x + w; xx++)
                fb[yy * FB_W + xx] = tile_average[cell];
        return;
    }
    int sc = scroll > 0 ? (scroll * size / tile_source) % size : 0;
    if (!(flags & (TILE_MASKED | TILE_FLIP | TILE_GREEN)) && size == 32) {
        /* terrain: rows copied straight, the scroll taking them from further down the tile */
        for (int y = 0; y < 32; y++) {
            int yy = py + y;
            if (yy < 0 || yy >= FB_H)
                continue;
            const uint16_t *src = opaque32[cell] + ((y + sc) % 32) * 32;
            int x0 = px < 0 ? -px : 0, x1 = px + 32 > FB_W ? FB_W - px : 32;
            if (x1 > x0)
                memcpy(fb + yy * FB_W + px + x0, src + x0, (size_t)(x1 - x0) * 2);
        }
        return;
    }
    const uint8_t *base = size == 32 ? tiles32[cell] : tiles16[cell];
    int masked = flags & (TILE_MASKED | TILE_GREEN);
    for (int y = 0; y < size; y++) {
        int yy = py + y;
        if (yy < 0 || yy >= FB_H)
            continue;
        uint16_t *row = fb + yy * FB_W;
        for (int x = 0; x < size; x++) {
            int xx = px + x;
            if (xx < 0 || xx >= FB_W)
                continue;
            int sx = flags & TILE_FLIP ? size - 1 - x : x;
            const uint8_t *s = base + (((y + sc) % size) * size + sx) * 4;
            int a = masked ? s[3] : 255, r = s[0], g = s[1], b = s[2];
            if (a == 0)
                continue;
            if (flags & TILE_GREEN) {
                /* poisoned: every pixel green, its shading kept as brightness (screen.ts greenFigure) */
                int bright = r > g ? r : g;
                if (b > bright)
                    bright = b;
                bright = bright * 255 / a;
                if (bright < 64)
                    bright = 64;
                r = 0, g = bright * a / 255, b = 0;
            }
            if (a == 255) {
                row[xx] = pack(r, g, b);
                continue;
            }
            int dr, dg, db;
            unpack(row[xx], &dr, &dg, &db);
            row[xx] = pack(r + dr * (255 - a) / 255, g + dg * (255 - a) / 255, b + db * (255 - a) / 255);
        }
    }
}

/* --- sprites: small pictures JS paints once (the moons) ----------------------------------------------------------- */

#define SPRITES 64
static struct { int w, h; uint8_t *rgba; } sprites[SPRITES];

void r_sprite_define(int id, int w, int h, const uint8_t *rgba)
{
    if (id < 0 || id >= SPRITES || w <= 0 || h <= 0)
        return;
    free(sprites[id].rgba);
    sprites[id].w = w;
    sprites[id].h = h;
    sprites[id].rgba = malloc((size_t)w * h * 4);
    for (int i = 0; i < w * h; i++) { /* premultiplied, as everything blended here */
        const uint8_t *p = rgba + i * 4;
        uint8_t *d = sprites[id].rgba + i * 4;
        d[0] = p[0] * p[3] / 255, d[1] = p[1] * p[3] / 255, d[2] = p[2] * p[3] / 255, d[3] = p[3];
    }
}

void r_sprite(int id, int px, int py)
{
    if (id < 0 || id >= SPRITES || !sprites[id].rgba)
        return;
    grid_clear(px, py, sprites[id].w, sprites[id].h);
    blend_rgba(sprites[id].rgba, sprites[id].w, sprites[id].h, px, py);
}

void r_sprite_capture(int id, int px, int py, int w, int h)
{
    if (id < 0 || id >= SPRITES || w <= 0 || h <= 0)
        return;
    free(sprites[id].rgba);
    sprites[id].w = w;
    sprites[id].h = h;
    sprites[id].rgba = malloc((size_t)w * h * 4);
    for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++) {
            uint8_t *d = sprites[id].rgba + (y * w + x) * 4;
            int xx = px + x, yy = py + y, r = 0, g = 0, b = 0;
            if (xx >= 0 && xx < FB_W && yy >= 0 && yy < FB_H)
                unpack(fb[yy * FB_W + xx], &r, &g, &b);
            d[0] = r, d[1] = g, d[2] = b, d[3] = 255;
        }
}

/* --- antialiased circles (the map page's signs and marks) --------------------------------------------------------- */

void r_circle(double cx, double cy, double radius, double width, uint32_t rgb)
{
    int cr = rgb >> 16 & 255, cg = rgb >> 8 & 255, cb = rgb & 255;
    double reach = radius + (width > 0 ? width / 2 : 0) + 1;
    for (int y = (int)(cy - reach); y <= (int)(cy + reach); y++) {
        if (y < 0 || y >= FB_H)
            continue;
        for (int x = (int)(cx - reach); x <= (int)(cx + reach); x++) {
            if (x < 0 || x >= FB_W)
                continue;
            int hits = 0;
            for (int sy = 0; sy < 4; sy++)
                for (int sx = 0; sx < 4; sx++) {
                    double dx = x + (sx + 0.5) / 4 - cx, dy = y + (sy + 0.5) / 4 - cy;
                    double d = sqrt(dx * dx + dy * dy);
                    hits += width > 0 ? fabs(d - radius) <= width / 2 : d <= radius;
                }
            if (!hits)
                continue;
            int a = hits * 255 / 16, r, g, b;
            uint16_t *p = fb + y * FB_W + x;
            unpack(*p, &r, &g, &b);
            *p = pack(r + (cr - r) * a / 255, g + (cg - g) * a / 255, b + (cb - b) * a / 255);
        }
    }
    fb_dirty = 1;
}

/*
 * --- the first-person dungeon (dungeonView.ts) ---------------------------------------------------------------------
 * Upstream composes the view at 600x512 from its 3000x512 sheet and the browser shows it at half size. Here it is
 * composed at that half size, 300x256, from the sheet baked at half size (js/tools/prebake.ts: 2x2 averages, the
 * mask beside it as grey): every rectangle upstream draws lands on even coordinates, so the pieces copy pixel for pixel, and
 * the doorway's edges are antialiased by sampling its trapezoid 2x2, as the 2:1 average would. The calls take
 * upstream's 600x512 coordinates. The composed view is kept: an unchanged view is only shown again.
 */
#define DNG_W 300
#define DNG_H 256
#define DNG_SHEET_W 1500
static uint16_t dng_view[DNG_H][DNG_W];

static int dng_load(void)
{
    if (dng_ready >= 0)
        return dng_ready;
    dng_ready = 0;
    /* the set's own sheet, else Standard's (PC VGA's style is Standard's); the mask is every set's */
    SDL_Surface *s = load_part("DungeonHalf", 1);
    SDL_Surface *m = load_rgba("graphics/Standard-DungeonHalfMask.png");
    if (!s || !m || s->w != DNG_SHEET_W || s->h != DNG_H || m->w != DNG_SHEET_W || m->h != DNG_H) {
        if (s) SDL_FreeSurface(s);
        if (m) SDL_FreeSurface(m);
        return 0;
    }
    dng_sheet = malloc((size_t)DNG_SHEET_W * DNG_H * 2);
    dng_alpha = malloc((size_t)DNG_SHEET_W * DNG_H);
    for (int y = 0; y < DNG_H; y++) {
        const uint8_t *row = (const uint8_t *)s->pixels + y * s->pitch;
        const uint8_t *mrow = (const uint8_t *)m->pixels + y * m->pitch;
        for (int x = 0; x < DNG_SHEET_W; x++) {
            dng_sheet[y * DNG_SHEET_W + x] = pack(row[x * 4], row[x * 4 + 1], row[x * 4 + 2]);
            dng_alpha[y * DNG_SHEET_W + x] = mrow[x * 4]; /* the mask's grey, white opaque */
        }
    }
    SDL_FreeSurface(s);
    SDL_FreeSurface(m);
    return dng_ready = 1;
}

int r_dng_begin(void)
{
    if (!dng_load())
        return 0;
    for (int y = 0; y < DNG_H; y++)
        memcpy(dng_view[y], dng_sheet + y * DNG_SHEET_W + 900, DNG_W * 2); /* the empty corridor (1800..2400) */
    return 1;
}

static inline uint16_t mix565(uint16_t under, uint16_t over, int a)
{
    int r, g, b, vr, vg, vb;
    unpack(over, &r, &g, &b);
    unpack(under, &vr, &vg, &vb);
    return pack(vr + (r - vr) * a / 255, vg + (g - vg) * a / 255, vb + (b - vb) * a / 255);
}

/* a sheet rectangle drawn into a view rectangle (600x512 coordinates; nearest pixel where the sizes differ) */
void r_dng_piece(int sx, int sy, int sw, int sh, int dx, int dy, int dw, int dh, int masked)
{
    if (dng_ready != 1)
        return;
    /* to the half-size sheet and view: an edge at x lands on x / 2 */
    int sx0 = sx >> 1, sy0 = sy >> 1, sx1 = (sx + sw) >> 1, sy1 = (sy + sh) >> 1;
    int dx0 = dx >> 1, dy0 = dy >> 1, dx1 = (dx + dw) >> 1, dy1 = (dy + dh) >> 1;
    int w = dx1 - dx0, h = dy1 - dy0, tw = sx1 - sx0, th = sy1 - sy0;
    if (w <= 0 || h <= 0 || tw <= 0 || th <= 0)
        return;
    /* source steps in 16.16 fixed point: no division per pixel (the A9 has no divide instruction) */
    uint32_t stepx = ((uint32_t)tw << 16) / w, stepy = ((uint32_t)th << 16) / h;
    uint32_t fy = 0;
    for (int y = 0; y < h; y++, fy += stepy) {
        int vy = dy0 + y, ty = sy0 + (int)(fy >> 16);
        if (vy < 0 || vy >= DNG_H || ty < 0 || ty >= DNG_H)
            continue;
        const uint16_t *srow = dng_sheet + ty * DNG_SHEET_W;
        const uint8_t *arow = dng_alpha + ty * DNG_SHEET_W;
        uint16_t *vrow = dng_view[vy];
        uint32_t fx = 0;
        for (int x = 0; x < w; x++, fx += stepx) {
            int vx = dx0 + x, tx = sx0 + (int)(fx >> 16);
            if (vx < 0 || vx >= DNG_W || tx < 0 || tx >= DNG_SHEET_W)
                continue;
            if (!masked) {
                vrow[vx] = srow[tx];
                continue;
            }
            int a = arow[tx];
            if (a == 255)
                vrow[vx] = srow[tx];
            else if (a)
                vrow[vx] = mix565(vrow[vx], srow[tx], a);
        }
    }
}

/* whether a point (600x512 coordinates) is inside the doorway's trapezoid */
static int in_door(double x, double y, int x1, int y1a, int y1b, int x2, int y2a, int y2b)
{
    if (x < x1 || x >= x2)
        return 0;
    double t = (x - x1) / (x2 - x1);
    double ya = y1a + (y2a - y1a) * t, yb = y1b + (y2b - y1b) * t;
    return y >= (ya < yb ? ya : yb) && y < (ya < yb ? yb : ya);
}

/* how far (x, y) is from the segment (ax, ay)-(bx, by) */
static double seg_dist(double x, double y, double ax, double ay, double bx, double by)
{
    double dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    double t = len > 0 ? ((x - ax) * dx + (y - ay) * dy) / len : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    double ex = ax + t * dx - x, ey = ay + t * dy - y;
    return sqrt(ex * ex + ey * ey);
}

/*
 * A doorway: the trapezoid between the column x1 (from y1a to y1b) and the column x2 (from y2a to y2b), filled with
 * `rgb`; with `outline`, its edges stroked 2 full-size pixels wide in `line`, as a painted style's canvas strokes it.
 */
void r_dng_quad(int x1, int y1a, int y1b, int x2, int y2a, int y2b, uint32_t rgb, int outline, uint32_t line)
{
    if (dng_ready != 1 || x1 == x2)
        return;
    if (x1 > x2) {
        int t;
        t = x1, x1 = x2, x2 = t;
        t = y1a, y1a = y2a, y2a = t;
        t = y1b, y1b = y2b, y2b = t;
    }
    int top = y1a < y1b ? y1a : y1b, bottom = y1a < y1b ? y1b : y1a;
    if (y2a < top) top = y2a;
    if (y2b < top) top = y2b;
    if (y2a > bottom) bottom = y2a;
    if (y2b > bottom) bottom = y2b;
    uint16_t c = rgb565(rgb);
    for (int vy = top >> 1; vy <= bottom >> 1 && vy < DNG_H; vy++) {
        if (vy < 0)
            continue;
        for (int vx = x1 >> 1; vx <= x2 >> 1 && vx < DNG_W; vx++) {
            if (vx < 0)
                continue;
            int n = 0; /* the four full-size pixels this one stands for, sampled at their centres */
            for (int k = 0; k < 4; k++)
                n += in_door(2 * vx + (k & 1) + 0.5, 2 * vy + (k >> 1) + 0.5, x1, y1a, y1b, x2, y2a, y2b);
            if (n == 4)
                dng_view[vy][vx] = c;
            else if (n)
                dng_view[vy][vx] = mix565(dng_view[vy][vx], c, n * 255 / 4);
        }
    }
    if (!outline)
        return;
    uint16_t lc = rgb565(line);
    for (int vy = (top - 2) >> 1; vy <= (bottom + 2) >> 1 && vy < DNG_H; vy++) {
        if (vy < 0)
            continue;
        for (int vx = (x1 - 2) >> 1; vx <= (x2 + 2) >> 1 && vx < DNG_W; vx++) {
            if (vx < 0)
                continue;
            int n = 0;
            for (int k = 0; k < 4; k++) {
                double px = 2 * vx + (k & 1) + 0.5, py = 2 * vy + (k >> 1) + 0.5;
                double d = seg_dist(px, py, x1, y1a, x1, y1b);
                double e = seg_dist(px, py, x2, y2a, x2, y2b);
                if (e < d) d = e;
                e = seg_dist(px, py, x1, y1a, x2, y2a);
                if (e < d) d = e;
                e = seg_dist(px, py, x1, y1b, x2, y2b);
                if (e < d) d = e;
                n += d <= 1.0;
            }
            if (n == 4)
                dng_view[vy][vx] = lc;
            else if (n)
                dng_view[vy][vx] = mix565(dng_view[vy][vx], lc, n * 255 / 4);
        }
    }
}

void r_dng_fill(int x, int y, int w, int h, uint32_t rgb)
{
    uint16_t c = rgb565(rgb);
    for (int yy = y >> 1; yy < (y + h + 1) >> 1; yy++)
        for (int xx = x >> 1; xx < (x + w + 1) >> 1; xx++)
            if (xx >= 0 && xx < DNG_W && yy >= 0 && yy < DNG_H)
                dng_view[yy][xx] = c;
}

/* the secret writing: band `k` of the baked sheet (600x80 at the view's rows 242..322), averaged 2:1 over the view */
void r_dng_secret(int k)
{
    SDL_Surface *s = load_rgba("graphics/Standard-Secrets.png");
    if (!s)
        return;
    for (int y = 0; y < 40; y++) {
        int vy = 121 + y;
        for (int x = 0; x < DNG_W; x++) {
            int r = 0, g = 0, b = 0, a = 0;
            for (int q = 0; q < 4; q++) {
                int sx = 2 * x + (q & 1), sy = k * 80 + 2 * y + (q >> 1);
                if (sy >= s->h || sx >= s->w)
                    continue;
                const uint8_t *p = (const uint8_t *)s->pixels + sy * s->pitch + sx * 4;
                r += p[0] * p[3], g += p[1] * p[3], b += p[2] * p[3], a += p[3];
            }
            if (!a)
                continue;
            int vr, vg, vb, al = a / 4;
            unpack(dng_view[vy][x], &vr, &vg, &vb);
            /* premultiplied average over the view */
            dng_view[vy][x] = pack((r / 4 + vr * (255 - al)) / 255, (g / 4 + vg * (255 - al)) / 255, (b / 4 + vb * (255 - al)) / 255);
        }
    }
    SDL_FreeSurface(s);
}

/* black at alpha/256 over the whole view (a dying torch) */
void r_dng_dim(int alpha)
{
    for (int y = 0; y < DNG_H; y++)
        for (int x = 0; x < DNG_W; x++) {
            int r, g, b;
            unpack(dng_view[y][x], &r, &g, &b);
            dng_view[y][x] = pack(r * (256 - alpha) >> 8, g * (256 - alpha) >> 8, b * (256 - alpha) >> 8);
        }
}

void r_dng_finish(void) {} /* the view is composed at the size it is shown */

/* the kept view at (px, py), w x h: 300x256 copied, any other size area-averaged from it */
void r_dng_show(int px, int py, int w, int h)
{
    if (dng_ready != 1 || w <= 0 || h <= 0)
        return;
    grid_clear(px, py, w, h);
    fb_dirty = 1;
    if (w == DNG_W && h == DNG_H) {
        for (int y = 0; y < h; y++) {
            int yy = py + y;
            int x0 = px < 0 ? -px : 0, x1 = px + w > FB_W ? FB_W - px : w;
            if (yy >= 0 && yy < FB_H && x1 > x0)
                memcpy(fb + yy * FB_W + px + x0, dng_view[y] + x0, (size_t)(x1 - x0) * 2);
        }
        return;
    }
    for (int y = 0; y < h; y++) {
        int yy = py + y;
        if (yy < 0 || yy >= FB_H)
            continue;
        int y0 = y * DNG_H / h, y1 = (y + 1) * DNG_H / h;
        if (y1 <= y0)
            y1 = y0 + 1;
        for (int x = 0; x < w; x++) {
            int xx = px + x;
            if (xx < 0 || xx >= FB_W)
                continue;
            int x0 = x * DNG_W / w, x1 = (x + 1) * DNG_W / w;
            if (x1 <= x0)
                x1 = x0 + 1;
            int r = 0, g = 0, b = 0, n = 0;
            for (int sy = y0; sy < y1; sy++)
                for (int sx = x0; sx < x1; sx++) {
                    int pr, pg, pb;
                    unpack(dng_view[sy][sx], &pr, &pg, &pb);
                    r += pr, g += pg, b += pb, n++;
                }
            fb[yy * FB_W + xx] = pack(r / n, g / n, b / n);
        }
    }
}

/* --- the combat turn's outline ------------------------------------------------------------------------------------- */

/* whether pixel (x, y)'s centre is inside the rounded rectangle */
static int in_round_rect(int x, int y, int rx, int ry, int rw, int rh, int rad)
{
    double cx = x + 0.5, cy = y + 0.5;
    if (cx < rx || cy < ry || cx > rx + rw || cy > ry + rh)
        return 0;
    double kx = cx < rx + rad ? rx + rad : cx > rx + rw - rad ? rx + rw - rad : cx;
    double ky = cy < ry + rad ? ry + rad : cy > ry + rh - rad ? ry + rh - rad : cy;
    return (cx - kx) * (cx - kx) + (cy - ky) * (cy - ky) <= (double)rad * rad;
}

void r_ring(int x, int y, int w, int h, int thick, int radius, uint32_t rgb, int clx, int cly, int clw, int clh)
{
    uint16_t c = rgb565(rgb);
    int inner_radius = radius - thick > 0 ? radius - thick : 0;
    for (int yy = y; yy < y + h; yy++) {
        if (yy < cly || yy >= cly + clh || yy < 0 || yy >= FB_H)
            continue;
        for (int xx = x; xx < x + w; xx++) {
            if (xx < clx || xx >= clx + clw || xx < 0 || xx >= FB_W)
                continue;
            if (in_round_rect(xx, yy, x, y, w, h, radius) && !in_round_rect(xx, yy, x + thick, y + thick, w - 2 * thick, h - 2 * thick, inner_radius))
                fb[yy * FB_W + xx] = c;
        }
    }
    fb_dirty = 1;
}

/* pictures, scaled once to the size asked and kept */
struct picture { char file[128]; int w, h; uint8_t *rgba; };
static struct picture pictures[8];

int r_picture(const char *file, int px, int py, int w, int h)
{
    struct picture *pic = NULL;
    for (int i = 0; i < 8 && !pic; i++)
        if (pictures[i].rgba && pictures[i].w == w && pictures[i].h == h && !strcmp(pictures[i].file, file))
            pic = &pictures[i];
    if (!pic) {
        SDL_Surface *s = load_rgba(file);
        if (!s)
            return -1;
        static int next;
        pic = &pictures[next++ % 8];
        free(pic->rgba);
        snprintf(pic->file, sizeof pic->file, "%s", file);
        pic->w = w;
        pic->h = h;
        pic->rgba = malloc((size_t)w * h * 4);
        resample(s, 0, 0, s->w, s->h, pic->rgba, w, h);
        SDL_FreeSurface(s);
    }
    grid_clear(px, py, w, h);
    for (int y = 0; y < h; y++) {
        int yy = py + y;
        if (yy < 0 || yy >= FB_H)
            continue;
        const uint8_t *src = pic->rgba + (size_t)y * w * 4;
        for (int x = 0; x < w; x++, src += 4) {
            int xx = px + x, a = src[3], r, g, b;
            if (xx < 0 || xx >= FB_W || a == 0)
                continue;
            uint16_t *p = fb + yy * FB_W + xx;
            unpack(*p, &r, &g, &b);
            *p = pack(src[0] + r * (255 - a) / 255, src[1] + g * (255 - a) / 255, src[2] + b * (255 - a) / 255);
        }
    }
    fb_dirty = 1;
    return 0;
}

/* --- save-under --------------------------------------------------------------------------------------------------- */

struct saved { int used, px, py, w, h; uint16_t *pixels; char cells[ROWS][COLS]; uint8_t inv[ROWS][COLS]; };
#define SAVES 16
static struct saved saves[SAVES];

int r_save(int px, int py, int w, int h)
{
    if (!clip(&px, &py, &w, &h))
        return -1;
    for (int i = 0; i < SAVES; i++) {
        struct saved *s = &saves[i];
        if (s->used)
            continue;
        s->used = 1;
        s->px = px;
        s->py = py;
        s->w = w;
        s->h = h;
        s->pixels = malloc((size_t)w * h * 2);
        for (int y = 0; y < h; y++)
            memcpy(s->pixels + y * w, fb + (py + y) * FB_W + px, (size_t)w * 2);
        memcpy(s->cells, grid, sizeof grid);
        memcpy(s->inv, inv, sizeof inv);
        return i;
    }
    fprintf(stderr, "u3: save-under slots exhausted\n");
    return -1;
}

void r_restore(int id)
{
    if (id < 0 || id >= SAVES || !saves[id].used)
        return;
    struct saved *s = &saves[id];
    for (int y = 0; y < s->h; y++)
        memcpy(fb + (s->py + y) * FB_W + s->px, s->pixels + y * s->w, (size_t)s->w * 2);
    int c0, r0, c1, r1;
    covered(s->px, s->py, s->w, s->h, &c0, &r0, &c1, &r1);
    for (int r = r0; r < r1; r++) {
        memcpy(&grid[r][c0], &s->cells[r][c0], c1 > c0 ? c1 - c0 : 0);
        memcpy(&inv[r][c0], &s->inv[r][c0], c1 > c0 ? c1 - c0 : 0);
    }
    free(s->pixels);
    s->pixels = NULL;
    s->used = 0;
    fb_dirty = 1;
}

/* --- dumps -------------------------------------------------------------------------------------------------------- */

int r_dump_ppm(const char *path)
{
    FILE *f = fopen(path, "wb");
    if (!f)
        return -1;
    fprintf(f, "P6\n%d %d\n255\n", FB_W, FB_H);
    static uint8_t row[FB_W * 3];
    for (int y = 0; y < FB_H; y++) {
        for (int x = 0; x < FB_W; x++) {
            int r, g, b;
            unpack(fb[y * FB_W + x], &r, &g, &b);
            row[x * 3] = r;
            row[x * 3 + 1] = g;
            row[x * 3 + 2] = b;
        }
        fwrite(row, 1, sizeof row, f);
    }
    return fclose(f);
}

/* a grid cell into UTF-8 (Latin-1 letters take two bytes) */
static char *put_cell(char *o, char c)
{
    unsigned char u = (unsigned char)c;
    if (u < 0x80)
        *o++ = c;
    else {
        *o++ = (char)(0xc0 | u >> 6);
        *o++ = (char)(0x80 | (u & 0x3f));
    }
    return o;
}

const char *r_text_grid(void)
{
    static char out[ROWS * (2 * COLS + 1) + 1];
    char *o = out;
    for (int r = 0; r < ROWS; r++) {
        for (int c = 0; c < COLS; c++)
            o = put_cell(o, grid[r][c]);
        *o++ = '\n';
    }
    *o = 0;
    return out;
}

const char *r_inverse_text(void)
{
    static char out[ROWS * (2 * COLS + 1) + 1];
    char *o = out;
    for (int r = 0; r < ROWS; r++) {
        int any = 0;
        for (int c = 0; c < COLS; c++)
            if (inv[r][c]) {
                if (!any && o > out)
                    *o++ = '|';
                o = put_cell(o, grid[r][c]);
                any = 1;
            }
    }
    *o = 0;
    return out;
}

int r_dump_text(const char *path)
{
    FILE *f = fopen(path, "w");
    if (!f)
        return -1;
    fputs(r_text_grid(), f);
    fprintf(f, "inverse: %s\n", r_inverse_text());
    return fclose(f);
}
