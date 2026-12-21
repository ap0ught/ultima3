/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * u3: the Ultima III host for the RG35XX (Route B). Upstream's game logic runs unmodified under QuickJS; this
 * program is everything the browser was: the screen (raster.c, presented through GLES2), the pad, the clock and
 * the frame loop, and localStorage (one file per key, written atomically and only when it changed).
 *
 *   u3 [options] [BUNDLE.qbc|BUNDLE.js] [-- game args]
 *     --data DIR     upstream's public/ files (resources.json, graphics/); default <exe dir>/data
 *     --save DIR     where localStorage's files go (the save, the settings); default <exe dir>/saves
 *     --headless     no window and no pad (x86 tests); the screen exists only for dumps
 *     --fast         a virtual clock that advances one frame per loop turn, with no waiting (scripted tests)
 *     --shots DIR    where native.shot() writes its dumps (PPM + text); default .
 *     --stats        a line of frame statistics every 10 s on stderr
 *     --mute         no sound device (the sound's clocks still run, with the frame loop)
 *     --wav FILE     the sound written to FILE (44.1 kHz stereo) instead of played: tests, with --headless
 *   u3 --compile IN.js OUT.qbc
 *
 * The JS side (js/u3/) sees `__native` (the calls below) and is driven by the host through two globals:
 *   __timer(nowMs)  the earliest timer due by then, if any (called until none is left, before __frame)
 *   __frame(nowMs)  once per frame: animation frames, the pad (upstream's GamepadReader) and any script
 *   __key(key)      a key from a keyboard (x86 runs, a USB keyboard), already in upstream's key codes
 * After each, the host runs the job queue dry, so the game advances to its next await within the frame.
 *
 * Buttons: the pad is handed to JS in the W3C standard layout upstream reads (buttons[0] accepts, [1] backs out).
 * The RG35XX's A (right face button, SDL b0) is [0] and its B (bottom, b1) is [1]: A accepts, B goes back.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <SDL.h>
#ifdef U3_GL
#include <GLES2/gl2.h>
#endif
#include "quickjs.h"
#include "raster.h"
#include "audio.h"

static JSRuntime *rt;
static JSContext *ctx;
static char exe_dir[512], data_dir[512], save_dir[512], shots_dir[512] = ".";
static int headless, fast, stats, mute, running = 1, exit_code;
static FILE *wav_out;
static long wav_frames;
static volatile sig_atomic_t got_signal, signal_from;
static double virtual_ms;
static uint32_t pad_bits; /* W3C standard-mapping button indices */
#ifdef U3_GL
static void gl_present(void);
#endif

/* --- small helpers ------------------------------------------------------------------------------------------------ */

static double real_ms(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
}
static double now_ms(void) { return fast ? virtual_ms : real_ms(); }

static uint8_t *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t *buf = malloc(n + 1);
    if (n < 0 || fread(buf, 1, n, f) != (size_t)n) {
        free(buf);
        fclose(f);
        return NULL;
    }
    buf[n] = 0;
    fclose(f);
    *len = n;
    return buf;
}

static void mkdirs(const char *dir)
{
    char p[512];
    snprintf(p, sizeof p, "%s", dir);
    for (char *s = p + 1; *s; s++)
        if (*s == '/') {
            *s = 0;
            mkdir(p, 0755);
            *s = '/';
        }
    mkdir(p, 0755);
}

static void print_exception(JSContext *c, JSValue exc)
{
    const char *s = JS_ToCString(c, exc);
    fprintf(stderr, "u3: exception: %s\n", s ? s : "?");
    JS_FreeCString(c, s);
    JSValue st = JS_GetPropertyStr(c, exc, "stack");
    if (!JS_IsUndefined(st)) {
        s = JS_ToCString(c, st);
        fprintf(stderr, "%s\n", s ? s : "");
        JS_FreeCString(c, s);
    }
    JS_FreeValue(c, st);
    JS_FreeValue(c, exc);
}

/* --- localStorage: one file per key in the save directory --------------------------------------------------------- */

/* a key as a file name: letters, digits, dot, dash and underscore kept, anything else '_' */
static void key_path(const char *key, char *out, size_t n)
{
    char name[128];
    size_t i = 0;
    for (; key[i] && i < sizeof name - 1; i++) {
        char c = key[i];
        name[i] = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_' ? c : '_';
    }
    name[i] = 0;
    snprintf(out, n, "%s/%s", save_dir, name);
}

/* what each key last held on disk, so a write that changes nothing is skipped */
struct stored { char key[128]; char *value; size_t len; };
static struct stored store[32];

static struct stored *stored_for(const char *key)
{
    for (int i = 0; i < 32; i++)
        if (store[i].value && !strcmp(store[i].key, key))
            return &store[i];
    return NULL;
}

static void remember(const char *key, const char *value, size_t len)
{
    struct stored *s = stored_for(key);
    for (int i = 0; i < 32 && !s; i++)
        if (!store[i].value)
            s = &store[i];
    if (!s)
        return;
    free(s->value);
    snprintf(s->key, sizeof s->key, "%s", key);
    s->value = malloc(len + 1);
    memcpy(s->value, value, len);
    s->value[len] = 0;
    s->len = len;
}

static long storage_writes;

/* write-to-temporary, fsync, rename, fsync the directory: a crash leaves the old file or the new, never half */
static int atomic_write(const char *path, const char *data, size_t len)
{
    char tmp[600];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0)
        return -1;
    size_t done = 0;
    while (done < len) {
        ssize_t w = write(fd, data + done, len - done);
        if (w < 0 && errno == EINTR)
            continue;
        if (w <= 0) {
            close(fd);
            unlink(tmp);
            return -1;
        }
        done += w;
    }
    if (fsync(fd) < 0 || close(fd) < 0 || rename(tmp, path) < 0) {
        unlink(tmp);
        return -1;
    }
    int dfd = open(save_dir, O_RDONLY | O_DIRECTORY);
    if (dfd >= 0) {
        fsync(dfd);
        close(dfd);
    }
    storage_writes++;
    return 0;
}

static JSValue n_storageGet(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *key = JS_ToCString(c, argv[0]);
    if (!key)
        return JS_EXCEPTION;
    JSValue r = JS_NULL;
    struct stored *s = stored_for(key);
    if (s)
        r = JS_NewStringLen(c, s->value, s->len);
    else {
        char path[600];
        size_t len;
        key_path(key, path, sizeof path);
        uint8_t *buf = read_file(path, &len);
        if (buf) {
            remember(key, (char *)buf, len);
            r = JS_NewStringLen(c, (char *)buf, len);
            free(buf);
        }
    }
    JS_FreeCString(c, key);
    return r;
}

static JSValue n_storageSet(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    size_t len;
    const char *key = JS_ToCString(c, argv[0]);
    const char *value = JS_ToCStringLen(c, &len, argv[1]);
    int ok = 0;
    if (key && value) {
        struct stored *s = stored_for(key);
        if (s && s->len == len && !memcmp(s->value, value, len))
            ok = 1; /* unchanged: nothing written */
        else {
            char path[600];
            key_path(key, path, sizeof path);
            mkdirs(save_dir);
            ok = atomic_write(path, value, len) == 0;
            if (ok)
                remember(key, value, len);
            else
                fprintf(stderr, "u3: cannot write %s: %s\n", path, strerror(errno));
        }
    }
    JS_FreeCString(c, key);
    JS_FreeCString(c, value);
    return ok ? JS_TRUE : JS_ThrowInternalError(c, "storage write failed");
}

static JSValue n_storageRemove(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *key = JS_ToCString(c, argv[0]);
    if (!key)
        return JS_EXCEPTION;
    char path[600];
    key_path(key, path, sizeof path);
    struct stored *s = stored_for(key);
    if (s) {
        free(s->value);
        s->value = NULL;
    }
    if (unlink(path) == 0)
        storage_writes++;
    JS_FreeCString(c, key);
    return JS_UNDEFINED;
}

/* --- the rest of __native ----------------------------------------------------------------------------------------- */

static JSValue n_log(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *s = JS_ToCString(c, argv[0]);
    if (s) {
        fprintf(stderr, "%s\n", s);
        JS_FreeCString(c, s);
    }
    return JS_UNDEFINED;
}

static JSValue n_now(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv) { return JS_NewFloat64(c, now_ms()); }

static JSValue read_into_string(JSContext *c, const char *path)
{
    size_t len;
    uint8_t *buf = read_file(path, &len);
    if (!buf)
        return JS_ThrowReferenceError(c, "cannot read %s", path);
    JSValue r = JS_NewStringLen(c, (const char *)buf, len);
    free(buf);
    return r;
}

/* a file of upstream's public/ (resources.json) */
static JSValue n_readData(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *name = JS_ToCString(c, argv[0]);
    if (!name)
        return JS_EXCEPTION;
    char path[1024];
    snprintf(path, sizeof path, "%s/%s", data_dir, name);
    JS_FreeCString(c, name);
    return read_into_string(c, path);
}

/* any file, by its path (a test script) */
static JSValue n_readFile(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *path = JS_ToCString(c, argv[0]);
    if (!path)
        return JS_EXCEPTION;
    JSValue r = read_into_string(c, path);
    JS_FreeCString(c, path);
    return r;
}

static JSValue n_quit(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t code = 0;
    if (argc > 0)
        JS_ToInt32(c, &code, argv[0]);
    exit_code = code;
#ifdef U3_GL
    /* the screen as it stands when the game quits is the last one shown, and the one that fades: what the game
       draws after (upstream's title, when Quit and save returns to it) never reaches the panel */
    if (running && !headless && fb_dirty) {
        fb_dirty = 0;
        gl_present();
    }
#endif
    running = 0;
    return JS_UNDEFINED;
}

static int32_t arg_int(JSContext *c, JSValueConst v)
{
    int32_t i = 0;
    JS_ToInt32(c, &i, v);
    return i;
}
static uint32_t arg_colour(JSContext *c, int argc, JSValueConst *argv, int i, uint32_t dflt)
{
    if (i >= argc || JS_IsUndefined(argv[i]) || JS_IsNull(argv[i]))
        return dflt;
    uint32_t u = 0;
    JS_ToUint32(c, &u, argv[i]);
    return u & 0xffffff;
}

static JSValue n_fill(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_fill(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]), arg_colour(c, argc, argv, 4, 0));
    return JS_UNDEFINED;
}
static JSValue n_invert(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_invert(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]));
    return JS_UNDEFINED;
}
static JSValue n_blend(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_blend(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]), arg_colour(c, argc, argv, 4, 0xffffff), arg_int(c, argv[5]));
    return JS_UNDEFINED;
}
static JSValue n_text(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    size_t len;
    const char *s = JS_ToCStringLen(c, &len, argv[2]);
    if (!s)
        return JS_EXCEPTION;
    r_text(arg_int(c, argv[0]), arg_int(c, argv[1]), s, (int)len, arg_colour(c, argc, argv, 3, 0xffffff), arg_colour(c, argc, argv, 4, 0));
    JS_FreeCString(c, s);
    return JS_UNDEFINED;
}
static JSValue n_glyph32(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_glyph32(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_colour(c, argc, argv, 3, 0xffffff), arg_colour(c, argc, argv, 4, 0));
    return JS_UNDEFINED;
}
static JSValue n_piece(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_piece(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]));
    return JS_UNDEFINED;
}
static JSValue n_piecePx(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_piece_px(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]));
    return JS_UNDEFINED;
}
/* tileSet(stem): load another tile set; true if it loaded (else the one in use stays) */
static JSValue n_tileSet(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    const char *name = JS_ToCString(c, argv[0]);
    if (!name)
        return JS_EXCEPTION;
    int ok = r_set(name) == 0;
    JS_FreeCString(c, name);
    return JS_NewBool(c, ok);
}
static JSValue n_tileSource(JSContext *c, JSValueConst t, int argc, JSValueConst *argv) { return JS_NewInt32(c, r_tile_source()); }
static JSValue n_tile(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_tile(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]), argc > 4 ? arg_int(c, argv[4]) : 0,
           argc > 5 ? arg_int(c, argv[5]) : 0, argc > 6 ? arg_int(c, argv[6]) : 0, argc > 7 ? arg_int(c, argv[7]) : 0);
    return JS_UNDEFINED;
}
/* defineSprite(id, w, h, Uint8Array of w*h RGBA) */
static JSValue n_defineSprite(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    int w = arg_int(c, argv[1]), h = arg_int(c, argv[2]);
    size_t off, len, bpe, buf_len;
    JSValue ab = JS_GetTypedArrayBuffer(c, argv[3], &off, &len, &bpe);
    if (JS_IsException(ab))
        return ab;
    uint8_t *p = JS_GetArrayBuffer(c, &buf_len, ab);
    if (p && len >= (size_t)w * h * 4)
        r_sprite_define(arg_int(c, argv[0]), w, h, p + off);
    JS_FreeValue(c, ab);
    return JS_UNDEFINED;
}
static JSValue n_sprite(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_sprite(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]));
    return JS_UNDEFINED;
}
static JSValue n_ring(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_ring(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]), arg_int(c, argv[4]), arg_int(c, argv[5]),
           arg_colour(c, argc, argv, 6, 0xffffff), arg_int(c, argv[7]), arg_int(c, argv[8]), arg_int(c, argv[9]), arg_int(c, argv[10]));
    return JS_UNDEFINED;
}
static double arg_num(JSContext *c, JSValueConst v)
{
    double d = 0;
    JS_ToFloat64(c, &d, v);
    return d;
}
static JSValue n_spriteCapture(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_sprite_capture(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]), arg_int(c, argv[4]));
    return JS_UNDEFINED;
}
static JSValue n_circle(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_circle(arg_num(c, argv[0]), arg_num(c, argv[1]), arg_num(c, argv[2]), arg_num(c, argv[3]), arg_colour(c, argc, argv, 4, 0xffffff));
    return JS_UNDEFINED;
}
static JSValue n_chrome(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    uint32_t light, dark;
    r_ui_chrome(&light, &dark);
    JSValue a = JS_NewArray(c);
    JS_SetPropertyUint32(c, a, 0, JS_NewUint32(c, light));
    JS_SetPropertyUint32(c, a, 1, JS_NewUint32(c, dark));
    return a;
}
static JSValue n_dngBegin(JSContext *c, JSValueConst t, int argc, JSValueConst *argv) { return JS_NewBool(c, r_dng_begin()); }
static JSValue n_dngPiece(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    int a[9];
    for (int i = 0; i < 9; i++)
        a[i] = i < argc ? (int)floor(arg_num(c, argv[i])) : 0;
    r_dng_piece(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8]);
    return JS_UNDEFINED;
}
static JSValue n_dngQuad(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    /* dngQuad(x1, y1a, y1b, x2, y2a, y2b, fill, line?): the outline only when a line colour is given */
    r_dng_quad(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]), arg_int(c, argv[4]), arg_int(c, argv[5]),
               arg_colour(c, argc, argv, 6, 0), argc > 7 && !JS_IsUndefined(argv[7]), arg_colour(c, argc, argv, 7, 0));
    return JS_UNDEFINED;
}
static JSValue n_dngFill(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_dng_fill((int)floor(arg_num(c, argv[0])), (int)floor(arg_num(c, argv[1])), (int)ceil(arg_num(c, argv[2])), (int)ceil(arg_num(c, argv[3])),
               arg_colour(c, argc, argv, 4, 0));
    return JS_UNDEFINED;
}
static JSValue n_dngSecret(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_dng_secret(arg_int(c, argv[0]));
    return JS_UNDEFINED;
}
static JSValue n_dngDim(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_dng_dim(arg_int(c, argv[0]));
    return JS_UNDEFINED;
}
static JSValue n_dngFinish(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_dng_finish();
    return JS_UNDEFINED;
}
static JSValue n_dngShow(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_dng_show(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]));
    return JS_UNDEFINED;
}
static JSValue n_picture(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    const char *f = JS_ToCString(c, argv[0]);
    if (!f)
        return JS_EXCEPTION;
    int r = r_picture(f, arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3]), arg_int(c, argv[4]));
    JS_FreeCString(c, f);
    return JS_NewBool(c, r == 0);
}
static JSValue n_save(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    return JS_NewInt32(c, r_save(arg_int(c, argv[0]), arg_int(c, argv[1]), arg_int(c, argv[2]), arg_int(c, argv[3])));
}
static JSValue n_restore(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    r_restore(arg_int(c, argv[0]));
    return JS_UNDEFINED;
}
static JSValue n_pad(JSContext *c, JSValueConst t, int argc, JSValueConst *argv) { return JS_NewUint32(c, pad_bits); }

/* the screen dumped as <shots>/<name>.ppm and .txt */
static JSValue n_shot(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    const char *name = JS_ToCString(c, argv[0]);
    if (!name)
        return JS_EXCEPTION;
    char path[1024];
    mkdirs(shots_dir);
    snprintf(path, sizeof path, "%s/%s.ppm", shots_dir, name);
    int ok = r_dump_ppm(path) == 0;
    snprintf(path, sizeof path, "%s/%s.txt", shots_dir, name);
    ok = ok && r_dump_text(path) == 0;
    JS_FreeCString(c, name);
    return JS_NewBool(c, ok);
}
static JSValue n_grid(JSContext *c, JSValueConst t, int argc, JSValueConst *argv) { return JS_NewString(c, r_text_grid()); }
static JSValue n_inverse(JSContext *c, JSValueConst t, int argc, JSValueConst *argv) { return JS_NewString(c, r_inverse_text()); }

static void proc_mem(long *rss, long *hwm)
{
    char line[256];
    FILE *f = fopen("/proc/self/status", "r");
    *rss = *hwm = 0;
    if (!f)
        return;
    while (fgets(line, sizeof line, f)) {
        if (!strncmp(line, "VmRSS:", 6))
            *rss = atol(line + 6);
        else if (!strncmp(line, "VmHWM:", 6))
            *hwm = atol(line + 6);
    }
    fclose(f);
}

static JSValue n_mem(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    long rss, hwm;
    JSMemoryUsage u;
    proc_mem(&rss, &hwm);
    JS_ComputeMemoryUsage(rt, &u);
    JSValue o = JS_NewObject(c);
    JS_SetPropertyStr(c, o, "rss", JS_NewInt64(c, rss));
    JS_SetPropertyStr(c, o, "hwm", JS_NewInt64(c, hwm));
    JS_SetPropertyStr(c, o, "heap", JS_NewInt64(c, u.malloc_size));
    JS_SetPropertyStr(c, o, "writes", JS_NewInt64(c, storage_writes));
    return o;
}

/* --- sound: js/u3/webaudio.ts's Web Audio on host/audio.c ------------------------------------------------------- */

/* a data file's bytes (fetch): an ArrayBuffer, or null */
static JSValue n_readDataBuffer(JSContext *c, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *name = JS_ToCString(c, argv[0]);
    if (!name)
        return JS_EXCEPTION;
    char path[1024];
    snprintf(path, sizeof path, "%s/%s", data_dir, name);
    JS_FreeCString(c, name);
    size_t len;
    uint8_t *buf = strstr(path, "..") ? NULL : read_file(path, &len);
    if (!buf)
        return JS_NULL;
    JSValue r = JS_NewArrayBufferCopy(c, buf, len);
    free(buf);
    return r;
}

static JSValue n_audioContext(JSContext *c, JSValueConst t, int argc, JSValueConst *argv) { return JS_NewInt32(c, audio_context()); }
static JSValue n_audioTime(JSContext *c, JSValueConst t, int argc, JSValueConst *argv) { return JS_NewFloat64(c, audio_time(arg_int(c, argv[0]))); }
static JSValue n_audioSuspend(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    audio_suspend(arg_int(c, argv[0]), JS_ToBool(c, argv[1]));
    return JS_UNDEFINED;
}

/* decodeAudioData: [buffer, seconds], or null */
static JSValue n_audioDecode(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    size_t len;
    uint8_t *p = JS_GetArrayBuffer(c, &len, argv[0]);
    double seconds = 0;
    int id = p ? audio_decode(p, len, &seconds) : -1;
    if (id < 0)
        return JS_NULL;
    JSValue a = JS_NewArray(c);
    JS_SetPropertyUint32(c, a, 0, JS_NewInt32(c, id));
    JS_SetPropertyUint32(c, a, 1, JS_NewFloat64(c, seconds));
    return a;
}

static JSValue n_audioBus(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    return JS_NewInt32(c, audio_bus(arg_int(c, argv[0]), (float)arg_num(c, argv[1])));
}

/* an event on a bus's gain: kind 0 setValueAtTime, 1 linearRampToValueAtTime, 2 cancelScheduledValues */
static JSValue n_audioParam(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    int bus = arg_int(c, argv[0]), kind = arg_int(c, argv[1]);
    double value = arg_num(c, argv[2]), seconds = arg_num(c, argv[3]);
    if (kind == 2)
        audio_bus_cancel(bus, seconds);
    else
        audio_bus_event(bus, kind, (float)value, seconds);
    return JS_UNDEFINED;
}

static JSValue n_audioParamValue(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    return JS_NewFloat64(c, audio_bus_value(arg_int(c, argv[0])));
}

/* audioStart(ctx, source, rate, when, stop, gain, events[], bus): the voice, or -1 */
static JSValue n_audioStart(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    float events[3 * 16];
    int64_t n = 0;
    JS_GetLength(c, argv[6], &n);
    if (n > 3 * 16)
        n = 3 * 16;
    for (int i = 0; i < n; i++) {
        JSValue v = JS_GetPropertyUint32(c, argv[6], i);
        events[i] = (float)arg_num(c, v);
        JS_FreeValue(c, v);
    }
    int id = audio_start(arg_int(c, argv[0]), arg_int(c, argv[1]), (float)arg_num(c, argv[2]), arg_num(c, argv[3]), arg_num(c, argv[4]),
                         (float)arg_num(c, argv[5]), events, (int)(n / 3), arg_int(c, argv[7]));
    return JS_NewInt32(c, id);
}

static JSValue n_audioStop(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    audio_stop(arg_int(c, argv[0]), arg_num(c, argv[1]));
    return JS_UNDEFINED;
}

/* the voices ended since the last call, or null when none did */
static JSValue n_audioEnded(JSContext *c, JSValueConst t, int argc, JSValueConst *argv)
{
    int ids[256];
    int n = audio_ended(ids, 256);
    if (!n)
        return JS_NULL;
    JSValue a = JS_NewArray(c);
    for (int i = 0; i < n; i++)
        JS_SetPropertyUint32(c, a, i, JS_NewInt32(c, ids[i]));
    return a;
}

static void add_native(int argc, char **argv)
{
    static const JSCFunctionListEntry fns[] = {
        JS_CFUNC_DEF("log", 1, n_log),
        JS_CFUNC_DEF("now", 0, n_now),
        JS_CFUNC_DEF("readData", 1, n_readData),
        JS_CFUNC_DEF("readFile", 1, n_readFile),
        JS_CFUNC_DEF("storageGet", 1, n_storageGet),
        JS_CFUNC_DEF("storageSet", 2, n_storageSet),
        JS_CFUNC_DEF("storageRemove", 1, n_storageRemove),
        JS_CFUNC_DEF("quit", 1, n_quit),
        JS_CFUNC_DEF("fill", 5, n_fill),
        JS_CFUNC_DEF("invert", 4, n_invert),
        JS_CFUNC_DEF("blend", 6, n_blend),
        JS_CFUNC_DEF("text", 5, n_text),
        JS_CFUNC_DEF("glyph32", 5, n_glyph32),
        JS_CFUNC_DEF("piece", 4, n_piece),
        JS_CFUNC_DEF("picture", 5, n_picture),
        JS_CFUNC_DEF("piecePx", 4, n_piecePx),
        JS_CFUNC_DEF("tile", 8, n_tile),
        JS_CFUNC_DEF("tileSet", 1, n_tileSet),
        JS_CFUNC_DEF("tileSource", 0, n_tileSource),
        JS_CFUNC_DEF("spriteCapture", 5, n_spriteCapture),
        JS_CFUNC_DEF("circle", 5, n_circle),
        JS_CFUNC_DEF("chrome", 0, n_chrome),
        JS_CFUNC_DEF("dngBegin", 0, n_dngBegin),
        JS_CFUNC_DEF("dngPiece", 9, n_dngPiece),
        JS_CFUNC_DEF("dngQuad", 8, n_dngQuad),
        JS_CFUNC_DEF("dngFill", 5, n_dngFill),
        JS_CFUNC_DEF("dngSecret", 1, n_dngSecret),
        JS_CFUNC_DEF("dngDim", 1, n_dngDim),
        JS_CFUNC_DEF("dngFinish", 0, n_dngFinish),
        JS_CFUNC_DEF("dngShow", 4, n_dngShow),
        JS_CFUNC_DEF("defineSprite", 4, n_defineSprite),
        JS_CFUNC_DEF("sprite", 3, n_sprite),
        JS_CFUNC_DEF("ring", 11, n_ring),
        JS_CFUNC_DEF("save", 4, n_save),
        JS_CFUNC_DEF("restore", 1, n_restore),
        JS_CFUNC_DEF("pad", 0, n_pad),
        JS_CFUNC_DEF("shot", 1, n_shot),
        JS_CFUNC_DEF("grid", 0, n_grid),
        JS_CFUNC_DEF("inverse", 0, n_inverse),
        JS_CFUNC_DEF("mem", 0, n_mem),
        JS_CFUNC_DEF("readDataBuffer", 1, n_readDataBuffer),
        JS_CFUNC_DEF("audioContext", 0, n_audioContext),
        JS_CFUNC_DEF("audioTime", 1, n_audioTime),
        JS_CFUNC_DEF("audioSuspend", 2, n_audioSuspend),
        JS_CFUNC_DEF("audioDecode", 1, n_audioDecode),
        JS_CFUNC_DEF("audioBus", 2, n_audioBus),
        JS_CFUNC_DEF("audioParam", 4, n_audioParam),
        JS_CFUNC_DEF("audioParamValue", 1, n_audioParamValue),
        JS_CFUNC_DEF("audioStart", 8, n_audioStart),
        JS_CFUNC_DEF("audioStop", 2, n_audioStop),
        JS_CFUNC_DEF("audioEnded", 0, n_audioEnded),
    };
    JSValue g = JS_GetGlobalObject(ctx), n = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, n, fns, sizeof fns / sizeof fns[0]);
    JSValue a = JS_NewArray(ctx);
    for (int i = 0; i < argc; i++)
        JS_SetPropertyUint32(ctx, a, i, JS_NewString(ctx, argv[i]));
    JS_SetPropertyStr(ctx, n, "args", a);
    JS_SetPropertyStr(ctx, n, "headless", JS_NewBool(ctx, headless));
    JS_SetPropertyStr(ctx, n, "shotsDir", JS_NewString(ctx, shots_dir));
    JS_SetPropertyStr(ctx, n, "audioRate", JS_NewInt32(ctx, audio_rate()));
    JS_SetPropertyStr(ctx, g, "__native", n);
    JS_FreeValue(ctx, g);
}

/* --- driving JS --------------------------------------------------------------------------------------------------- */

static long jobs_run;

static int drain_jobs(void)
{
    JSContext *jctx;
    for (;;) {
        int r = JS_ExecutePendingJob(rt, &jctx);
        if (r == 0)
            return 0;
        if (r < 0) {
            print_exception(jctx, JS_GetException(jctx));
            return -1;
        }
        jobs_run++;
    }
}

/* call globalThis[name](arg) and run the job queue dry; -1 on an uncaught exception */
static int call_global(const char *name, JSValue arg)
{
    JSValue g = JS_GetGlobalObject(ctx), f = JS_GetPropertyStr(ctx, g, name);
    int rc = 0;
    if (JS_IsFunction(ctx, f)) {
        JSValue r = JS_Call(ctx, f, JS_UNDEFINED, 1, &arg);
        if (JS_IsException(r)) {
            print_exception(ctx, JS_GetException(ctx));
            rc = -1;
        }
        JS_FreeValue(ctx, r);
    }
    JS_FreeValue(ctx, f);
    JS_FreeValue(ctx, g);
    JS_FreeValue(ctx, arg);
    return rc < 0 ? rc : drain_jobs();
}

/*
 * Run the timers due at `now` one at a time, each followed by its jobs, as a browser's event loop does; -1 on an
 * exception. They run before the frame's callbacks, as in a browser frame: a timer that asks for an animation frame
 * gets it in this frame, which keeps upstream's twelve map steps a second at twelve.
 */
static int run_timers(double now)
{
    JSValue g = JS_GetGlobalObject(ctx), f = JS_GetPropertyStr(ctx, g, "__timer");
    int rc = 0;
    for (int n = 0; JS_IsFunction(ctx, f) && n < 1000; n++) {
        JSValue arg = JS_NewFloat64(ctx, now);
        JSValue r = JS_Call(ctx, f, JS_UNDEFINED, 1, &arg);
        if (JS_IsException(r)) {
            print_exception(ctx, JS_GetException(ctx));
            rc = -1;
            break;
        }
        int ran = JS_ToBool(ctx, r);
        JS_FreeValue(ctx, r);
        if (!ran)
            break;
        if (drain_jobs() < 0) {
            rc = -1;
            break;
        }
    }
    JS_FreeValue(ctx, f);
    JS_FreeValue(ctx, g);
    return rc;
}

/* --- input -------------------------------------------------------------------------------------------------------- */

/* RG35XX joystick button (SDL index, as MinUI's platform.h numbers them) -> W3C standard-mapping index */
static int w3c_button(int sdl)
{
    switch (sdl) {
    case 0: return 0;   /* A, right face button: accept */
    case 1: return 1;   /* B, bottom face button: back */
    case 2: return 2;   /* X, top */
    case 3: return 3;   /* Y, left */
    case 4: return 4;   /* L1 */
    case 5: return 5;   /* R1 */
    case 6: return 6;   /* L2 */
    case 7: return 7;   /* R2 */
    case 8: return 8;   /* SELECT */
    case 9: return 9;   /* START */
    case 10: return 16; /* MENU */
    case 13: return 12; /* d-pad up */
    case 14: return 13; /* down */
    case 15: return 14; /* left */
    case 16: return 15; /* right */
    default: return -1;
    }
}

/* a keyboard key as upstream's key codes (ui/input.ts translate), or NULL */
static const char *key_code(const SDL_KeyboardEvent *k, char *buf)
{
    switch (k->keysym.sym) {
    case SDLK_LEFT: return "\x1c";
    case SDLK_RIGHT: return "\x1d";
    case SDLK_UP: return "\x1e";
    case SDLK_DOWN: return "\x1f";
    case SDLK_RETURN: return "\r";
    case SDLK_BACKSPACE: return "\b";
    case SDLK_ESCAPE: return "\x1b";
    default: break;
    }
    SDL_Keycode s = k->keysym.sym;
    if (s >= 32 && s < 127) {
        int ch = (int)s;
        if ((k->keysym.mod & KMOD_SHIFT) && ch >= 'a' && ch <= 'z')
            ch -= 32;
        buf[0] = (char)ch;
        buf[1] = 0;
        return buf;
    }
    return NULL;
}

static void poll_events(void)
{
    SDL_Event e;
    while (SDL_PollEvent(&e)) {
        switch (e.type) {
        case SDL_QUIT:
            running = 0;
            break;
        case SDL_JOYBUTTONDOWN:
        case SDL_JOYBUTTONUP: {
            int b = w3c_button(e.jbutton.button);
            if (b >= 0) {
                if (e.type == SDL_JOYBUTTONDOWN)
                    pad_bits |= 1u << b;
                else
                    pad_bits &= ~(1u << b);
            }
            break;
        }
        case SDL_JOYHATMOTION: {
            uint32_t v = e.jhat.value;
            pad_bits &= ~(0xfu << 12);
            pad_bits |= (v & SDL_HAT_UP ? 1u << 12 : 0) | (v & SDL_HAT_DOWN ? 1u << 13 : 0) | (v & SDL_HAT_LEFT ? 1u << 14 : 0) |
                        (v & SDL_HAT_RIGHT ? 1u << 15 : 0);
            break;
        }
        case SDL_KEYDOWN: {
            char buf[2];
            const char *k = key_code(&e.key, buf);
            if (k && call_global("__key", JS_NewString(ctx, k)) < 0)
                running = 0, exit_code = 1;
            break;
        }
        default:
            break;
        }
    }
}

/* --- presenting: the 640x384 bitmap 1:1 in the middle of the 640x480 panel ---------------------------------------- */

#ifdef U3_GL
static SDL_Window *window;
static SDL_GLContext glctx;
static GLuint program, textures[3];
static GLint fade_uniform;
static int next_texture, have_frame;

static GLuint shader(GLenum type, const char *src)
{
    GLuint s = glCreateShader(type);
    glShaderSource(s, 1, &src, NULL);
    glCompileShader(s);
    GLint ok = 0;
    glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[512];
        glGetShaderInfoLog(s, sizeof log, NULL, log);
        fprintf(stderr, "u3: shader: %s\n", log);
    }
    return s;
}

static int gl_init(void)
{
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK, SDL_GL_CONTEXT_PROFILE_ES);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION, 2);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MINOR_VERSION, 0);
    SDL_GL_SetAttribute(SDL_GL_RED_SIZE, 5);
    SDL_GL_SetAttribute(SDL_GL_GREEN_SIZE, 6);
    SDL_GL_SetAttribute(SDL_GL_BLUE_SIZE, 5);
    SDL_GL_SetAttribute(SDL_GL_ALPHA_SIZE, 0);
    SDL_GL_SetAttribute(SDL_GL_DEPTH_SIZE, 0);
    SDL_GL_SetAttribute(SDL_GL_STENCIL_SIZE, 0);
    window = SDL_CreateWindow("Ultima III", SDL_WINDOWPOS_UNDEFINED, SDL_WINDOWPOS_UNDEFINED, 640, 480, SDL_WINDOW_OPENGL);
    if (!window || !(glctx = SDL_GL_CreateContext(window))) {
        fprintf(stderr, "u3: no GL window: %s\n", SDL_GetError());
        return -1;
    }
    SDL_GL_SetSwapInterval(1);
    static const char *vs = "attribute vec2 pos; attribute vec2 uv; varying vec2 v;\n"
                            "void main() { v = uv; gl_Position = vec4(pos, 0.0, 1.0); }\n";
    static const char *fs = "precision mediump float; varying vec2 v; uniform sampler2D t;\n"
                            "uniform float k; void main() { gl_FragColor = texture2D(t, v) * k; }\n";
    program = glCreateProgram();
    glAttachShader(program, shader(GL_VERTEX_SHADER, vs));
    glAttachShader(program, shader(GL_FRAGMENT_SHADER, fs));
    glBindAttribLocation(program, 0, "pos");
    glBindAttribLocation(program, 1, "uv");
    glLinkProgram(program);
    glUseProgram(program);
    glUniform1i(glGetUniformLocation(program, "t"), 0);
    fade_uniform = glGetUniformLocation(program, "k");
    glUniform1f(fade_uniform, 1.0f);
    /* three textures in turn: an upload never lands in a texture a frame still in flight samples (SGX copies it) */
    glGenTextures(3, textures);
    for (int i = 0; i < 3; i++) {
        glBindTexture(GL_TEXTURE_2D, textures[i]);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGB, FB_W, FB_H, 0, GL_RGB, GL_UNSIGNED_SHORT_5_6_5, NULL);
    }
    /* 384 of the panel's 480 lines: 48 black lines above and below */
    static const GLfloat quad[] = { -1, 0.8f, 0, 0, 1, 0.8f, 1, 0, -1, -0.8f, 0, 1, 1, -0.8f, 1, 1 };
    glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 16, quad);
    glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, 16, quad + 2);
    glEnableVertexAttribArray(0);
    glEnableVertexAttribArray(1);
    glViewport(0, 0, 640, 480);
    glClearColor(0, 0, 0, 1);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 2);
    return 0;
}

static void gl_present(void)
{
    glBindTexture(GL_TEXTURE_2D, textures[next_texture]);
    next_texture = (next_texture + 1) % 3;
    glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, FB_W, FB_H, GL_RGB, GL_UNSIGNED_SHORT_5_6_5, fb);
    glClear(GL_COLOR_BUFFER_BIT);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    SDL_GL_SwapWindow(window); /* blocks until the vblank on this driver */
    have_frame = 1;
}

/*
 * Leaving: the last picture fades to black, then every buffer of the panel is cleared. The panel scans out of two
 * buffers (fb0 is 640x960) and goes back to the first when the GL context ends: a buffer still holding an older frame
 * would flash it on the way to MinUI. `frames` 0 only clears (a second signal: out at once).
 */
static void gl_fade_out(int frames)
{
    double t = real_ms();
    for (int i = 1; have_frame && i <= frames; i++) {
        glUniform1f(fade_uniform, 0.5f + 0.5f * cosf(3.14159265f * i / frames)); /* eased: soft start, soft end */
        glClear(GL_COLOR_BUFFER_BIT);
        glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
        SDL_GL_SwapWindow(window);
    }
    for (int i = 0; i < 3; i++) {
        glClear(GL_COLOR_BUFFER_BIT);
        SDL_GL_SwapWindow(window);
    }
    glFinish();
    fprintf(stderr, "u3: faded out in %.0f ms\n", real_ms() - t);
    SDL_GL_DeleteContext(glctx);
    SDL_DestroyWindow(window);
}
#endif

/* --- sound without a device: mixed by the frame loop, kept in a WAV file if asked ---------------------------------- */

static void wav_header(FILE *f, long frames)
{
    uint32_t data = (uint32_t)frames * 4, r = (uint32_t)audio_rate();
    uint8_t h[44] = "RIFF....WAVEfmt \x10\0\0\0\1\0\2\0........\4\0\x10\0data....";
    uint32_t v[4] = { 36 + data, r, r * 4, data };
    int at[4] = { 4, 24, 28, 40 };
    for (int i = 0; i < 4; i++)
        for (int b = 0; b < 4; b++)
            h[at[i] + b] = (uint8_t)(v[i] >> (8 * b));
    fseek(f, 0, SEEK_SET);
    fwrite(h, 1, 44, f);
    fseek(f, 0, SEEK_END);
}

/* the frames due by `now` (ms on the frame clock) mixed, and written if there is a WAV */
static void offline_audio(double now)
{
    static double last = -1, owed;
    if (last < 0)
        last = now;
    owed += (now - last) * audio_rate() / 1000;
    last = now;
    int16_t buf[2 * 1024];
    while (owed >= 1) {
        int n = owed < 1024 ? (int)owed : 1024;
        audio_render(wav_out ? buf : NULL, n);
        if (wav_out && fwrite(buf, 4, n, wav_out) == (size_t)n)
            wav_frames += n;
        owed -= n;
    }
}

/* --- main --------------------------------------------------------------------------------------------------------- */

/* the first signal asks the game to quit (it saves if it can); a second one ends the program at once */
static volatile sig_atomic_t signals;
static void on_signal(int sig, siginfo_t *info, void *unused)
{
    got_signal = sig;
    signal_from = info ? info->si_pid : 0;
    if (++signals > 1)
        running = 0;
}

static int ends_with(const char *s, const char *e)
{
    size_t a = strlen(s), b = strlen(e);
    return a >= b && !strcmp(s + a - b, e);
}

/* load a module from source or bytecode; returns the module function or JS_EXCEPTION */
static JSValue load_module(const char *path, size_t *src_len)
{
    size_t len;
    uint8_t *buf = read_file(path, &len);
    if (!buf) {
        fprintf(stderr, "u3: cannot read %s\n", path);
        return JS_EXCEPTION;
    }
    JSValue fn;
    if (ends_with(path, ".qbc")) {
        fn = JS_ReadObject(ctx, buf, len, JS_READ_OBJ_BYTECODE);
        if (!JS_IsException(fn) && JS_ResolveModule(ctx, fn) < 0) {
            JS_FreeValue(ctx, fn);
            fn = JS_EXCEPTION;
        }
    }
    else
        fn = JS_Eval(ctx, (const char *)buf, len, path, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    free(buf);
    if (src_len)
        *src_len = len;
    return fn;
}

int main(int argc, char **argv)
{
    char self[512];
    ssize_t n = readlink("/proc/self/exe", self, sizeof self - 1);
    self[n > 0 ? n : 0] = 0;
    char *slash = strrchr(self, '/');
    if (slash)
        *slash = 0;
    snprintf(exe_dir, sizeof exe_dir, "%s", n > 0 ? self : ".");
    snprintf(data_dir, sizeof data_dir, "%s/data", exe_dir);
    snprintf(save_dir, sizeof save_dir, "%s/saves", exe_dir);
    char bundle[512];
    snprintf(bundle, sizeof bundle, "%s/u3.qbc", exe_dir);

    rt = JS_NewRuntime();
    JS_SetMaxStackSize(rt, 4 << 20);
    ctx = JS_NewContext(rt);

    if (argc == 4 && !strcmp(argv[1], "--compile")) {
        size_t len, out_len;
        double t = real_ms();
        JSValue fn = load_module(argv[2], &len);
        if (JS_IsException(fn)) {
            print_exception(ctx, JS_GetException(ctx));
            return 1;
        }
        uint8_t *out = JS_WriteObject(ctx, &out_len, fn, JS_WRITE_OBJ_BYTECODE);
        FILE *f = fopen(argv[3], "wb");
        if (!out || !f || fwrite(out, 1, out_len, f) != out_len || fclose(f)) {
            fprintf(stderr, "u3: cannot write %s\n", argv[3]);
            return 1;
        }
        printf("u3: %s (%zu bytes) -> %s (%zu bytes of bytecode) in %.0f ms\n", argv[2], len, argv[3], out_len, real_ms() - t);
        return 0;
    }

    int a = 1;
    for (; a < argc; a++) {
        if (!strcmp(argv[a], "--data") && a + 1 < argc)
            snprintf(data_dir, sizeof data_dir, "%s", argv[++a]);
        else if (!strcmp(argv[a], "--save") && a + 1 < argc)
            snprintf(save_dir, sizeof save_dir, "%s", argv[++a]);
        else if (!strcmp(argv[a], "--shots") && a + 1 < argc)
            snprintf(shots_dir, sizeof shots_dir, "%s", argv[++a]);
        else if (!strcmp(argv[a], "--headless"))
            headless = 1;
        else if (!strcmp(argv[a], "--fast"))
            fast = 1;
        else if (!strcmp(argv[a], "--stats"))
            stats = 1;
        else if (!strcmp(argv[a], "--mute"))
            mute = 1;
        else if (!strcmp(argv[a], "--wav") && a + 1 < argc) {
            if (!(wav_out = fopen(argv[++a], "wb")))
                fprintf(stderr, "u3: cannot write %s\n", argv[a]);
            else
                wav_header(wav_out, 0);
        }
        else if (!strcmp(argv[a], "--")) {
            a++;
            break;
        }
        else if (argv[a][0] != '-')
            snprintf(bundle, sizeof bundle, "%s", argv[a]);
        else
            break; /* the game's own options start here */
    }

    struct sigaction sa = { 0 };
    sa.sa_sigaction = on_signal;
    sa.sa_flags = SA_SIGINFO;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);

    double t0 = real_ms();
    int sound_device = !headless && !mute && !wav_out;
    if (SDL_Init(headless ? 0 : SDL_INIT_VIDEO | SDL_INIT_JOYSTICK | (sound_device ? SDL_INIT_AUDIO : 0)) < 0) {
        fprintf(stderr, "u3: SDL_Init: %s\n", SDL_GetError());
        return 1;
    }
    if (!headless) {
        SDL_ShowCursor(0);
#ifdef U3_GL
        if (gl_init() < 0)
            return 1;
        /* both buffers black before the first picture */
        for (int i = 0; i < 2; i++) {
            glClear(GL_COLOR_BUFFER_BIT);
            SDL_GL_SwapWindow(window);
        }
#endif
        for (int i = 0; i < SDL_NumJoysticks(); i++)
            SDL_JoystickOpen(i);
        SDL_JoystickEventState(SDL_ENABLE);
    }
    if (r_init(data_dir, "Standard") < 0)
        return 1;
    audio_open(sound_device); /* without a device the frame loop mixes (offline_audio) */
    double t1 = real_ms();

    add_native(argc - a, argv + a);
    size_t src_len = 0;
    JSValue fn = load_module(bundle, &src_len);
    if (JS_IsException(fn)) {
        print_exception(ctx, JS_GetException(ctx));
        return 1;
    }
    double t2 = real_ms();
    JSValue result = JS_EvalFunction(ctx, fn);
    if (JS_IsException(result)) {
        print_exception(ctx, JS_GetException(ctx));
        return 1;
    }
    JS_FreeValue(ctx, result);
    if (drain_jobs() < 0)
        return 1;
    double t3 = real_ms();
    fprintf(stderr, "u3: started in %.0f ms (SDL + sheets %.0f, load %.0f, first run %.0f)\n", t3 - t0, t1 - t0, t2 - t1, t3 - t2);

    /* the frame loop */
    const double frame_ms = 1000.0 / 60;
    double next = real_ms(), stat_at = real_ms() + 10000, js_max = 0, js_sum = 0;
    long frames = 0, presents = 0, stat_frames = 0;
    double quit_deadline = 0;
    while (running) {
        if (got_signal && !quit_deadline) {
            /* MinUI powering off (SIGTERM): the game saves if it is between turns on the surface, then quits */
            fprintf(stderr, "u3: signal %d from pid %d: asking the game to quit\n", (int)got_signal, (int)signal_from);
            quit_deadline = real_ms() + 2000;
            if (call_global("__quitRequest", JS_UNDEFINED) < 0)
                break;
            if (!running)
                break;
        }
        if (quit_deadline && real_ms() > quit_deadline) {
            fprintf(stderr, "u3: the game did not quit in time\n");
            break;
        }
        if (!headless)
            poll_events();
        double t = real_ms();
        double frame_now = now_ms();
        if (run_timers(frame_now) < 0 || call_global("__frame", JS_NewFloat64(ctx, frame_now)) < 0) {
            exit_code = 1;
            break;
        }
        if (!audio_device())
            offline_audio(frame_now);
        double js = real_ms() - t;
        if (stats && js > 1000.0 / 60)
            fprintf(stderr, "u3: slow frame %.1f ms at %.0f ms\n", js, real_ms() - t3);
        js_sum += js;
        if (js > js_max)
            js_max = js;
        frames++;
        stat_frames++;
        if (fast)
            virtual_ms += frame_ms;
        int presented = 0;
#ifdef U3_GL
        if (!headless && fb_dirty && running) {
            fb_dirty = 0;
            gl_present();
            presents++;
            presented = 1;
        }
#endif
        if (!fast) {
            if (presented)
                next = real_ms() + frame_ms; /* the swap waited for the vblank: the next frame is due one later */
            else {
                double wait = next - real_ms();
                if (wait > 0)
                    SDL_Delay((Uint32)wait);
                next += frame_ms;
                if (real_ms() - next > 100)
                    next = real_ms(); /* fell far behind: start counting again */
            }
        }
        if (stats && real_ms() >= stat_at) {
            long rss, hwm;
            proc_mem(&rss, &hwm);
            struct audio_stats as;
            audio_stats(&as, 1);
            fprintf(stderr, "u3: stats frames %ld presents %ld js_mean_ms %.2f js_max_ms %.2f rss_kb %ld hwm_kb %ld writes %ld\n", stat_frames,
                    presents, js_sum / stat_frames, js_max, rss, hwm, storage_writes);
            fprintf(stderr, "u3: sound periods %ld mix_mean_ms %.3f mix_max_ms %.3f voices %d (max %d) ended %ld\n", as.callbacks,
                    as.callbacks ? as.mix_ms_sum / as.callbacks : 0, as.mix_ms_max, as.voices, as.voices_max, as.ended);
            stat_at += 10000;
            js_sum = js_max = 0;
            stat_frames = presents = 0;
        }
    }

    long rss, hwm;
    proc_mem(&rss, &hwm);
    fprintf(stderr, "u3: exit %d after %ld frames, %ld jobs, %ld storage writes, rss %ld kB (peak %ld kB)\n", exit_code, frames, jobs_run,
            storage_writes, rss, hwm);
    /* the sound fades with the picture (or in 30 ms, on a second signal), then stops */
    audio_fade_out(signals > 1 ? 30 : 16000.0 / 60);
#ifdef U3_GL
    if (!headless)
        gl_fade_out(signals > 1 ? 0 : 16); /* 16 vsyncs: about a quarter of a second */
#endif
    if (audio_device())
        SDL_Delay(signals > 1 ? 40 : 20); /* the device's last period played */
    audio_close();
    if (wav_out) {
        wav_header(wav_out, wav_frames);
        fclose(wav_out);
    }
    SDL_Quit();
    return exit_code;
}
