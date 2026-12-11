import { expect, test } from 'claude-code/testing'

import {
  fingerprint,
  isAtLeast,
  isInsidePath,
  joinPath,
  optionKey,
  outcomeLine,
  parentOf,
  parseFrontmatter,
  parseMarker,
  parseRequires,
  pendingFiles,
  problemKey,
  skillOfOption,
  staleFiles,
  summary,
  versionOf,
} from './skill'
import type { Outcome } from './skill'

test('the frontmatter: top-level fields, quotes off, and metadata nested', () => {
  const text = '---\nname: mop\ndescription: "Fait le ménage : branches, worktrees."\nmetadata:\n  requires: "node>=18 git>=2.38"\nargument-hint: "[chemin]"\n---\n# mop\n'
  expect(parseFrontmatter(text)).toEqual({
    fields: { name: 'mop', description: 'Fait le ménage : branches, worktrees.', 'argument-hint': '[chemin]' },
    metadata: { requires: 'node>=18 git>=2.38' },
  })
  expect(parseFrontmatter('# no frontmatter\n')).toBeUndefined()
  expect(parseFrontmatter('---\nname: x\n')).toBeUndefined()
})

test('the requirements: commands, with a version at least or none', () => {
  expect(parseRequires('node>=18 git>=2.38, gh')).toEqual([
    { command: 'node', minimum: [18] },
    { command: 'git', minimum: [2, 38] },
    { command: 'gh', minimum: undefined },
  ])
  expect(parseRequires(undefined)).toEqual([])
  expect(parseRequires('node>18')).toBeUndefined()
  expect(parseRequires('node >= 18')).toBeUndefined()
})

test('the versions tools print, compared part by part', () => {
  expect(versionOf('v24.11.0')).toEqual([24, 11, 0])
  expect(versionOf('git version 2.47.1.windows.1')).toEqual([2, 47, 1])
  expect(versionOf('nothing')).toBeUndefined()
  expect(isAtLeast([2, 47, 1], [2, 38])).toBe(true)
  expect(isAtLeast([2, 30], [2, 38])).toBe(false)
  expect(isAtLeast([18], [18, 0, 0])).toBe(true)
  expect(isAtLeast([17, 9], [18])).toBe(false)
})

test('a marker is read back only as the plugin writes it, for the skill of its folder', () => {
  expect(parseMarker('{"owner":"sike","skill":"mop","digest":"ab","files":["SKILL.md"]}', 'mop')).toEqual({ owner: 'sike', skill: 'mop', digest: 'ab', files: ['SKILL.md'] })
  expect(parseMarker('{"owner":"sike","skill":"mop","digest":"ab","files":["SKILL.md"]}', 'toolsmith')).toBeUndefined()
  expect(parseMarker('{"owner":"someone","skill":"mop","digest":"ab","files":[]}', 'mop')).toBeUndefined()
  expect(parseMarker('not json', 'mop')).toBeUndefined()
})

test('a copy under way lists the files of the previous copy and of the new one', () => {
  expect(pendingFiles(['SKILL.md', 'old.mjs'], ['new.mjs', 'SKILL.md'])).toEqual(['SKILL.md', 'new.mjs', 'old.mjs'])
  expect(pendingFiles([], ['SKILL.md'])).toEqual(['SKILL.md'])
})

test('the fingerprint changes with a file’s path, size or time', () => {
  const base = [{ path: 'SKILL.md', size: 10, mtimeMs: 1000 }]
  expect(fingerprint(base)).toBe(fingerprint([{ path: 'SKILL.md', size: 10, mtimeMs: 1000 }]))
  expect(fingerprint(base)).not.toBe(fingerprint([{ path: 'SKILL.md', size: 11, mtimeMs: 1000 }]))
  expect(fingerprint(base)).not.toBe(fingerprint([{ path: 'SKILL.md', size: 10, mtimeMs: 1001 }]))
  expect(fingerprint(base)).not.toBe(fingerprint([{ path: 'skill.md', size: 10, mtimeMs: 1000 }]))
})

test('a path’s parent keeps its separator', () => {
  expect(parentOf('/home/dev/.claude/skills/mop')).toBe('/home/dev/.claude/skills')
  expect(parentOf('/home/dev/.claude/skills/mop/')).toBe('/home/dev/.claude/skills')
  expect(parentOf(String.raw`C:\Users\dev\.claude\skills\mop`)).toBe(String.raw`C:\Users\dev\.claude\skills`)
})

test('a skill gone from the library is told as removed, not as a problem', () => {
  const outcomes: Outcome[] = [{ skill: 'old', status: 'dropped' }]
  expect(outcomeLine(outcomes[0] as Outcome)).toBe('old : retiré, absent de la bibliothèque')
  expect(summary(outcomes)).toBe('IMSkills : old retiré. Détail : /sike')
  expect(problemKey(outcomes)).toBe('')
})

test('an update removes only stale files inside the skill’s folder', () => {
  expect(staleFiles(['SKILL.md', 'scripts/old.mjs', '../escape', '/etc/passwd', 'C:/x', '.sike.json'], ['SKILL.md'])).toEqual(['scripts/old.mjs'])
  expect(isInsidePath('a/b.md')).toBe(true)
  expect(isInsidePath('a/../b')).toBe(false)
  expect(isInsidePath('')).toBe(false)
})

test('paths take the separator of their base', () => {
  expect(joinPath('/home/dev', '.agents', 'skills')).toBe('/home/dev/.agents/skills')
  expect(joinPath('C:\\Users\\dev\\', '.claude/skills', 'mop')).toBe(String.raw`C:\Users\dev\.claude\skills\mop`)
})

test('the toast tells changes and problems; the problems’ key ignores changes', () => {
  const outcomes: Outcome[] = [
    { skill: 'mop', status: 'requirement', missing: ['git ≥ 2.38 introuvable'] },
    { skill: 'toolsmith', status: 'updated' },
    { skill: 'other', status: 'unchanged' },
  ]
  expect(summary(outcomes)).toBe('IMSkills : toolsmith mis à jour ; mop : à voir. Détail : /sike')
  expect(summary([{ skill: 'other', status: 'unchanged' }])).toBeUndefined()
  expect(problemKey(outcomes)).toBe('mop : non installé, prérequis manquant (git ≥ 2.38 introuvable)')
})

test('a skill’s field in /config: its name, hyphens as underscores, and back', () => {
  expect(optionKey('sanitize-deps')).toBe('sanitize_deps')
  expect(optionKey('mop')).toBe('mop')
  expect(skillOfOption('sanitize_deps')).toBe('sanitize-deps')
})
