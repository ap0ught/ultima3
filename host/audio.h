/* SPDX-License-Identifier: GPL-3.0-or-later */
/* audio.h: the u3 host's mixer, for the Web Audio subset upstream's sound.ts and music.ts use (see audio.c) */
#ifndef U3_AUDIO_H
#define U3_AUDIO_H

#include <stddef.h>
#include <stdint.h>

enum { WAVE_SINE, WAVE_SQUARE, WAVE_SAWTOOTH, WAVE_TRIANGLE };

/* device: play through SDL (SDL_INIT_AUDIO done); else offline, the clocks advancing only through audio_render */
int audio_open(int device);
int audio_rate(void);
int audio_device(void);
/* offline: mix `frames` stereo frames into `out` (NULL: mixed and dropped) */
void audio_render(int16_t *out, int frames);
/* the output fades to silence over `ms` (the exit); audio_close then stops the device */
void audio_fade_out(double ms);
void audio_close(void);

/* an AudioContext: its own clock, which stops while it is suspended; -1 when none is left */
int audio_context(void);
double audio_time(int ctx);
void audio_suspend(int ctx, int suspended);

/* a WAV file's samples, as the device plays them (resampled once to its rate); -1 if it is not a WAV this reads */
int audio_decode(const uint8_t *data, size_t len, double *seconds);

/* a gain node others connect into (a bus, upstream's music master): its value, scheduled as an AudioParam */
int audio_bus(int ctx, float value);
void audio_bus_event(int bus, int ramp, float value, double seconds);
void audio_bus_cancel(int bus, double seconds);
float audio_bus_value(int bus);

/*
 * A source node starting: `source` a buffer (>= 0) or a wave (-1 - WAVE_*); `rate` its playback rate, or the
 * oscillator's frequency; `when`/`stop` in the context's seconds (stop < 0: none). Its own gain node: `gain` and
 * `events` (n triples: ramp 0/1, value, seconds), then the bus it feeds, or -1. Returns the voice, or -1.
 */
int audio_start(int ctx, int source, float rate, double when, double stop, float gain, const float *events, int n, int bus);
void audio_stop(int voice, double seconds);
/* the voices that ended since the last call */
int audio_ended(int *voices, int max);

struct audio_stats {
    long callbacks, frames, ended;
    double mix_ms_max, mix_ms_sum;
    int voices, voices_max;
};
void audio_stats(struct audio_stats *s, int reset);

#endif
