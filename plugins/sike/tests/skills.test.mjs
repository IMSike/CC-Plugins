// The library's integrity: what every skill must hold to be installed and
// to work, read with the very functions the installation uses
// (../hooks/install/skill.ts, its types stripped by Node). Run with
// `node --test "plugins/sike/tests/*.test.mjs"` (Node 22.18 or later).

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { MARKER_FILE, optionKey, parseFrontmatter, parseRequires, SKILL_NAME } from '../hooks/install/skill.ts'
// The rule toolsmith's check applies to the skills it makes, applied to the library's own.
import { frontmatterOf, frontmatterProblems, frontmatterValues } from '../library/toolsmith/scripts/frontmatter.mjs'

// The keys the check names, in order, and the value YAML reads for a scalar written after `v: `.
const unquotedValues = text => frontmatterProblems(text).map(problem => problem.key)
const scalarValue = raw => frontmatterValues(`v: ${raw}`).get('v').value

const LIBRARY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'library')
// The Agent Skills format's limits.
const MAX_DESCRIPTION = 1024
// A home folder written down: a machine's path, which the public repository
// never holds. A placeholder (`/Users/…`, `<user>`) is fine.
const PERSONAL_PATH = /(?:\b[A-Za-z]:[\\/]+Users|(?<![\w.])\/home|(?<![\w.])(?:\/[a-z])?\/Users)[\\/]+(?![<…$%{])[A-Za-z0-9._-]+/
// An email address, but for the reserved example domains and git's own.
const EMAIL = /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net|invalid)\b|github\.com\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/

const skills = fs.readdirSync(LIBRARY, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()

function filesOf(folder, prefix = '') {
  return fs.readdirSync(path.join(folder, prefix), { withFileTypes: true }).flatMap(entry => {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    return entry.isDirectory() ? filesOf(folder, relative) : [relative]
  })
}

const MANIFEST = JSON.parse(fs.readFileSync(path.join(LIBRARY, '..', '.claude-plugin', 'plugin.json'), 'utf8'))

test('the library holds skills', () => {
  assert.ok(skills.length > 0)
})

test('the frontmatter rule flags what strict YAML misreads, and nothing else', () => {
  const misread = [
    'description: Fait X : vite', 'description: Fait X #vite', 'description: fin:',
    'description: [WIP] fait X', 'description: {a} puis b', 'description: *alias',
    'description: %directive', 'description: @mention', 'description: `code`',
    'description: | texte', 'description: > texte', 'description: # rien', 'description: , virgule',
    'description: ] fin', 'description: } fin', 'description: - liste', 'description: ? clé', 'description: : valeur',
    'description: "un "mot" cité"', 'description: "fermé" puis texte', 'description: "jamais fermé', 'description: "échappement \\d inconnu"',
    "description: 'l'apostrophe'", "description: 'fermée' puis texte", "description: 'jamais fermée",
  ]
  for (const line of misread) assert.deepEqual(unquotedValues(line), ['description'], line)
  const fine = [
    'description: Fait X, vite (et bien) — sans deux-points ni dièse',
    'description: -option, ?question, :deux-points collés', 'description: a#b c:d',
    'description: "Fait X : vite #1, un \\"mot\\" cité"', "description: 'l''apostrophe : doublée'", 'description: "fermé" # commentaire',
    'allowed-tools: [Read, Write]', 'metadata: {requires: "node>=18"}',
    'description: |\n  ligne: avec deux-points\n  # et un dièse\n  [crochet\nname: x',
    'description: >-\n  repliée: oui\n\n  après une ligne vide: toujours le bloc\nname: x',
    'metadata:\n  requires: "node>=18"',
  ]
  for (const text of fine) assert.deepEqual(unquotedValues(text), [], text)
  assert.deepEqual(unquotedValues('description: |\n  a: b\nname: [x'), ['name'], 'the block ends at a line indented as its key')
  assert.equal(scalarValue('"un \\"mot\\""'), 'un "mot"')
  assert.equal(scalarValue("'l''apostrophe'"), "l'apostrophe")
  assert.equal(scalarValue('nu'), 'nu')
})

test('the frontmatter rule reads valid YAML over several lines, tags and anchors', () => {
  const fine = [
    'description: "commencée ici\n  et finie là"\nname: x',
    "description: 'commencée ici\n  et finie là'\nname: x",
    'allowed-tools: [Read,\n  Write]\nname: x',
    'metadata: {requires: "node>=18",\n  other: x}\nname: x',
    'description: !!str texte', 'description: !tag texte', 'description: &ancre texte', 'description: &a texte\nautre: *a',
    'description: une ligne\n  puis une autre, sans deux-points\nname: x',
    'homepage: https://example.com/x', 'description:\n  https://example.com/x',
    'description: "\\x41\\u00e9\\U0001F600 et \\\\ fin"',
    'hooks:\n  - matcher: Bash\n    command: "a: b"',
    'description: !tag\n  texte sur la ligne suivante\n  et la suivante\nname: x', 'description: &a\n  texte\nautre: *a',
    'allowed-tools: [Read,\n  Write\n]\nname: x', 'description: "commencée ici\n\n  après une ligne vide"\nname: x',
    'metadata:\n  k: "commencée ici\n   et finie là"', 'list:\n  - "commencée ici\n   et finie là"',
  ]
  for (const text of fine) assert.deepEqual(unquotedValues(text), [], text)
  assert.equal(frontmatterValues('d: !tag\n  un\n  deux').get('d').value, 'un deux')
})

test('the frontmatter rule flags what a line-by-line reading used to miss', () => {
  const cases = [
    ['description: une ligne\n  more: here', ['description']],
    ['description: une ligne\n  et un # dièse', ['description']],
    ['hooks:\n  - matcher: Bash: x', ['matcher']],
    ['name:foo', ['name']],
    ['description: "\\xZZ"', ['description']],
    ['description: "\\u12"', ['description']],
    ['description: "fermé"\n  puis du texte', ['description']],
    ['allowed-tools: [Read,\n  Write', ['allowed-tools']],
    // a quoted value or a flow collection continued no deeper than its key
    ['description: "commencée ici\net finie à la colonne 0"\nname: x', ['description']],
    ["description: 'commencée ici\net finie à la colonne 0'\nname: x", ['description']],
    ['description: "fermée à la colonne 0\n"\nname: x', ['description']],
    ['allowed-tools: [Read,\nWrite]\nname: x', ['allowed-tools']],
    ['metadata:\n  k: "commencée ici\n  et finie là"', ['k']],
    ['list:\n  - [a,\n ]', ['list']],
  ]
  for (const [text, keys] of cases) assert.deepEqual(unquotedValues(text), keys, text)
})

test('the frontmatter rule flags a line YAML attaches to nothing, and a key given twice', () => {
  const cases = [
    ['name: x\ndescription: Fait le ménage\ndans un dépôt', ['description']],
    ['name: x\ndescription:\nabc', ['description']],
    ['name: x\ndescription: abc\n# commentaire\n  suite après le commentaire', ['description']],
    ['name: x\nmetadata:\n  requires: a\n  texte seul', ['requires']],
    ['"name": x\ndescription: d', ['(début)']],
    ['name: x\nname: y\ndescription: d', ['name']],
    ['metadata:\n  requires: a\n  requires: b', ['requires']],
  ]
  for (const [text, keys] of cases) assert.deepEqual(unquotedValues(text), keys, text)
  const fine = [
    'metadata:\n  a:\n    x: 1\n  b:\n    x: 2',
    'hooks:\n  - matcher: Bash\n    command: a\n  - matcher: Read\n    command: b',
    'name: x\ndescription:\n# commentaire entre la clé et sa valeur\n  la valeur',
    'description: une ligne\n\n  puis une autre après une ligne vide',
  ]
  for (const text of fine) assert.deepEqual(unquotedValues(text), [], text)
})

test('the frontmatter’s values are the strings YAML reads', () => {
  const values = frontmatterValues('name: "foo"\ndescription: "a\n  b\n\n  c" # fin\nplain: un\n  deux # commentaire\nblock: |\n  x\nempty:\ntagged: !!str &a v')
  assert.equal(values.get('name').value, 'foo')
  assert.equal(values.get('description').value, 'a b\nc')
  assert.equal(values.get('plain').value, 'un deux')
  assert.equal(values.get('block').block, true)
  assert.equal(values.get('empty').value, null)
  assert.equal(values.get('tagged').value, 'v')
  assert.equal(scalarValue('"abc" # c'), 'abc')
  assert.equal(scalarValue("'abc' # c"), 'abc')
  assert.equal(scalarValue('abc # c'), 'abc')
  assert.equal(scalarValue('"\\x41\\té"'), 'A\té')
  assert.equal(frontmatterValues('d: "ligne \\\n  collée"').get('d').value, 'ligne collée')
})

test('each skill has its switch in /config, on by default, and each switch a skill', () => {
  const fields = MANIFEST.userConfig ?? {}
  // a field's key may not hold a hyphen: sanitize-deps is sanitize_deps
  assert.deepEqual(Object.keys(fields).sort(), skills.map(optionKey).sort())
  for (const skill of skills) {
    const field = fields[optionKey(skill)]
    assert.equal(field.type, 'boolean', `${skill}: a boolean field`)
    assert.equal(field.default, true, `${skill}: on by default`)
    assert.equal(field.title, `Skill ${skill}`)
    assert.ok(typeof field.description === 'string' && field.description.length > 0, `${skill}: a description`)
  }
})

for (const skill of skills) {
  const folder = path.join(LIBRARY, skill)
  const files = filesOf(folder)
  const skillMd = fs.existsSync(path.join(folder, 'SKILL.md')) ? fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8') : ''
  const frontmatter = parseFrontmatter(skillMd)

  describe(skill, () => {
    test('its folder name is a skill name, the one its SKILL.md gives', () => {
      assert.match(skill, SKILL_NAME)
      assert.ok(frontmatter, 'SKILL.md missing, or without frontmatter')
      assert.equal(frontmatter.fields.name, skill)
    })

    test('its description says when to use it, within the format’s limit', () => {
      const description = frontmatter?.fields.description ?? ''
      assert.ok(description.length >= 40, 'description too short to trigger the skill')
      assert.ok(description.length <= MAX_DESCRIPTION, `description over ${MAX_DESCRIPTION} characters`)
    })

    test('its frontmatter quotes every value strict YAML parsers would misread', () => {
      const text = frontmatterOf(skillMd)
      assert.ok(text !== undefined, 'SKILL.md without frontmatter')
      assert.deepEqual(unquotedValues(text), [], 'a value holding ": " or " #" to quote')
    })

    test('its prerequisites are readable, Node among them when it ships scripts', () => {
      const requirements = parseRequires(frontmatter?.metadata.requires)
      assert.ok(requirements, `metadata.requires unreadable: ${frontmatter?.metadata.requires}`)
      const runsNode = files.some(file => /\.(?:mjs|cjs|js)$/.test(file))
      if (runsNode) assert.ok(requirements.some(requirement => requirement.command === 'node'), 'scripts without node in metadata.requires')
    })

    test('the files its instructions name are there', () => {
      const has = file => files.includes(file)
      for (const [, file] of skillMd.matchAll(/\b((?:references|templates)\/[A-Za-z0-9._-]+)/g)) assert.ok(has(file), `${file} named but missing`)
      // A script is the skill's own, or a template it copies into what it makes.
      for (const [, name] of skillMd.matchAll(/\bscripts\/([A-Za-z0-9._-]+)/g)) assert.ok(has(`scripts/${name}`) || has(`templates/${name}`), `scripts/${name} named but missing`)
      for (const [, name] of skillMd.matchAll(/\$SK\/([A-Za-z0-9._-]+)/g)) assert.ok(has(`scripts/${name}`), `$SK/${name} named but missing`)
    })

    test('it holds no marker of an installed copy', () => {
      assert.ok(!files.includes(MARKER_FILE))
    })

    for (const file of files) {
      test(`${file}: UTF-8 without BOM, LF, nothing personal`, () => {
        const bytes = fs.readFileSync(path.join(folder, file))
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        assert.notEqual(text.charCodeAt(0), 0xfeff, 'BOM')
        assert.ok(!text.includes('\r'), 'CR line endings')
        assert.doesNotMatch(text, PERSONAL_PATH)
        assert.doesNotMatch(text, EMAIL)
      })

      if (/\.(?:mjs|cjs|js)$/.test(file)) {
        test(`${file}: Node reads it`, () => {
          const checked = spawnSync(process.execPath, ['--check', path.join(folder, file)], { encoding: 'utf8' })
          assert.equal(checked.status, 0, checked.stderr)
        })
      }
    }
  })
}
