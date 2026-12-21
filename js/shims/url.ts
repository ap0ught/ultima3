// SPDX-License-Identifier: GPL-3.0-or-later
/** node:url for the bundle: import.meta.url means nothing in a bundle; fs.ts only looks at the file name. */
export function fileURLToPath(url: unknown): string {
  return typeof url === 'string' ? url.replace(/^file:\/\//, '') : '/bundle/tests/helpers.ts';
}
