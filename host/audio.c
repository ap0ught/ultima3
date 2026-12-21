/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * audio.c: the u3 host's sound. Upstream plays its effects and music through the Web Audio API (ui/sound.ts,
 * ui/music.ts); js/u3/webaudio.ts gives them the part of it they use, and this mixer plays it:
 *
 *  - Contexts: an AudioContext's clock, in frames at the device's rate. A suspended context stops: its clock and
 *    its voices hold their place (upstream suspends the music's context while the game is paused).
 *  - Voices: a source node with the gain node it plays through: an AudioBufferSourceNode (a decoded WAV, at a
 *    playback rate) or an OscillatorNode, started and stopped at their scheduled frames, sample-accurately.
 *  - Gains: AudioParams with upstream's automation (setValueAtTime, linearRampToValueAtTime,
 *    cancelScheduledValues), for a voice's own gain and for a bus it feeds (the music's master, where the level and
 *    the ducking under long effects are scheduled). Evaluated every 32 frames and at every event, linear in between,
 *    which is exact for steps and linear ramps.
 *  - Oscillators as Chrome makes them (PeriodicWave): one table of 4096 samples per third of an octave, each holding
 *    the partials that stay under Nyquist at its pitch, all scaled by the fullest table's peak; a note reads the two
 *    tables round its pitch, linearly, and crossfades them. So the square waves do not alias.
 *  - decodeAudioData: 8- or 16-bit PCM WAVs, mono (stereo is folded), resampled once to the device's rate with a
 *    windowed sinc, as a browser does on decoding (the Lairware effects are 11 and 22 kHz).
 *
 * The output is the voices' sum, clipped, the same on both channels (every effect and the music is mono). The
 * device's callback mixes; the JS side only schedules, under the device's lock, so nothing it does (a decode, a
 * table built) can hold up the sound. Offline (headless tests) the frame loop calls audio_render instead.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <SDL.h>
#include "audio.h"

#define MAX_CTX 4
#define MAX_VOICES 192
#define MAX_BUSES 8
#define MAX_BUFFERS 96
#define MAX_EVENTS 16
#define MAX_ENDED 512
#define BLOCK 32
#define TABLE_SIZE 4096
#define PARTIALS (TABLE_SIZE / 2)
#define RANGES 36 /* three an octave over the table's twelve */
#define RATE 44100

typedef struct { double t; float v; int ramp; } Event; /* t in context frames */
typedef struct { float init; int n; Event ev[MAX_EVENTS]; } Param;

typedef struct {
    int id; /* 0: free */
    int ctx, bus, buf;
    double start, stop; /* context frames */
    double pos, step;   /* buffer: read position and step, in frames */
    uint32_t phase, inc; /* oscillator: the table's 4096 samples as 2^32 (12 bits of index, 20 of fraction) */
    const float *hi, *lo; /* the tables round the pitch (more and fewer partials) and the crossfade between */
    float mixlo;
    Param gain;
} Voice;

static SDL_AudioDeviceID dev;
static int rate = RATE;
static struct { int used, running; double frames; } ctxs[MAX_CTX];
static struct { int used, ctx; Param p; } buses[MAX_BUSES];
static struct { float *data; int len; } bufs[MAX_BUFFERS];
static int nbufs;
static Voice voices[MAX_VOICES];
static int next_id = 1;
static int ended[MAX_ENDED], nended;
static float *tables[4][RANGES];
static float norm[4]; /* 0 until worked out */
static double fade_from = -1, fade_len, out_frames;
static struct audio_stats st;

static void lock(void)
{
    if (dev)
        SDL_LockAudioDevice(dev);
}
static void unlock(void)
{
    if (dev)
        SDL_UnlockAudioDevice(dev);
}
static double ms_now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
}

/* --- AudioParam automation ---------------------------------------------------------------------------------------- */

/* the value at t; `left`: just before t (an event at t not yet taken), for the end of a block */
static float param_value(const Param *p, double t, int left)
{
    if (!p->n || p->ev[0].t > t || (left && p->ev[0].t == t))
        return p->init;
    int i = 0;
    while (i + 1 < p->n && (p->ev[i + 1].t < t || (!left && p->ev[i + 1].t == t)))
        i++;
    const Event *a = &p->ev[i];
    if (i + 1 < p->n && p->ev[i + 1].ramp) {
        const Event *b = &p->ev[i + 1];
        double span = b->t - a->t;
        return span > 0 ? a->v + (b->v - a->v) * (float)((t - a->t) / span) : b->v;
    }
    return a->v;
}
static float param_at(const Param *p, double t) { return param_value(p, t, 0); }

/* the first event after t, where a block of the mix must end so a step is taken where it is scheduled */
static double next_event(const Param *p, double t)
{
    for (int i = 0; i < p->n; i++)
        if (p->ev[i].t > t)
            return p->ev[i].t;
    return INFINITY;
}

/* an event in time order, after any at the same time; a ramp with nothing before it starts from now's value */
static void param_insert(Param *p, int ramp, float v, double t, double now)
{
    if (ramp && (!p->n || p->ev[0].t > t) && now < t)
        param_insert(p, 0, param_at(p, now), now, now);
    if (p->n == MAX_EVENTS) {
        memmove(p->ev, p->ev + 1, (MAX_EVENTS - 1) * sizeof(Event));
        p->n--;
    }
    int i = p->n;
    while (i > 0 && p->ev[i - 1].t > t)
        i--;
    memmove(p->ev + i + 1, p->ev + i, (p->n - i) * sizeof(Event));
    p->ev[i] = (Event){ t, v, ramp };
    p->n++;
}

static void param_cancel(Param *p, double t)
{
    while (p->n && p->ev[p->n - 1].t >= t)
        p->n--;
}

/* events wholly in the past dropped: the last one at or before now is all the value needs */
static void param_prune(Param *p, double now)
{
    int k = 0;
    while (k + 1 < p->n && p->ev[k + 1].t <= now)
        k++;
    if (k) {
        memmove(p->ev, p->ev + k, (p->n - k) * sizeof(Event));
        p->n -= k;
    }
}

/* --- oscillator tables (Chrome's PeriodicWave for the basic types) ------------------------------------------------ */

/* partial n's amplitude in a wave (the scale goes in the normalization) */
static double partial(int wave, int n)
{
    switch (wave) {
    case WAVE_SINE:
        return n == 1;
    case WAVE_SQUARE:
        return n & 1 ? 1.0 / n : 0;
    case WAVE_SAWTOOTH:
        return (n & 1 ? 1.0 : -1.0) / n;
    default: /* triangle */
        return n & 1 ? ((n & 3) == 1 ? 1.0 : -1.0) / ((double)n * n) : 0;
    }
}

/* the partials a range keeps: Chrome's numberOfPartialsForRange, less the one at the table's Nyquist */
static int range_partials(int r)
{
    int n = (int)(pow(2, -r * 400 / 1200.0) * PARTIALS);
    return n < PARTIALS - 1 ? n : PARTIALS - 1;
}

/*
 * A table from its partials by an inverse FFT, as Chrome builds them: sum over n <= partials of b_n sin(2 pi n x / N),
 * in double, radix 2, in place (re, im of TABLE_SIZE each).
 */
static void synthesize(int wave, int partials, double *re, double *im)
{
    enum { N = TABLE_SIZE };
    memset(re, 0, N * sizeof(double));
    memset(im, 0, N * sizeof(double));
    for (int n = 1; n <= partials; n++) {
        double b = partial(wave, n) / 2; /* sin = (e^ix - e^-ix) / 2i: -i b/2 at n, +i b/2 at N - n */
        im[n] = -b;
        im[N - n] = b;
    }
    for (int i = 1, j = 0; i < N; i++) { /* bit reversal */
        int bit = N >> 1;
        for (; j & bit; bit >>= 1)
            j ^= bit;
        j ^= bit;
        if (i < j) {
            double t = re[i];
            re[i] = re[j], re[j] = t;
            t = im[i], im[i] = im[j], im[j] = t;
        }
    }
    for (int len = 2; len <= N; len <<= 1) {
        double a = 2 * M_PI / len, wr0 = cos(a), wi0 = sin(a); /* + : the inverse transform */
        for (int i = 0; i < N; i += len) {
            double wr = 1, wi = 0;
            for (int k = 0; k < len / 2; k++) {
                int p = i + k, q = p + len / 2;
                double xr = re[q] * wr - im[q] * wi, xi = re[q] * wi + im[q] * wr;
                re[q] = re[p] - xr, im[q] = im[p] - xi;
                re[p] += xr, im[p] += xi;
                double t = wr * wr0 - wi * wi0;
                wi = wr * wi0 + wi * wr0, wr = t;
            }
        }
    }
}

/*
 * A range's table. The warming thread (warm) builds the ones the tunes use in the background; a note that needs one
 * before it is there builds it itself (on the JS thread, outside the device's lock), and the first one published wins.
 */
static const float *table(int wave, int r)
{
    float *t = SDL_AtomicGetPtr((void **)&tables[wave][r]);
    if (t)
        return t;
    double *re = malloc(2 * TABLE_SIZE * sizeof(double)), *im = re + TABLE_SIZE;
    if (norm[wave] == 0) {
        /* Chrome's normalization: one over the peak of the fullest table, applied to every table of the wave (two
           threads may both work it out: the same value) */
        synthesize(wave, range_partials(0), re, im);
        double peak = 0;
        for (int x = 0; x < TABLE_SIZE; x++)
            if (fabs(re[x]) > peak)
                peak = fabs(re[x]);
        norm[wave] = peak > 0 ? (float)(1 / peak) : 1;
    }
    t = malloc((TABLE_SIZE + 1) * sizeof(float));
    synthesize(wave, range_partials(r), re, im);
    for (int x = 0; x < TABLE_SIZE; x++)
        t[x] = (float)re[x] * norm[wave];
    t[TABLE_SIZE] = t[0]; /* the wrap, for the interpolation */
    free(re);
    if (!SDL_AtomicCASPtr((void **)&tables[wave][r], NULL, t)) {
        free(t);
        t = SDL_AtomicGetPtr((void **)&tables[wave][r]);
    }
    return t;
}

/* the tables upstream's tunes play from (triangle and square, from 30 Hz up), built at a low priority after start */
static int warm(void *unused)
{
    SDL_SetThreadPriority(SDL_THREAD_PRIORITY_LOW);
    double t = ms_now();
    for (int r = 4; r < RANGES; r++) {
        table(WAVE_TRIANGLE, r);
        table(WAVE_SQUARE, r);
    }
    fprintf(stderr, "u3: sound tables built in %.0f ms\n", ms_now() - t);
    return 0;
}

/* --- mixing ------------------------------------------------------------------------------------------------------- */

static void voice_end(Voice *v)
{
    if (nended < MAX_ENDED)
        ended[nended++] = v->id;
    v->id = 0;
    st.ended++;
}

static void mix(float *out, int frames)
{
    memset(out, 0, frames * sizeof(float));
    int live = 0;
    for (int k = 0; k < MAX_VOICES; k++) {
        Voice *v = &voices[k];
        if (!v->id || !ctxs[v->ctx].running)
            continue;
        live++;
        double c0 = ctxs[v->ctx].frames;
        if (v->start >= c0 + frames)
            continue;
        int s = v->start > c0 ? (int)ceil(v->start - c0) : 0;
        int e = frames, done = 0, stops = 0; /* done: the buffer ran out; stops: the stop falls in this period */
        if (v->stop < c0 + frames) {
            e = v->stop > c0 ? (int)ceil(v->stop - c0) : 0;
            stops = 1;
        }
        const Param *bus = v->bus >= 0 ? &buses[v->bus].p : NULL;
        for (int b = s, nb; b < e && !done; b = nb) {
            nb = (b / BLOCK + 1) * BLOCK;
            if (nb > e)
                nb = e;
            double t0 = c0 + b, te = next_event(&v->gain, t0);
            if (bus && next_event(bus, t0) < te)
                te = next_event(bus, t0);
            if (te < c0 + nb && (int)ceil(te - c0) > b)
                nb = (int)ceil(te - c0);
            /* linear from the block's start to its end, or to just before the event that ends it (which may fall
               between two frames): exact, since no event falls inside */
            double t1 = te < c0 + nb ? te : c0 + nb;
            float g0 = param_at(&v->gain, t0), g1 = param_value(&v->gain, t1, 1);
            if (bus)
                g0 *= param_at(bus, t0), g1 *= param_value(bus, t1, 1);
            float g = g0, dg = t1 > t0 ? (float)((g1 - g0) / (t1 - t0)) : 0;
            if (v->buf >= 0) {
                const float *d = bufs[v->buf].data;
                double len = bufs[v->buf].len;
                for (int i = b; i < nb; i++, g += dg) {
                    if (v->pos >= len) {
                        done = 1;
                        break;
                    }
                    int x = (int)v->pos;
                    float f = (float)(v->pos - x);
                    out[i] += (d[x] + (d[x + 1] - d[x]) * f) * g;
                    v->pos += v->step;
                }
            }
            else {
                const float *hi = v->hi, *lo = v->lo;
                float m = v->mixlo;
                uint32_t ph = v->phase, inc = v->inc;
                for (int i = b; i < nb; i++, g += dg, ph += inc) {
                    int x = ph >> 20;
                    float f = (ph & 0xfffff) * (1.0f / (1 << 20));
                    float a = hi[x] + (hi[x + 1] - hi[x]) * f;
                    float c = lo[x] + (lo[x + 1] - lo[x]) * f;
                    out[i] += (a + (c - a) * m) * g;
                }
                v->phase = ph;
            }
        }
        if (done || stops || (v->buf >= 0 && v->pos >= bufs[v->buf].len))
            voice_end(v);
    }
    for (int c = 0; c < MAX_CTX; c++)
        if (ctxs[c].used && ctxs[c].running)
            ctxs[c].frames += frames;
    for (int b = 0; b < MAX_BUSES; b++)
        if (buses[b].used)
            param_prune(&buses[b].p, ctxs[buses[b].ctx].frames);
    st.voices = live;
    if (live > st.voices_max)
        st.voices_max = live;
}

static void render(int16_t *out, int frames)
{
    float buf[512];
    double t = ms_now();
    for (int done = 0; done < frames;) {
        int n = frames - done < 512 ? frames - done : 512;
        mix(buf, n);
        if (out)
            for (int i = 0; i < n; i++) {
                float s = buf[i];
                if (fade_from >= 0) {
                    double k = (out_frames + i - fade_from) / fade_len;
                    s *= k >= 1 ? 0 : k <= 0 ? 1 : (float)(0.5 + 0.5 * cos(M_PI * k));
                }
                s = s > 1 ? 1 : s < -1 ? -1 : s;
                int16_t q = (int16_t)lrintf(s * 32767);
                out[2 * (done + i)] = out[2 * (done + i) + 1] = q;
            }
        out_frames += n;
        done += n;
    }
    double ms = ms_now() - t;
    st.callbacks++;
    st.frames += frames;
    st.mix_ms_sum += ms;
    if (ms > st.mix_ms_max)
        st.mix_ms_max = ms;
}

static void callback(void *user, Uint8 *stream, int bytes) { render((int16_t *)stream, bytes / 4); }

/* --- the interface ------------------------------------------------------------------------------------------------ */

int audio_open(int device)
{
    if (device) {
        SDL_AudioSpec want = { 0 }, have;
        want.freq = RATE;
        want.format = AUDIO_S16SYS;
        want.channels = 2;
        want.samples = 512;
        want.callback = callback;
        dev = SDL_OpenAudioDevice(NULL, 0, &want, &have, 0);
        if (!dev) {
            fprintf(stderr, "u3: no sound: %s\n", SDL_GetError());
            return -1;
        }
        fprintf(stderr, "u3: sound %d Hz, %d frames a period\n", have.freq, have.samples);
        SDL_PauseAudioDevice(dev, 0);
        SDL_Thread *th = SDL_CreateThread(warm, "u3tables", NULL);
        if (th)
            SDL_DetachThread(th);
    }
    return 0;
}

int audio_rate(void) { return rate; }
int audio_device(void) { return dev != 0; }

void audio_render(int16_t *out, int frames)
{
    if (!dev)
        render(out, frames);
}

void audio_fade_out(double ms)
{
    lock();
    fade_from = out_frames;
    fade_len = ms * rate / 1000;
    if (fade_len < 1)
        fade_len = 1;
    unlock();
}

void audio_close(void)
{
    if (dev)
        SDL_CloseAudioDevice(dev);
    dev = 0;
}

int audio_context(void)
{
    for (int c = 0; c < MAX_CTX; c++)
        if (!ctxs[c].used) {
            lock();
            ctxs[c].used = ctxs[c].running = 1;
            ctxs[c].frames = 0;
            unlock();
            return c;
        }
    return -1;
}

static int ctx_ok(int c) { return c >= 0 && c < MAX_CTX && ctxs[c].used; }

double audio_time(int c)
{
    if (!ctx_ok(c))
        return 0;
    lock();
    double f = ctxs[c].frames;
    unlock();
    return f / rate;
}

void audio_suspend(int c, int suspended)
{
    if (!ctx_ok(c))
        return;
    lock();
    ctxs[c].running = !suspended;
    unlock();
}

static int rd16(const uint8_t *p) { return p[0] | p[1] << 8; }
static uint32_t rd32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

/* a windowed sinc (Blackman, 16 input samples a side, the cut a little under the lower Nyquist) from `in` to `out` */
static float *resample(const float *in, int n, int from, int to, int *out_len)
{
    enum { HALF = 16, PHASES = 1024 };
    double ratio = (double)from / to, cut = (ratio > 1 ? 1 / ratio : 1) * 0.97;
    int half = (int)ceil(HALF / (cut / 0.97));
    float *kernel = malloc((size_t)(PHASES + 1) * 2 * half * sizeof(float));
    for (int p = 0; p <= PHASES; p++)
        for (int k = 0; k < 2 * half; k++) {
            double u = (k - half + 1) - (double)p / PHASES; /* tap k's distance from the point read */
            double w = fabs(u) >= half ? 0 : 0.42 + 0.5 * cos(M_PI * u / half) + 0.08 * cos(2 * M_PI * u / half);
            double x = M_PI * cut * u;
            kernel[p * 2 * half + k] = (float)(cut * (x == 0 ? 1 : sin(x) / x) * w);
        }
    int len = (int)ceil(n / ratio);
    float *out = malloc((len + 1) * sizeof(float));
    for (int j = 0; j < len; j++) {
        double x = j * ratio;
        int i0 = (int)x;
        const float *kr = kernel + (int)((x - i0) * PHASES + 0.5) * 2 * half;
        float s = 0;
        for (int k = 0; k < 2 * half; k++) {
            int i = i0 + k - half + 1;
            if (i >= 0 && i < n)
                s += in[i] * kr[k];
        }
        out[j] = s;
    }
    free(kernel);
    *out_len = len;
    return out;
}

int audio_decode(const uint8_t *d, size_t len, double *seconds)
{
    if (nbufs >= MAX_BUFFERS || len < 12 || memcmp(d, "RIFF", 4) || memcmp(d + 8, "WAVE", 4))
        return -1;
    int format = 0, channels = 0, srate = 0, bits = 0;
    const uint8_t *data = NULL;
    uint32_t data_len = 0;
    for (size_t p = 12; p + 8 <= len;) {
        uint32_t size = rd32(d + p + 4);
        if (!memcmp(d + p, "fmt ", 4) && size >= 16 && p + 8 + 16 <= len) {
            format = rd16(d + p + 8);
            channels = rd16(d + p + 10);
            srate = (int)rd32(d + p + 12);
            bits = rd16(d + p + 22);
            if (format == 0xfffe && size >= 26)
                format = rd16(d + p + 8 + 24); /* WAVE_FORMAT_EXTENSIBLE: the sub-format's tag */
        }
        else if (!memcmp(d + p, "data", 4)) {
            data = d + p + 8;
            data_len = size <= len - p - 8 ? size : (uint32_t)(len - p - 8);
        }
        p += 8 + size + (size & 1);
    }
    if (format != 1 || (bits != 8 && bits != 16) || channels < 1 || channels > 2 || srate <= 0 || !data)
        return -1;
    int step = channels * bits / 8, n = data_len / step;
    float *mono = malloc((n + 1) * sizeof(float));
    for (int i = 0; i < n; i++) {
        float s = 0;
        for (int c = 0; c < channels; c++) {
            const uint8_t *q = data + i * step + c * bits / 8;
            s += bits == 8 ? (q[0] - 128) / 128.0f : (int16_t)rd16(q) / 32768.0f;
        }
        mono[i] = s / channels;
    }
    if (srate != rate) {
        int m;
        float *r = resample(mono, n, srate, rate, &m);
        free(mono);
        mono = r;
        n = m;
    }
    mono[n] = 0; /* the interpolation's last neighbour */
    lock();
    int id = nbufs++;
    bufs[id].data = mono;
    bufs[id].len = n;
    unlock();
    *seconds = (double)n / rate;
    return id;
}

int audio_bus(int c, float value)
{
    if (!ctx_ok(c))
        return -1;
    for (int b = 0; b < MAX_BUSES; b++)
        if (!buses[b].used) {
            lock();
            buses[b].used = 1;
            buses[b].ctx = c;
            buses[b].p.init = value;
            buses[b].p.n = 0;
            unlock();
            return b;
        }
    return -1;
}

static int bus_ok(int b) { return b >= 0 && b < MAX_BUSES && buses[b].used; }

void audio_bus_event(int b, int ramp, float value, double seconds)
{
    if (!bus_ok(b))
        return;
    lock();
    param_insert(&buses[b].p, ramp, value, seconds * rate, ctxs[buses[b].ctx].frames);
    unlock();
}

void audio_bus_cancel(int b, double seconds)
{
    if (!bus_ok(b))
        return;
    lock();
    param_cancel(&buses[b].p, seconds * rate);
    unlock();
}

float audio_bus_value(int b)
{
    if (!bus_ok(b))
        return 0;
    lock();
    float v = param_at(&buses[b].p, ctxs[buses[b].ctx].frames);
    unlock();
    return v;
}

int audio_start(int c, int source, float rt, double when, double stop, float gain, const float *events, int n, int bus)
{
    if (!ctx_ok(c) || (source >= 0 && source >= nbufs) || source < -4)
        return -1;
    Voice v = { 0 };
    v.ctx = c;
    v.bus = bus_ok(bus) ? bus : -1;
    v.buf = source;
    v.stop = stop < 0 ? INFINITY : stop * rate;
    v.gain.init = gain;
    if (source >= 0)
        v.step = rt > 0 ? rt : 0;
    else {
        /* Chrome's table choice: a range a third of an octave wide, one up, so partials are cut just before they alias */
        int wave = -1 - source;
        double lowest = rate / 2.0 / PARTIALS, f = fabs(rt);
        double range = 1 + (f > 0 ? log2(f / lowest) * 3 : -3);
        range = range < 0 ? 0 : range > RANGES - 1 ? RANGES - 1 : range;
        int r1 = (int)range, r2 = r1 < RANGES - 1 ? r1 + 1 : r1;
        v.hi = table(wave, r1); /* built here, outside the lock */
        v.lo = table(wave, r2);
        v.mixlo = (float)(range - r1);
        v.inc = (uint32_t)llround(f / rate * 4294967296.0);
    }
    lock();
    double now = ctxs[c].frames;
    v.start = when * rate > now ? when * rate : now;
    for (int i = 0; i < n; i++)
        param_insert(&v.gain, events[3 * i] != 0, events[3 * i + 1], events[3 * i + 2] * rate, now);
    int slot = -1;
    for (int k = 0; k < MAX_VOICES && slot < 0; k++)
        if (!voices[k].id)
            slot = k;
    if (slot >= 0) {
        v.id = next_id++;
        if (next_id <= 0)
            next_id = 1;
        voices[slot] = v;
    }
    unlock();
    return slot >= 0 ? v.id : -1;
}

void audio_stop(int id, double seconds)
{
    lock();
    for (int k = 0; k < MAX_VOICES; k++)
        if (voices[k].id == id) {
            Voice *v = &voices[k];
            double now = ctxs[v->ctx].frames, t = seconds * rate > now ? seconds * rate : now;
            if (t < v->stop)
                v->stop = t;
            if (v->stop <= v->start || v->stop <= now)
                voice_end(v);
            break;
        }
    unlock();
}

int audio_ended(int *out, int max)
{
    lock();
    int n = nended < max ? nended : max;
    memcpy(out, ended, n * sizeof(int));
    memmove(ended, ended + n, (nended - n) * sizeof(int));
    nended -= n;
    unlock();
    return n;
}

void audio_stats(struct audio_stats *s, int reset)
{
    lock();
    *s = st;
    if (reset) {
        int live = st.voices;
        memset(&st, 0, sizeof st);
        st.voices = st.voices_max = live;
    }
    unlock();
}
