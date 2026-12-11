import { expect, test } from 'claude-code/testing'

import { expandHome, failureOf, isAbsolutePath, powershell, windowsPowershell } from './system'

test('a leading ~, alone or before a separator, is the home folder', () => {
  expect(expandHome('~', '/home/dev')).toBe('/home/dev')
  expect(expandHome('~/cfg', '/home/dev/')).toBe('/home/dev/cfg')
  expect(expandHome(String.raw`~\cfg`, String.raw`C:\Users\dev`)).toBe(String.raw`C:\Users\dev\cfg`)
  // The home folder is written as it is, whatever `$` signs it holds.
  expect(expandHome('~/cfg', '/home/$&')).toBe('/home/$&/cfg')
})

test('~user, a ~ further on and any other path are left as they are', () => {
  expect(expandHome('~dev/cfg', '/home/dev')).toBe('~dev/cfg')
  expect(expandHome('/srv/~/cfg', '/home/dev')).toBe('/srv/~/cfg')
  expect(expandHome('cfg', '/home/dev')).toBe('cfg')
  expect(expandHome('', '/home/dev')).toBe('')
})

test('on Windows an absolute path has a drive and its root, or names a network share', () => {
  expect(isAbsolutePath(String.raw`C:\Users\dev`, true)).toBe(true)
  expect(isAbsolutePath('c:/Users/dev', true)).toBe(true)
  expect(isAbsolutePath(String.raw`\\server\share`, true)).toBe(true)
  expect(isAbsolutePath('C:cfg', true)).toBe(false)
  expect(isAbsolutePath(String.raw`\cfg`, true)).toBe(false)
  expect(isAbsolutePath('/home/dev', true)).toBe(false)
  expect(isAbsolutePath('cfg', true)).toBe(false)
  expect(isAbsolutePath('', true)).toBe(false)
})

test('elsewhere an absolute path starts at /', () => {
  expect(isAbsolutePath('/home/dev', false)).toBe(true)
  expect(isAbsolutePath('home/dev', false)).toBe(false)
  expect(isAbsolutePath('~/cfg', false)).toBe(false)
  expect(isAbsolutePath(String.raw`C:\Users\dev`, false)).toBe(false)
  expect(isAbsolutePath('', false)).toBe(false)
})

test('Windows PowerShell is the one under the system’s folder, a trailing separator aside', () => {
  const expected = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
  expect(windowsPowershell(String.raw`C:\Windows`)).toBe(expected)
  expect(windowsPowershell('C:\\Windows\\')).toBe(expected)
  expect(windowsPowershell('C:/Windows/')).toBe(String.raw`C:/Windows\System32\WindowsPowerShell\v1.0\powershell.exe`)
})

// The script's encoding is read where it goes: the command line's last word.
function encoded(script: string): string | undefined {
  return powershell(script, 'powershell.exe').at(-1)
}

test('a script is encoded as PowerShell takes it: UTF-16LE in base64', () => {
  expect(powershell('a', 'powershell.exe')).toEqual(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', 'YQA='])
  expect(encoded('')).toBe('')
  expect(encoded('ab')).toBe('YQBiAA==')
  expect(encoded('abc')).toBe('YQBiAGMA')
  expect(encoded('é')).toBe('6QA=')
  expect(encoded('€')).toBe('rCA=')
})

test("a failed tool's first line says why, else its exit code", () => {
  expect(failureOf(1, "\n  ln: failed to create symbolic link 'x': File exists  \nmore")).toBe("ln: failed to create symbolic link 'x': File exists")
  expect(failureOf(2, '')).toBe('code 2')
  expect(failureOf(3, ' \r\n\t\n')).toBe('code 3')
})

test("PowerShell's CLIXML error is read for its text", () => {
  const clixml = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">'
    + '<S S="Error">New-Item : Accès refusé_x000D__x000A_</S>'
    + '<S S="Error">Au caractère Ligne:1_x000D__x000A_</S></Objs>'
  expect(failureOf(1, clixml)).toBe('New-Item : Accès refusé')
  expect(failureOf(1, '#< CLIXML\r\n<Objs Version="1.1.0.1"></Objs>')).toBe('code 1')
})
