'use strict'
// Process, logging and prompt helpers.
// Every command is an argv array (no shell, no word splitting) and secrets travel in the environment.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const state = { verbose: false, logFile: null, logFd: 'ignore' }

const pad = n => String(n).padStart(2, '0')
const ymd = d => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())]
const hms = d => [pad(d.getHours()), pad(d.getMinutes()), pad(d.getSeconds())]
// Local time, same shape as `date +%Y%m%d_%H%M%S`, so new archive names sort with existing ones.
const stamp = (d = new Date()) => `${ymd(d).join('')}_${hms(d).join('')}`

// An expected, user-facing failure. Anything else that is thrown is a bug and keeps its stack trace.
class Fail extends Error {}
const die = msg => { throw new Fail(msg) }

function log(level, msg) {
  const d = new Date()
  const line = `[${level}] ${ymd(d).join('-')} ${hms(d).join(':')} - ${msg}\n`
  if (level !== 'DEBUG' || state.verbose) (level === 'ERROR' ? process.stderr : process.stdout).write(line)
  if (state.logFile) fs.appendFileSync(state.logFile, line)
}
const info = msg => log('INFO', msg)
const warn = msg => log('WARN', msg)

// Private directory (archives, downloads and logs hold host keys and app secrets).
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  return dir
}

function initLog(dir, action) {
  state.logFile = path.join(privateDir(dir), `${action}-${stamp()}.log`)
  state.logFd = fs.openSync(state.logFile, 'a', 0o600)
}

// Where a child's output goes: the terminal with --verbose, otherwise the log file.
const sink = () => (state.verbose ? 'inherit' : state.logFd)

// Run a command to completion and return { status, stdout }. Does not judge the exit status.
// opts: capture (return stdout instead of logging it), env (extra variables), cwd, stdin (a file descriptor).
function exec(cmd, args, opts = {}) {
  log('DEBUG', `RUN: ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: [opts.stdin ?? 'ignore', opts.capture ? 'pipe' : sink(), sink()],
  })
  if (r.error) die(`${cmd}: ${r.error.code === 'ENOENT' ? 'not installed' : r.error.message}`)
  return { status: r.status ?? 128, stdout: r.stdout ?? '' }
}

// Like exec, but a non-zero exit is a Fail. Returns stdout (empty unless opts.capture).
function run(cmd, args, opts = {}) {
  const r = exec(cmd, args, opts)
  if (r.status !== 0) die(`${cmd} failed (exit ${r.status})`)
  return r.stdout
}

// Turn a Fail into `false` so callers can try the next remote / option. Real bugs still propagate.
// `onFail` receives the reason; without it the reason only goes to the debug log (for expected failures).
function ok(fn, onFail = reason => log('DEBUG', reason)) {
  try { fn(); return true } catch (e) {
    if (!(e instanceof Fail)) throw e
    onFail(e.message)
    return false
  }
}

// `a | b` without a temp file (used for `tar | age` and `age -d | tar`, so no plaintext archive touches disk).
// bash only connects the two argv arrays; nothing is interpolated into the script text.
// Returns a's exit status, or 99 if b failed.
const PIPE_SCRIPT = '"${@:1:$N}" | "${@:$((N + 1))}"; s=("${PIPESTATUS[@]}"); [ "${s[1]}" = 0 ] || exit 99; exit "${s[0]}"'
const pipe = (a, b) => exec('bash', ['-c', PIPE_SCRIPT, 'pipe', ...a, ...b], { env: { N: String(a.length) } }).status

const has = cmd => spawnSync('sh', ['-c', 'command -v "$1"', 'sh', cmd], { stdio: 'ignore' }).status === 0

// Synchronous prompt on the terminal (or piped stdin). `secret` turns echo off.
function ask(question, { secret = false } = {}) {
  process.stderr.write(question)
  // A last line without a trailing newline still counts as an answer.
  const r = spawnSync('bash', ['-c', `IFS= read -r ${secret ? '-s' : ''} answer || [ -n "$answer" ] || exit 1; printf %s "$answer"`],
    { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8' })
  if (secret) process.stderr.write('\n')
  if (r.status !== 0) die('No answer: input was closed')
  return r.stdout
}

module.exports = { state, stamp, Fail, die, log, info, warn, privateDir, initLog, exec, run, ok, pipe, has, ask }
