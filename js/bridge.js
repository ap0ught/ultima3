// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * bridge.js: what the I/O bridge will cost, measured with u3bench's __native probes.
 *
 *  - nop:      100k empty JS -> C calls
 *  - text:     100k calls passing a 40-letter string (print, textAt)
 *  - snapshot: 100k calls passing a 121-cell Uint16Array read in place by C (redrawMap's viewport)
 *  - menu:     10k request payloads: 8 options with labels, hints and card lines, JSON.stringify'd (chooseOption)
 *  - roundtrip: 10k awaited requests answered by the host loop (__resolve), the path every key press takes
 */
const N = 100000;
const R = 10000;
const now = __native.now;
const out = [];

function time(name, n, body) {
  body(Math.min(n, 1000)); // warm up
  const t = now();
  body(n);
  const us = ((now() - t) * 1000) / n;
  out.push(`${name}_us ${us.toFixed(3)}`);
}

time('nop', N, (n) => {
  for (let i = 0; i < n; i++) __native.nop();
});
const line = 'The party enters the town of Moon. Mor';
time('text', N, (n) => {
  for (let i = 0; i < n; i++) __native.text(line);
});
const view = new Uint16Array(121);
for (let i = 0; i < 121; i++) view[i] = i * 3;
time('snapshot', N, (n) => {
  for (let i = 0; i < n; i++) __native.snapshot(view);
});
const options = [];
for (let i = 0; i < 8; i++)
  options.push({
    key: String.fromCharCode(65 + i),
    label: `Option number ${i}`,
    hint: 'A line under the menu',
    card: { title: 'Bow', lines: [{ text: 'Attack 3', tone: 'better' }, { text: 'Two hands' }] },
  });
time('menu', R, (n) => {
  for (let i = 0; i < n; i++) __native.request(0, JSON.stringify(options));
});

const waiting = new Map();
let nextId = 1;
globalThis.__resolve = (id, value) => {
  const r = waiting.get(id);
  waiting.delete(id);
  r(value);
};
function request() {
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    __native.request(id);
  });
}
// the game's shape: an async chain a few frames deep awaiting each key
async function command() {
  return await request();
}
async function turn() {
  return await command();
}
const t = now();
let sum = 0;
for (let i = 0; i < R; i++) sum += await turn();
out.push(`roundtrip_us ${(((now() - t) * 1000) / R).toFixed(3)}`);
if (sum !== 65 * R) throw new Error('bad answers');
__native.print(`BRIDGE ${out.join(' ')}`);
