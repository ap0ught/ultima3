// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * webaudio.ts: the Web Audio API as far as upstream's ui/sound.ts and ui/music.ts use it, on the host's mixer
 * (host/audio.c), so both run unmodified, as save.ts does on the localStorage shim. Also `fetch` for the data
 * files they load (sounds/*.wav, music/*.mov).
 *
 * What there is:
 *  - AudioContext: currentTime (its own clock in the host, stopped while suspended), state, resume/suspend/close,
 *    destination, createGain/createOscillator/createBufferSource, decodeAudioData (8/16-bit PCM WAV).
 *  - GainNode with its AudioParam: value, setValueAtTime, linearRampToValueAtTime, cancelScheduledValues.
 *  - OscillatorNode (sine, square, sawtooth, triangle; a fixed frequency) and AudioBufferSourceNode (a fixed
 *    playbackRate): start(when), stop(when), onended.
 *
 * The graph upstream builds is a source through its own gain node to the destination (an effect), or on through a
 * shared gain node first (the music's master). The host plays each source as a voice carrying its gain's schedule,
 * copied when it starts (upstream sets a note's envelope before starting it), and a shared gain node, once another
 * gain node feeds it, becomes a bus in the host, scheduled as it goes (the level, the ducking).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { N } from './native.ts';
import { frameHooks } from './runtime.ts';

type Event = [kind: number, value: number, time: number]; // kind 0 set, 1 ramp

class Param {
  /** The value before any event, and what `value` reads on a node that is not a bus. */
  private intrinsic: number;
  readonly events: Event[] = [];
  bus = -1;

  constructor(
    private readonly ctx: Context,
    value: number,
  ) {
    this.intrinsic = value;
  }

  get initial(): number {
    return this.intrinsic;
  }

  get value(): number {
    return this.bus >= 0 ? N.audioParamValue(this.bus) : this.intrinsic;
  }
  /** As the spec has it: the value now, through setValueAtTime at currentTime (just the value when nothing is scheduled). */
  set value(v: number) {
    this.intrinsic = v;
    if (this.bus >= 0 || this.events.length) this.setValueAtTime(v, this.ctx.currentTime);
  }

  setValueAtTime(v: number, t: number): this {
    return this.add(0, v, t);
  }
  linearRampToValueAtTime(v: number, t: number): this {
    return this.add(1, v, t);
  }
  cancelScheduledValues(t: number): this {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i][2] >= t) this.events.splice(i, 1);
    if (this.bus >= 0) N.audioParam(this.bus, 2, 0, t);
    return this;
  }

  private add(kind: number, v: number, t: number): this {
    if (this.bus >= 0) N.audioParam(this.bus, kind, v, t);
    else this.events.push([kind, v, t]);
    return this;
  }

  /** Becomes the host's bus `id`: what was scheduled goes along, and everything after goes straight to the host. */
  attach(id: number): void {
    this.bus = id;
    for (const [kind, v, t] of this.events) N.audioParam(id, kind, v, t);
    this.events.length = 0;
  }
}

class Node {
  readonly outputs: Node[] = [];
  constructor(readonly context: Context) {}
  connect<T extends Node>(to: T): T {
    this.outputs.push(to);
    if (this instanceof Gain && to instanceof Gain) to.makeBus();
    return to;
  }
  disconnect(): void {
    this.outputs.length = 0;
  }
}

class Destination extends Node {}

class Gain extends Node {
  readonly gain: Param;
  constructor(ctx: Context) {
    super(ctx);
    this.gain = new Param(ctx, 1);
  }
  makeBus(): void {
    if (this.gain.bus >= 0) return;
    const id = N.audioBus(this.context.id, this.gain.initial);
    if (id >= 0) this.gain.attach(id);
  }
}

/** Voices playing, by the host's id: their onended runs when the host says they are done. */
const playing = new Map<number, Source>();
frameHooks.push(() => {
  if (!playing.size) return;
  const ended = N.audioEnded();
  if (!ended) return;
  for (const id of ended) {
    const node = playing.get(id);
    playing.delete(id);
    node?.ended();
  }
});

abstract class Source extends Node {
  onended: ((this: Source, ev: unknown) => void) | null = null;
  private voice = -1;
  private started = false;
  private stopAt = -1;

  protected abstract source(): number;
  protected abstract rate(): number;

  start(when = 0): void {
    if (this.started) throw new Error('InvalidStateError: start called twice');
    this.started = true;
    // The chain to the destination: this node's own gain, then a bus, either may be missing.
    let gain = 1;
    let events: number[] = [];
    let bus = -1;
    let next = this.outputs[0];
    if (next instanceof Gain && next.gain.bus < 0) {
      gain = next.gain.initial;
      events = next.gain.events.flat();
      next = next.outputs[0];
    }
    if (next instanceof Gain && next.gain.bus >= 0) bus = next.gain.bus;
    const src = this.source();
    this.voice = src === -99 ? -1 : N.audioStart(this.context.id, src, this.rate(), when, this.stopAt, gain, events, bus);
    if (this.voice < 0) void Promise.resolve().then(() => this.ended());
    else playing.set(this.voice, this);
  }

  stop(when = 0): void {
    if (!this.started) {
      this.stopAt = when;
      return;
    }
    if (this.voice >= 0) N.audioStop(this.voice, when);
  }

  ended(): void {
    this.onended?.call(this, { type: 'ended' });
  }
}

const WAVES: Record<string, number> = { sine: -1, square: -2, sawtooth: -3, triangle: -4 };

class Oscillator extends Source {
  type: OscillatorType = 'sine';
  readonly frequency: Param;
  readonly detune: Param;
  constructor(ctx: Context) {
    super(ctx);
    this.frequency = new Param(ctx, 440);
    this.detune = new Param(ctx, 0);
  }
  protected source(): number {
    return WAVES[this.type] ?? -1;
  }
  protected rate(): number {
    return this.frequency.initial * Math.pow(2, this.detune.initial / 1200);
  }
}

class Buffer {
  constructor(
    readonly id: number,
    readonly duration: number,
    readonly sampleRate: number,
  ) {}
  get length(): number {
    return Math.round(this.duration * this.sampleRate);
  }
  readonly numberOfChannels = 1;
}

class BufferSource extends Source {
  buffer: Buffer | null = null;
  readonly playbackRate: Param;
  constructor(ctx: Context) {
    super(ctx);
    this.playbackRate = new Param(ctx, 1);
  }
  protected source(): number {
    return this.buffer ? this.buffer.id : -99;
  }
  protected rate(): number {
    return this.playbackRate.initial;
  }
}

class Context {
  readonly id: number;
  readonly sampleRate = N.audioRate;
  readonly destination: Destination;
  private suspended = false;

  constructor() {
    this.id = N.audioContext();
    if (this.id < 0) throw new Error('NotSupportedError: no audio context left');
    this.destination = new Destination(this);
  }
  get currentTime(): number {
    return N.audioTime(this.id);
  }
  get state(): AudioContextState {
    return this.suspended ? 'suspended' : 'running';
  }
  resume(): Promise<void> {
    this.suspended = false;
    N.audioSuspend(this.id, false);
    return Promise.resolve();
  }
  suspend(): Promise<void> {
    this.suspended = true;
    N.audioSuspend(this.id, true);
    return Promise.resolve();
  }
  close(): Promise<void> {
    return this.suspend();
  }
  createGain(): Gain {
    return new Gain(this);
  }
  createOscillator(): Oscillator {
    return new Oscillator(this);
  }
  createBufferSource(): BufferSource {
    return new BufferSource(this);
  }
  decodeAudioData(data: ArrayBuffer): Promise<Buffer> {
    const decoded = N.audioDecode(data);
    return decoded ? Promise.resolve(new Buffer(decoded[0], decoded[1], this.sampleRate)) : Promise.reject(new Error('EncodingError: not a PCM WAV'));
  }
}

const g = globalThis as any;
g.AudioContext = Context;

/** fetch for the data files (a relative path under the host's data directory), as upstream's players load them. */
g.fetch = (url: string): Promise<unknown> => {
  const data = /^[a-z]+:/i.test(String(url)) ? null : N.readDataBuffer(decodeURIComponent(String(url).replace(/^\.?\//, '')));
  return Promise.resolve({
    ok: data !== null,
    status: data !== null ? 200 : 404,
    statusText: data !== null ? 'OK' : 'Not Found',
    arrayBuffer: () => (data ? Promise.resolve(data) : Promise.reject(new Error('Not Found'))),
  });
};
