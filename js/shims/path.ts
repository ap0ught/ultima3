// SPDX-License-Identifier: GPL-3.0-or-later
/** node:path for the bundle: string joins are enough (helpers.ts locates resources.json with them). */
export function join(...parts: string[]): string {
  return parts.join('/');
}
export function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : '.';
}
