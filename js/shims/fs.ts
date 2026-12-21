// SPDX-License-Identifier: GPL-3.0-or-later
/** node:fs for the bundle: only readFileSync of resources.json, read from the working directory. */
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const __native: any;
export function readFileSync(path: string, _encoding?: string): string {
  const name = path.endsWith('resources.json') ? 'resources.json' : path;
  if (typeof __native !== 'undefined') return __native.readFile(name);
  return (globalThis as any).process.getBuiltinModule('node:fs').readFileSync(name, 'utf8');
}
