#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""audiocheck.py DIR: measures what audiotest wrote (see testkit/audiotest.c); prints each check and PASS/FAIL."""
import sys
import numpy as np

D = sys.argv[1] if len(sys.argv) > 1 else 'build/audiotest'
R = 44100
load = lambda n: np.fromfile(f'{D}/{n}.raw', dtype='<i2').astype(np.float64) / 32767
fails = 0


def check(name, ok, detail):
    global fails
    fails += not ok
    print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")


def spectrum(x, pad=1):
    """Amplitudes (a sine of amplitude a reads a at its peak) and frequencies; `pad` zero-pads for finer bins."""
    w = np.blackman(len(x))
    return np.abs(np.fft.rfft(x * w, pad * len(x))) / (w.sum() / 2), np.fft.rfftfreq(pad * len(x), 1 / R)


# 1. a band-limited square: every partial an odd harmonic, nothing folded back
x = load('square')
S, f = spectrum(x)
f0 = 1975.5
harm = np.zeros_like(S, bool)
for k in range(1, 12, 2):
    harm |= np.abs(f - k * f0) < 6
alias_db = 10 * np.log10((S[~harm] ** 2).sum() / (S[harm] ** 2).sum())
naive = 0.54 * np.sign(np.sin(2 * np.pi * f0 * np.arange(R) / R))
N, _ = spectrum(naive)
naive_db = 10 * np.log10((N[~harm] ** 2).sum() / (N[harm] ** 2).sum())
# the levels from a zero-padded transform: 1975.5 Hz falls between the 1 Hz bins, where the window would lose 1 dB
P, fp = spectrum(x, 8)
amps = [P[np.abs(fp - k * f0) < 6].max() for k in (1, 3, 5, 7, 9, 11)]
mix = 1 + 3 * np.log2(f0 / (R / 2 / 2048)) - 23  # Chrome's crossfade between the 10- and 8-partial tables
check('square 1975.5 Hz, aliasing', alias_db < -60, f'{alias_db:.1f} dB of the harmonics (a naive square: {naive_db:.1f} dB)')
want = [1, 1 / 3, 1 / 5, 1 / 7, (1 - mix) / 9, 0]
check('square partials', abs(amps[0] - 0.5 * 4 / np.pi / 1.1789) < 0.005 and all(abs(a / amps[0] - w) < 0.003 for a, w in zip(amps, want)),
      'fundamental %.3f (Chrome: %.3f), n-th / fundamental: %s (want %s)' % (amps[0], 0.5 * 4 / np.pi / 1.1789,
      ' '.join(f'{a / amps[0]:.3f}' for a in amps[1:]), ' '.join(f'{w:.3f}' for w in want[1:])))

# 2. a triangle: odd partials at 1/n^2
x = load('triangle')
S, f = spectrum(x)
a = [S[np.abs(f - k * 440) < 4].max() for k in (1, 3, 5)]
r3, r5 = 20 * np.log10(a[1] / a[0]), 20 * np.log10(a[2] / a[0])
check('triangle 440 Hz', abs(r3 + 19.08) < 0.2 and abs(r5 + 27.96) < 0.2 and abs(a[0] - 0.5 * 8 / np.pi ** 2) < 0.01,
      f'fundamental {a[0]:.3f}, 3rd {r3:.2f} dB, 5th {r5:.2f} dB (1/9 = -19.08, 1/25 = -27.96)')

# 3. the envelope and the ducking bus, sample by sample
x = load('envelope')
t = np.arange(len(x)) / R
note = np.interp(t, [0, 0.1, 0.1, 0.12, 0.55, 0.6, 0.7, 0.7, 2.0, 2.0], [1, 1, 0, 0.5, 0.5, 0, 0, 1, 1, 0])
note[t < 0.1] = 1  # before its first event the gain is its own value
bus = np.interp(t, [0, 0.3, 0.35, 1.05, 1.6], [0.35, 0.35, 0.35 / 3, 0.35 / 3, 0.35])
want = note * bus
err = np.abs(x - want)
edge = np.zeros_like(err, bool)
for e in (0.1, 0.7, 2.0):
    edge |= np.abs(t - e) < 1.5 / R
check('envelope + duck', err[~edge].max() < 2e-4, f'max error {err[~edge].max():.1e} away from the steps; at the steps {err[edge].max():.3f} (one sample)')

# 4. resampling 11127 Hz to 44100
x = load('resample')[int(0.05 * R):int(0.2 * R) + int(0.05 * R)]
S, f = spectrum(x)
sig = np.abs(f - 1000) < 15
snr = 10 * np.log10((S[sig] ** 2).sum() / (S[~sig] ** 2).sum())
check('resample 11127 -> 44100 Hz', snr > 70 and abs(S[sig].max() - 0.5) < 0.01, f'1 kHz at {S[sig].max():.3f}, SNR {snr:.1f} dB')

# 5. suspend: silent while suspended, then the tone goes on with its phase, and stops after its second
x = load('suspend')
h = R // 2
quiet = np.abs(x[h:2 * h]).max()
cont = np.abs(x[2 * h:2 * h + 400] - 0.5 * np.sin(2 * np.pi * 500 * (np.arange(h, h + 400)) / R)).max()
after = np.abs(x[2 * h + h + 10:]).max()
check('suspend', quiet == 0 and cont < 1e-3 and after == 0, f'while suspended max {quiet}, phase error after {cont:.1e}, after the stop {after}')

# 6. playbackRate 2^(1/12)
x = load('rate')[:int(0.5 * R)]
S, f = spectrum(x, 8)
peak = f[S.argmax()]
check('playbackRate', abs(peak - 1000 * 2 ** (1 / 12)) < 0.5, f'peak {peak:.2f} Hz (want {1000 * 2 ** (1 / 12):.2f})')

print('audiocheck:', 'all pass' if not fails else f'{fails} failed')
sys.exit(1 if fails else 0)
