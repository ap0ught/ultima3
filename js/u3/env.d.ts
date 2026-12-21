// SPDX-License-Identifier: GPL-3.0-or-later
/** What upstream's modules read from Vite's import.meta.env (help.ts's VITE_BUILD); esbuild defines it at bundle time. */
interface ImportMeta {
  readonly env: Record<string, string | boolean | undefined>;
}
