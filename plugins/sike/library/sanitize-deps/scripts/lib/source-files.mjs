// lib/source-files.mjs — how dep-usage and dep-coverage classify a project's tracked files, in one place so both agree
// on what is a test or a config file.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

// source files whose imports count (mdx too: it imports components)
export const SRC = /\.(m?[jt]sx?|cjs|cts|mts|vue|svelte|astro|mdx)$/;
export const CSS = /\.(css|scss|sass|less|pcss)$/;
// test-only files: test folders, fixtures and mocks, *.test/spec/e2e/cy/stories files, test setup files
export const TEST = /(^|\/)(__tests__|__mocks__|tests?|e2e|cypress|playwright|fixtures?)\/|\.(test|spec|e2e|cy|stories)\.[^/]+$|(^|\/)(jest|vitest)\.setup[^/]*$|(^|\/)setupTests\./;
// tooling, not application code: *.config.*, rc files, scripts/tools/bin folders, the config files of known tools
export const CONFIG = /(^|\/)[^/]*\.config\.[^/]+$|(^|\/)\.[^/]*rc(\.[^/]+)?$|(^|\/)(scripts|tools|bin)\/|(^|\/)(eslint|prettier|babel|postcss|tailwind|vite|vitest|webpack|rollup|playwright|jest|stylelint|commitlint|lint-staged|next|nuxt|svelte|astro|tsup|esbuild|knip)[.-][^/]*$/;

// tracked files of the worktree, node_modules excluded; -z and quotepath off: a non-ASCII name comes as it is on disk,
// not quoted and octal-escaped ("src/caf\303\251.js"), which no file read would find
export const trackedFiles = root => execFileSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
  .split('\0').filter(f => f && !f.includes('node_modules/'));
// a reader relative to the worktree; a missing or unreadable file reads as ''
export const reader = root => f => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } };
// escape a string for use inside a RegExp (slash included, harmless in `new RegExp`)
export const esc = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
