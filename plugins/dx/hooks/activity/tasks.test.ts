import { expect, test } from 'claude-code/testing'

import { backgroundedOf, bashInputOf, cliAgentUnder, endedTasks, hasEndedOutput, isBangCall, outputOf, parsePosixTree, parseWindowsTree, SHELLS, shellOf, shellOutputId, tasksDirFor } from './tasks'
import type { Proc } from './tasks'

const proc = (pid: number, ppid: number, name: string, cmd = name): Proc => ({ pid, ppid, name, cmd })

test('the Windows listing is read as processes, names in lower case', () => {
  const tree = parseWindowsTree('{"self":10,"procs":[{"p":11,"pp":10,"n":"Bash.exe","c":"bash -c x"},{"p":12,"pp":11,"n":"node.exe","c":null}]}')
  expect(tree.self).toBe(10)
  expect(tree.procs).toEqual([proc(11, 10, 'bash.exe', 'bash -c x'), { pid: 12, ppid: 11, name: 'node.exe', cmd: '' }])
})

test('the POSIX listing keeps the session and what runs under it', () => {
  const tree = parsePosixTree('10\n    1     0 /sbin/init\n   11    10 /bin/bash -c sleep 9\n   12    11 sleep 9\n   20     1 other\n')
  expect(tree.self).toBe(10)
  expect(tree.procs.map(one => one.pid)).toEqual([11, 12])
  expect(tree.procs[0]?.name).toBe('bash')
})

test('a shell is found by the words of its command, whatever rewrote or garbled it', () => {
  const shells = [
    proc(11, 10, 'bash.exe', `bash -c "eval 'npm test'"`),
    proc(12, 10, 'bash.exe', `bash -c "eval 'echo \\"terminal B (sera arr�t�)\\"; rtk ping -n 300 127.0.0.1 > /dev/null'"`),
  ]
  expect(shellOf('echo "terminal B (sera arrêté)"; ping -n 300 127.0.0.1 > /dev/null', shells)?.pid).toBe(12)
  expect(shellOf('npm test', shells)?.pid).toBe(11)
  expect(shellOf('cargo build --release', shells)).toBeUndefined()
  expect(shellOf('ls', shells)).toBeUndefined()
})

test('an agent CLI is told from the processes under a shell', () => {
  const procs = [
    proc(11, 10, 'bash.exe'),
    proc(12, 11, 'claude.exe'),
    proc(21, 10, 'bash.exe'),
    proc(22, 21, 'powershell.exe', String.raw`powershell -File C:\Users\dev\AppData\Local\cursor-agent\cursor-agent.ps1`),
    proc(31, 10, 'bash.exe'),
    proc(32, 31, 'node.exe', 'node server.js'),
  ]
  expect(cliAgentUnder(procs, 11)).toBe('claude')
  expect(cliAgentUnder(procs, 21)).toBe('cursor')
  expect(cliAgentUnder(procs, 31)).toBeUndefined()
})

test('the output file is the one a result names', () => {
  expect(outputOf({ text: String.raw`Output is being written to: C:\Temp\claude\p\s\tasks\b1.output.` }, 'b1')).toBe(String.raw`C:\Temp\claude\p\s\tasks\b1.output`)
  expect(outputOf({ stdout: '' }, 'b1')).toBeUndefined()
})

test("a known tasks folder moves to another session's, whatever the project's name", () => {
  expect(tasksDirFor(String.raw`C:\Temp\claude\9f3a\s1\tasks`, 's1', 's2')).toBe(String.raw`C:\Temp\claude\9f3a\s2\tasks`)
  expect(tasksDirFor('/tmp/claude/9f3a/s1/tasks', 's1', 's2')).toBe('/tmp/claude/9f3a/s2/tasks')
  // Not that session's folder, or one whose name merely ends with its id.
  expect(tasksDirFor('/tmp/claude/9f3a/s1/other', 's1', 's2')).toBeUndefined()
  expect(tasksDirFor('/tmp/claude/9f3a/xs1/tasks', 's1', 's2')).toBeUndefined()
})

// As Claude Code words them, one block per task, several in one delivery.
const NOTIFIED = (id: string, status: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/claude/p/s1/tasks/${id}.output</output-file>\n<status>${status}</status>\n<summary>Background command "x" ${status}</summary>\n</task-notification>`

test('a notification names the tasks it reports ended, not those still running', () => {
  expect(endedTasks(NOTIFIED('b1', 'completed'))).toEqual(['b1'])
  expect(endedTasks(`${NOTIFIED('b1', 'failed')}\n${NOTIFIED('b2', 'killed')}\n${NOTIFIED('b3', 'running')}`)).toEqual(['b1', 'b2'])
  expect(endedTasks('<task-notification><status>completed</status></task-notification>')).toEqual([])
  expect(endedTasks('<task-id>b1</task-id><status>completed</status>')).toEqual([])
  expect(endedTasks('plain text')).toEqual([])
})

test("a task's output says it ended by the last line Claude Code writes", () => {
  expect(hasEndedOutput('ready\n\n[exited with code 0]\n')).toBe(true)
  expect(hasEndedOutput('oops\n[exited with code 127]')).toBe(true)
  expect(hasEndedOutput('[killed]\n')).toBe(true)
  expect(hasEndedOutput('listening on 3000\n')).toBe(false)
  expect(hasEndedOutput('[exited with code 0]\nstill going\n')).toBe(false)
  expect(hasEndedOutput('')).toBe(false)
})

test("a `!` command's rows tell its command, then the background task its output names", () => {
  expect(bashInputOf('<bash-input> npm run dev </bash-input>')).toBe('npm run dev')
  expect(bashInputOf('npm run dev')).toBeUndefined()
  const out = (line: string) => `<bash-stdout>${line}</bash-stdout><bash-stderr></bash-stderr>`
  expect(backgroundedOf(out('Command was manually backgrounded by user with ID: b7k2x9qa. Output is being written to: C:\\T\\b7k2x9qa.output.'))).toBe('b7k2x9qa')
  expect(backgroundedOf(out('Command did not complete within its 120s timeout and was moved to the background (ID: b3). Output is being written to: /t/b3.output.'))).toBe('b3')
  expect(backgroundedOf(out('Command was manually backgrounded by user with ID: b4. Output is being written to: /Users/Jo Doe/b4.output.'))).toBe('b4')
  expect(backgroundedOf(out('ready'))).toBeUndefined()
  // A command's own output naming an id: no task, unless the shell tool's
  // line follows, naming the task's file.
  expect(backgroundedOf(out('Created resource with ID: abc123.'))).toBeUndefined()
  expect(backgroundedOf(out('Job started (ID: 42)'))).toBeUndefined()
  expect(backgroundedOf(out('Created resource with ID: abc123.\nCommand was manually backgrounded by user with ID: b5. Output is being written to: /t/b5.output.'))).toBe('b5')
  // The model's words, not the shell tool's row.
  expect(backgroundedOf('Command running in background with ID: b1. Output is being written to: /t/b1.output.')).toBeUndefined()
})

test("a `!` command's call and a shell's output file are told by their names", () => {
  expect(isBangCall('5d2c9e1a-0b7f-4c3e-9a1d-2f6b8e4c7a10:inner')).toBe(true)
  expect(isBangCall('toolu_01ABC')).toBe(false)
  expect(shellOutputId('b6i1frk0r.output')).toBe('b6i1frk0r')
  expect(shellOutputId('a3f2c1.output')).toBeUndefined()
  expect(shellOutputId('b6i1frk0r.output.tmp')).toBeUndefined()
})

test("the PowerShell tool's shell is matched to its task, an agent CLI told under it", () => {
  const procs = [
    proc(41, 10, 'pwsh.exe', 'pwsh -NoProfile -Command claude -p "review the diff"'),
    proc(42, 41, 'claude.exe'),
    proc(51, 10, 'node.exe', 'node server.js --port 3000'),
  ]
  const shells = procs.filter(one => SHELLS.has(one.name))
  expect(shellOf('claude -p "review the diff"', shells)?.pid).toBe(41)
  expect(shellOf('node server.js --port 3000', shells)).toBeUndefined()
  expect(cliAgentUnder(procs, 41)).toBe('claude')
})
