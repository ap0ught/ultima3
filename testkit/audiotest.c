/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * audiotest.c: host/audio.c offline, scene by scene, each written as raw 16-bit mono (one channel of the output)
 * for audiocheck.py to measure:
 *   square.raw     a square wave at 1975.5 Hz (B6, high in the tunes) for 1 s: no partial may fold back under Nyquist
 *   triangle.raw   a triangle at 440 Hz for 1 s: odd partials falling as 1/n^2
 *   envelope.raw   a constant buffer through upstream's note envelope (music.ts playNote) and a bus that ducks
 *                  (music.ts duck): the gain itself, sample by sample
 *   resample.raw   a 1 kHz sine recorded at 11127 Hz (a Lairware rate), decoded to 44.1 kHz
 *   suspend.raw    a tone whose context is suspended for 0.5 s in the middle: it must stop and go on where it was
 *   rate.raw       a 1 kHz buffer at playbackRate 2^(1/12) (sound.ts's detune): 1059.46 Hz
 *   build/audiotest OUT_DIR
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../host/audio.h"

static const char *dir;

static void out_mode(const char *name, int frames, const char *mode)
{
    char path[512];
    snprintf(path, sizeof path, "%s/%s", dir, name);
    FILE *f = fopen(path, mode);
    int16_t buf[2 * 1024];
    for (int done = 0; done < frames; done += 1024) {
        int n = frames - done < 1024 ? frames - done : 1024;
        audio_render(buf, n);
        for (int i = 0; i < n; i++)
            fwrite(&buf[2 * i], 2, 1, f);
    }
    fclose(f);
}
static void out(const char *name, int frames) { out_mode(name, frames, "wb"); }

/* a mono 16-bit WAV in memory */
static uint8_t *wav(int rate, int n, double (*fn)(int, int), size_t *len)
{
    *len = 44 + 2 * (size_t)n;
    uint8_t *w = calloc(1, *len);
    memcpy(w, "RIFF", 4);
    memcpy(w + 8, "WAVEfmt ", 8);
    w[16] = 16, w[20] = 1, w[22] = 1;
    for (int b = 0; b < 4; b++)
        w[24 + b] = rate >> (8 * b), w[28 + b] = (rate * 2) >> (8 * b), w[40 + b] = (2 * n) >> (8 * b);
    w[32] = 2, w[34] = 16;
    memcpy(w + 36, "data", 4);
    for (int i = 0; i < n; i++) {
        int16_t s = (int16_t)lrint(fn(i, rate) * 32767);
        w[44 + 2 * i] = s & 255, w[45 + 2 * i] = (s >> 8) & 255;
    }
    return w;
}
static double dc(int i, int rate) { return 1.0; }
static double sine1k(int i, int rate) { return 0.5 * sin(2 * M_PI * 1000.0 * i / rate); }

int main(int argc, char **argv)
{
    dir = argc > 1 ? argv[1] : ".";
    audio_open(0);
    int R = audio_rate();
    double sec;
    size_t len;

    int c = audio_context();
    audio_start(c, -1 - WAVE_SQUARE, 1975.5f, 0, 1, 0.5f, NULL, 0, -1);
    out("square.raw", R);

    c = audio_context();
    audio_start(c, -1 - WAVE_TRIANGLE, 440, audio_time(c), audio_time(c) + 1, 0.5f, NULL, 0, -1);
    out("triangle.raw", R);

    /* the envelope of a note at 0.1 s lasting 0.5 s, peak 0.5, through a bus at 0.35 ducked at 0.3 s for 1 s */
    uint8_t *w = wav(R, R * 2, dc, &len);
    int b = audio_decode(w, len, &sec);
    free(w);
    double t0 = audio_time(c);
    int bus = audio_bus(c, 0.35f);
    float ev[] = { 0, 0, (float)(t0 + 0.1), 1, 0.5f, (float)(t0 + 0.12), 0, 0.5f, (float)(t0 + 0.55), 1, 0, (float)(t0 + 0.6) };
    audio_start(c, b, 1, t0, t0 + 2, 1, ev, 4, bus);
    double d = t0 + 0.3, len_s = 1;
    audio_bus_cancel(bus, d);
    audio_bus_event(bus, 0, 0.35f, d);
    audio_bus_event(bus, 1, 0.35f / 3, d + 0.05);
    audio_bus_event(bus, 0, 0.35f / 3, d + len_s - 0.25);
    audio_bus_event(bus, 1, 0.35f, d + len_s + 0.3);
    /* the note ends at 0.6: a second one keeps the bus heard, unenveloped, from 0.7 */
    audio_start(c, b, 1, t0 + 0.7, t0 + 2, 1, NULL, 0, bus);
    out("envelope.raw", R * 2);

    c = audio_context();
    w = wav(11127, 11127, sine1k, &len);
    b = audio_decode(w, len, &sec);
    free(w);
    audio_start(c, b, 1, 0, -1, 1, NULL, 0, -1);
    out("resample.raw", R);

    c = audio_context();
    audio_start(c, -1 - WAVE_SINE, 500, audio_time(c), audio_time(c) + 1, 0.5f, NULL, 0, -1);
    out("suspend.raw", R / 2);
    audio_suspend(c, 1);
    out_mode("suspend.raw", R / 2, "ab");
    audio_suspend(c, 0);
    out_mode("suspend.raw", R, "ab");
    int ids[16], n = audio_ended(ids, 16);
    printf("audiotest: ended so far %d\n", n);

    w = wav(R, R, sine1k, &len);
    b = audio_decode(w, len, &sec);
    free(w);
    c = 0; /* reuse the first context: its clock still runs */
    audio_start(c, b, (float)pow(2, 1 / 12.0), 0, -1, 1, NULL, 0, -1);
    out("rate.raw", R);
    printf("audiotest: done at %d Hz\n", R);
    return 0;
}
