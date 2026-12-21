/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * raster.h: the u3 host's screen, a persistent 640x384 RGB565 bitmap that JS draws on through `__native`, as the
 * browser version draws on its canvas: 40x24 cells of 16 pixels. Alongside it a 40x24 text grid records the letters
 * drawn, so a test can read the screen as text.
 */
#ifndef U3_RASTER_H
#define U3_RASTER_H
#include <stdint.h>

#define FB_W 640
#define FB_H 384
#define CELL 16
#define COLS 40
#define ROWS 24

extern uint16_t fb[FB_W * FB_H];
/* set by every drawing call; the frame loop presents and clears it */
extern int fb_dirty;

/* Load the font and UI sheets (upstream's graphics/<set>-Font.png, -UI.png). 0 on success. */
int r_init(const char *data_dir, const char *set);
int r_set(const char *set);   /* load another tile set (its file stem); -1 and the old one stays if it cannot */
int r_tile_source(void);       /* the sheet's own pixels per tile, what scroll offsets count in */

/* Colours are 0xRRGGBB. */
void r_fill(int px, int py, int w, int h, uint32_t rgb);
void r_invert(int px, int py, int w, int h);
/* mix `rgb` over the rectangle at alpha/256 */
void r_blend(int px, int py, int w, int h, uint32_t rgb, int alpha);
/* letters at cell (cx, cy), `fg` over `bg` */
void r_text(int cx, int cy, const char *s, int n, uint32_t fg, uint32_t bg);
/* one letter at full size (32x32) at pixel (px, py): the text-mode map's tiles */
void r_glyph32(int px, int py, int ch, uint32_t fg, uint32_t bg);
/* piece (column, row) of the UI sheet at cell (cx, cy) */
void r_piece(int col, int row, int cx, int cy);
/* piece (column, row) of the UI sheet at pixel (px, py) (the dungeon map's small pieces) */
void r_piece_px(int col, int row, int px, int py);

/*
 * Sheet cell (column * 16 + row) of the tile sheet at pixel (px, py), `size` pixels square: 32 (the map) and 16 (the
 * party's half-size figures) drawn from the sheet, anything else as the tile's average colour (the mini map).
 * `scroll` is in the sheet's own pixels (graphics.ts counts them so); `letter`, if not 0, goes in the text grid.
 */
#define TILE_MASKED 1 /* through the sheet's transparency (creatures, objects); otherwise opaque over black */
#define TILE_FLIP 2   /* mirrored left to right (the horse facing east) */
#define TILE_GREEN 4  /* every pixel green, shading kept (a poisoned member); implies masked */
void r_tile(int cell, int px, int py, int size, int flags, int scroll, int letter, int height);
/* small RGBA pictures JS paints once (the moons): defined by id, drawn blended */
void r_sprite_define(int id, int w, int h, const uint8_t *rgba);
void r_sprite(int id, int px, int py);
/* the frame's light and dark edge colours (upstream's chrome(), for the map page's cursor) */
void r_ui_chrome(uint32_t *light, uint32_t *dark);
/* a sprite made from the screen's pixels (the map page's art, composed once) */
void r_sprite_capture(int id, int px, int py, int w, int h);
/* an antialiased disc (width <= 0) or ring of that line width centred on the circle */
void r_circle(double cx, double cy, double radius, double width, uint32_t rgb);

/* the first-person dungeon, composed at upstream's 600x512 (dungeonView.ts) and shown at half size */
int r_dng_begin(void); /* the empty corridor; 0 if the sheet is missing */
void r_dng_piece(int sx, int sy, int sw, int sh, int dx, int dy, int dw, int dh, int masked);
void r_dng_quad(int x1, int y1a, int y1b, int x2, int y2a, int y2b, uint32_t rgb, int outline, uint32_t line);
void r_dng_fill(int x, int y, int w, int h, uint32_t rgb);
void r_dng_secret(int k);
void r_dng_dim(int alpha);
void r_dng_finish(void);
void r_dng_show(int px, int py, int w, int h);

/* a rounded ring `thick` pixels wide inside the rectangle (the combat turn's outline), clipped to a rectangle */
void r_ring(int x, int y, int w, int h, int thick, int radius, uint32_t rgb, int clx, int cly, int clw, int clh);

/* a picture file (relative to the data directory) scaled into the rectangle; 0 on success */
int r_picture(const char *file, int px, int py, int w, int h);

/* save-under: a copy of a rectangle (pixels and letters), put back and freed by r_restore */
int r_save(int px, int py, int w, int h);
void r_restore(int id);

/* the screen as a PNG-less dump: binary PPM, and the text grid as 24 lines */
int r_dump_ppm(const char *path);
int r_dump_text(const char *path);
/* the text grid as one string of 24 newline-ended lines (static buffer) */
const char *r_text_grid(void);
/* the letters shown inverted (cursor bars, highlighted boxes), each row's run separated by | (static buffer) */
const char *r_inverse_text(void);

#endif
