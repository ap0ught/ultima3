# Ultima III Route B, Phase 5 results: sound and music

Date: 2026-10-28. Upstream: v1.0.71 (48883a0), unmodified. Before it, the same day: the fade to black on exit
(PHASE4.md, addendum).

**Result: done, installed.** The game plays upstream's sound effects (the chip-tune Standard set, or the original
Mac set, Lairware) and its music (the original QuickTime note lists on upstream's synthesizer):
- music changes with the place and the fight, dips under long effects, and holds while the Pause menu is open;
- upstream's Audio settings, with their level dials heard as they turn, are remembered in upstream's settings file;
- the sound fades out with the picture on exit.

All device tests pass on the installed `-O3` build. The user's own save loads in it.

## How it's built: upstream's players, unmodified, on a Web Audio shim

Upstream plays sound through the Web Audio API in two classes, `SoundPlayer` (ui/sound.ts) and `MusicPlayer`
(ui/music.ts). They hold all the behaviour:
- which set and file plays, the per-effect gains of the Lairware set, the detune of repeated effects;
- the rules that stop repeats piling up;
- the ducking of the music under long effects, the tune parser and scheduler, pause and resume, the level curve.

So they run **unmodified**, as save.ts does on the localStorage shim, on the part of Web Audio they use:

| Part | Where | What |
|---|---|---|
| Shim | `js/u3/webaudio.ts` | AudioContext (currentTime, state, resume, suspend, decodeAudioData), GainNode and its AudioParam (value, setValueAtTime, linearRampToValueAtTime, cancelScheduledValues), OscillatorNode, AudioBufferSourceNode (start, stop, onended), and `fetch` for the data files |
| Mixer | `host/audio.c` | the SDL audio callback (44.1 kHz, 512-frame periods); one clock per context, stopped while suspended; voices started and stopped sample-accurately; gain automation for each voice and for a bus (the music's master) |
| Wiring | `js/u3/main.ts`, `nativeIO.ts` | upstream main.ts's set-up (prefs, the duck hook, unlock at once: a handheld needs no gesture); upstream Screen's `audioMenu` and `dialLevel`; the music held by the Pause menu (Keyboard's pause hooks) |

**Matching the browser:**
- **Oscillators** are built as Chrome builds them (PeriodicWave): band-limited tables of 4096 samples, three per
  octave. Each holds the partials that stay under Nyquist at its pitch, made by an inverse FFT, and all are scaled
  by the fullest table's peak. A note reads the two tables round its pitch and crossfades them. So the square waves
  do not alias.
- **Decoding** resamples a WAV once to the output rate with a windowed sinc, as a browser does in
  decodeAudioData. The Lairware files are 11 and 22 kHz.
- **Gains** are evaluated every 32 frames and at every scheduled event, linear in between. That is exact for the
  steps and linear ramps upstream schedules.

**The mixer's checks** (`./build.sh audiotest`: testkit/audiotest.c renders scenes offline, testkit/audiocheck.py
measures them):

| Check | Result |
|---|---|
| Square at 1975.5 Hz (B6): folded partials | -63.6 dB under the harmonics (a naive square: -14.6 dB) |
| Its partials | fundamental 0.540 (Chrome's normalized square: 0.540); 3rd to 11th exactly 1/3, 1/5, 1/7, the 9th crossfaded to 0.049 as Chrome's table crossfade gives, the 11th (above Nyquist's cut) 0 |
| Triangle at 440 Hz | 3rd -19.08 dB, 5th -27.96 dB (1/9, 1/25 exactly); fundamental 0.405 (8/pi^2 x 0.5) |
| upstream's note envelope through a ducking bus, sample by sample | max error 2.6e-5 |
| 11127 Hz to 44.1 kHz | 1 kHz kept at 0.500, SNR 75.8 dB |
| suspend and resume | silent while suspended; the tone goes on in phase (error 2e-5) and stops on time |
| playbackRate 2^(1/12) | 1059.50 Hz (1059.46 asked) |

The plan was to compare against a reference Web Audio engine as well (`node-web-audio-api`), but installing new
npm packages was refused by the session's safety check. The checks above test the synthesis against Chrome's
published construction instead.

**Game checks:**
- `testkit/scripts/audio.txt`: the Audio menu end to end. Sound FX goes round to Lairware; the FX level dial goes
  down three steps, kept with A (the three footsteps in the rendered sound fall 0.79 then 0.76 per step: upstream's
  squared level curve); the Music level dial goes down two, put back with B; Music goes off and on. The settings file
  then holds `soundSet: Lairware, effectsLevel: 7, musicLevel: 10, music: true`.
- `testkit/scripts/musicpause.txt`, with `--wav`: the tune stops the moment the Pause menu opens and goes on when it
  closes.
- `--wav FILE` (headless x86): the frame loop mixes, and writes what would have been heard.

## Keeping frames smooth

Starting a tune first cost about 14 ms on the game thread, so the journey's first frame went from 35 to 49 ms and a
fight's first from 26 to 40. Found by elimination (music off: 35.6 and 26.0 ms) and by timing:
- **Upstream's tune parser** (`parseQuickTimeMusic`) takes 3 to 11 ms a tune under QuickJS (Song_1: 835 notes,
  10.6 ms). main.ts now reads each tune ahead through the player's own loader and cache, one every 400 ms from
  1.5 s after start, while the title waits.
- **Building an oscillator table** (about 1 ms each by FFT; a direct sum had been slower) moved to a low-priority
  thread at start. It builds the 64 tables the tunes use in 80 ms on another core.

After both, the journey's first frame is 35.6 ms and a fight's 27.4 ms: Phase 2's values. Scheduling notes (every
250 ms, upstream's scheduler) costs 1 to 3 ms.

## Device results (RG35XX, 1.2 GHz, installed -O3 build)

| | Result |
|---|---|
| All scripts (`play`, `resume`, `buttons`, `anim`, `menukey`, `noquit`, `sigterm`, `quitcheck`, `dungeon`, `worldmap`, `audio`) | exit 0, each with the fade (now sound and picture) |
| Output | 44.1 kHz stereo; the hardware runs at 44.1 kHz itself (S32 through ALSA's plug and softvol: the system volume applies); 2 periods of 512 frames (23 ms) |
| Mixing | 0.16-0.26 ms per 11.6 ms period, 1.0 ms at most, up to 24 voices scheduled |
| Idle CPU, map animating, music playing | 11.1-11.5% of one core (6.9% without sound). Per thread: the game 7.5%, SDL's audio thread 2.35%, SDL's ALSA hotplug poller 0.4% |
| Journey's first frame / fight's first frame | 35.6 / 27.4 ms (as before sound) |
| Startup | 0.64-0.78 s (0.6 s before: opening ALSA) |
| Memory | RSS 19-21 MB |
| Kernel log | 0 hits |

## Notes

- **Two unexplained SIGTERMs** came during idle measurements, 5 and 19.5 s into a run, from outside the test
  harness. The host now logs the sender's pid with every signal (`u3: signal 15 from pid N`), so the next one will
  say where it came from. Possibly keymon, MinUI's button monitor, which keeps running when MinUI is stopped.
- The pak grows from 2.9 to 5.8 MB (sounds 2.8 MB, music 39 KB).
- Not ported (no use in this build): upstream's sound on the touch pad, the boot-hold sound gate.

## Not yet

- **The other eleven tile sets:** Phase 6.
