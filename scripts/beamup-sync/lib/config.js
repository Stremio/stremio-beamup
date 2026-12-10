'use strict'
// /etc/beamup/sync.conf: shell-style KEY="value" lines. The file is PARSED, never executed.
const fs = require('node:fs')
const path = require('node:path')
const { die, warn, info, ask } = require('./sh')

// Every key the tool understands, with its default. Blank-line groups are kept when the file is written.
const GROUPS = [
  {
    BEAMUP_BASE: '/var/backups/beamup',
    LOCAL_ARCHIVE_DIR: '/var/backups/beamup/archives',
    DOWNLOAD_DIR: '/var/backups/beamup/downloads',
    LOG_DIR: '/var/log/beamup-sync',
    LOCK_FILE: '/var/lock/beamup-sync.lock',
    RETENTION_DAYS: '30',
    BACKUP_ENCRYPTION_ENABLED: 'false',
    BACKUP_ENCRYPT_SSH_KEY: '/etc/beamup/keys/sync',
    BACKUP_SIGNING_ENABLED: 'false',
    BACKUP_SIGN_SSH_KEY: '/etc/beamup/keys/sync',
    ENABLED_REMOTES: '',
  },
  {
    FTP_ENABLED: 'false', FTP_HOST: '', FTP_PORT: '21', FTP_USER: '', FTP_PASSWORD: '',
    FTP_REMOTE_PATH: '/backups', FTP_VERIFY_TLS: 'true',
  },
  {
    S3_ENABLED: 'false', S3_BUCKET: '', S3_REGION: 'us-east-1', S3_ACCESS_KEY: '', S3_SECRET_KEY: '',
    S3_PREFIX: '', S3_ENDPOINT_URL: '', S3_VERIFY_SSL: 'true', S3_AUTO_CREATE_BUCKET: 'true',
  },
  {
    RSYNC_ENABLED: 'false', RSYNC_MODE: 'ssh', RSYNC_HOST: '', RSYNC_PORT: '', RSYNC_USER: '',
    RSYNC_REMOTE_PATH: '/backups', RSYNC_SSH_KEY: '/etc/beamup/keys/sync', RSYNC_PASSWORD: '',
  },
]
const DEFAULTS = Object.assign({}, ...GROUPS)
const BOOLEANS = Object.keys(DEFAULTS).filter(k => /_(ENABLED|VERIFY_TLS|VERIFY_SSL|AUTO_CREATE_BUCKET)$/.test(k))
// Keys that fall back to their default when set to an empty string.
const NOT_EMPTY = ['BEAMUP_BASE', 'LOCAL_ARCHIVE_DIR', 'DOWNLOAD_DIR', 'LOG_DIR', 'LOCK_FILE', 'RETENTION_DAYS',
  'BACKUP_ENCRYPT_SSH_KEY', 'BACKUP_SIGN_SSH_KEY', 'RSYNC_MODE', 'FTP_PORT', 'S3_REGION']
const SECRET = /PASSWORD|SECRET/
const REMOTE_NAMES = ['ftp', 's3', 'rsync']

const TRUE = /^(1|true|yes|y|on)$/i
const FALSE = /^(0|false|no|n|off)$/i
const on = v => v === 'true'

// Accepts: comments, blank lines, optional `export`, 'single quotes' (literal), "double quotes"
// (with \" \\ \$ \` escapes) and bare words, plus $VAR / ${VAR} references to earlier keys.
// Anything bash would *execute* or expand in a surprising way is refused with a line number.
const LINE = /^(?:export\s+)?([A-Za-z_]\w*)=(?:'([^']*)'|"((?:[^"\\]|\\.)*)"|([^\s#'"]*))\s*(?:#.*)?$/
function parseConf(text) {
  const out = {}
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const bad = why => die(`sync.conf line ${i + 1}: ${why}`)
    const m = LINE.exec(line)
    if (!m) bad('expected KEY="value" (quote values that contain spaces, quotes or #)')
    const [, key, single, double, bare] = m
    if (single !== undefined) { out[key] = single; return }
    const value = double ?? bare
    if (/`|\$\(/.test(value.replace(/\\./g, ''))) bad('command substitution is not supported')
    out[key] = value.replace(/\\([\\"$`])|\$\{(\w+)\}|\$([A-Za-z_]\w*)|\$([$0-9?!#*@-])/g, (_, esc, braced, name, special) => {
      if (esc) return esc
      if (special) bad(`"$${special}" is not supported; write a literal dollar sign as \\$ or use single quotes`)
      const ref = braced ?? name
      const known = out[ref] ?? process.env[ref]
      if (known === undefined) bad(`unknown variable $${ref}; write a literal dollar sign as \\$ or use single quotes`)
      return known
    })
  })
  return out
}

// Writes values so that both this parser and bash read back exactly what was given.
const quote = v => `"${String(v).replace(/[\\"$`]/g, '\\$&')}"`
const formatConf = c => `# Beamup sync config. Shell-style KEY="value" lines; see sync.conf.example.\n`
  + GROUPS.map(g => Object.keys(g).map(k => `${k}=${quote(c[k] ?? '')}\n`).join('')).join('\n')

function writeConf(c) {
  const dir = path.dirname(c.CONFIG_FILE)
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 }) // /etc/beamup also holds the ban list, read by the dokku user
  const tmp = `${c.CONFIG_FILE}.tmp`
  fs.writeFileSync(tmp, formatConf(c), { mode: 0o600 }) // never world-readable, not even briefly
  fs.renameSync(tmp, c.CONFIG_FILE)
}

// Precedence: defaults < environment < file (the same as the bash version).
// `lenient` (used by the wizard) replaces invalid values with defaults instead of failing.
function loadConfig({ file = process.env.CONFIG_FILE || '/etc/beamup/sync.conf', lenient = false } = {}) {
  const exists = fs.existsSync(file)
  let fromFile = {}
  try { if (exists) fromFile = parseConf(fs.readFileSync(file, 'utf8')) } catch (e) { if (!lenient) throw e; warn(e.message) }
  const c = { CONFIG_FILE: file, CONFIG_EXISTS: exists }
  for (const [k, d] of Object.entries(DEFAULTS)) c[k] = k in fromFile ? fromFile[k] : (process.env[k] ?? d)
  for (const k of NOT_EMPTY) c[k] ||= DEFAULTS[k]
  const problem = msg => (lenient ? warn(msg) : die(msg))

  // Booleans are strict: a typo must not silently turn encryption or TLS verification off.
  for (const k of BOOLEANS) {
    const v = c[k].trim()
    if (v === '' || !(TRUE.test(v) || FALSE.test(v))) {
      if (v !== '') problem(`${k}="${c[k]}" is not a boolean (use true or false)`)
      c[k] = DEFAULTS[k]
    } else c[k] = String(TRUE.test(v))
  }
  c.RSYNC_MODE = c.RSYNC_MODE.toLowerCase()
  if (!['ssh', 'daemon'].includes(c.RSYNC_MODE)) { problem(`RSYNC_MODE="${c.RSYNC_MODE}" is invalid (use ssh or daemon)`); c.RSYNC_MODE = 'ssh' }
  if (!/^\d+$/.test(c.RETENTION_DAYS)) { problem(`RETENTION_DAYS="${c.RETENTION_DAYS}" must be a whole number (0 keeps everything)`); c.RETENTION_DAYS = DEFAULTS.RETENTION_DAYS }
  for (const r of enabledRemotes(c)) if (!REMOTE_NAMES.includes(r)) problem(`Unknown remote in ENABLED_REMOTES: ${r}`)
  return c
}

// ENABLED_REMOTES wins when set; otherwise the per-remote *_ENABLED flags decide.
const enabledRemotes = c => (c.ENABLED_REMOTES.trim()
  ? c.ENABLED_REMOTES.split(',').map(s => s.trim()).filter(Boolean)
  : REMOTE_NAMES.filter(r => on(c[`${r.toUpperCase()}_ENABLED`])))

// ---- interactive wizard (`beamup-sync config`) ----------------------------------------------------

const ftp = c => on(c.FTP_ENABLED)
const s3 = c => on(c.S3_ENABLED)
const rsync = c => on(c.RSYNC_ENABLED)
const daemon = c => rsync(c) && c.RSYNC_MODE === 'daemon'
const overSsh = c => rsync(c) && c.RSYNC_MODE !== 'daemon'

// [key, question, { bool, secret, when(c), fallback(c), check(value) }]
const QUESTIONS = [
  ['BEAMUP_BASE', 'Beamup base directory'],
  ['LOCAL_ARCHIVE_DIR', 'Archive directory'],
  ['DOWNLOAD_DIR', 'Download directory'],
  ['LOG_DIR', 'Log directory'],
  ['RETENTION_DAYS', 'Retention days (0 keeps everything)', { check: v => /^\d+$/.test(v) || 'must be a whole number' }],
  ['BACKUP_ENCRYPTION_ENABLED', 'Encrypt backups with SSH key?', { bool: true }],
  ['BACKUP_ENCRYPT_SSH_KEY', 'Backup encryption SSH private key path', { when: c => on(c.BACKUP_ENCRYPTION_ENABLED) }],
  // Suggested for a new config; an existing config keeps what it has.
  ['BACKUP_SIGNING_ENABLED', 'Sign backups with SSH key? (restore then refuses unsigned archives)',
    { bool: true, fallback: c => (c.CONFIG_EXISTS ? c.BACKUP_SIGNING_ENABLED : 'true') }],
  ['BACKUP_SIGN_SSH_KEY', 'Backup signing SSH private key path', { when: c => on(c.BACKUP_SIGNING_ENABLED) }],

  ['FTP_ENABLED', 'Enable FTP remote?', { bool: true }],
  ['FTP_HOST', 'FTP host', { when: ftp }],
  ['FTP_PORT', 'FTP port', { when: ftp }],
  ['FTP_USER', 'FTP user', { when: ftp }],
  ['FTP_PASSWORD', 'FTP password', { when: ftp, secret: true }],
  ['FTP_REMOTE_PATH', 'FTP remote path', { when: ftp }],
  ['FTP_VERIFY_TLS', 'Require TLS and verify FTP certs?', { when: ftp, bool: true }],

  ['S3_ENABLED', 'Enable S3 remote?', { bool: true }],
  ['S3_BUCKET', 'S3 bucket', { when: s3 }],
  ['S3_REGION', 'S3 region', { when: s3 }],
  ['S3_ACCESS_KEY', 'S3 access key', { when: s3 }],
  ['S3_SECRET_KEY', 'S3 secret key', { when: s3, secret: true }],
  ['S3_PREFIX', 'S3 prefix', { when: s3 }],
  ['S3_ENDPOINT_URL', 'S3 endpoint URL (empty for AWS)', { when: s3 }],
  ['S3_VERIFY_SSL', 'Verify S3 TLS certs?', { when: s3, bool: true }],
  ['S3_AUTO_CREATE_BUCKET', 'Auto-create bucket if missing on push?', { when: s3, bool: true }],

  ['RSYNC_ENABLED', 'Enable Rsync remote?', { bool: true }],
  ['RSYNC_MODE', 'Rsync mode (ssh|daemon)', { when: rsync, check: v => ['ssh', 'daemon'].includes(v) || 'expected ssh or daemon' }],
  ['RSYNC_HOST', 'Rsync host', { when: rsync }],
  ['RSYNC_PORT', 'Rsync daemon port', { when: daemon, fallback: c => (c.RSYNC_PORT === '22' ? '' : c.RSYNC_PORT) || '873' }],
  ['RSYNC_PORT', 'SSH port', { when: overSsh, fallback: c => (c.RSYNC_PORT === '873' ? '' : c.RSYNC_PORT) || '22' }],
  ['RSYNC_USER', 'Rsync user (optional)', { when: daemon }],
  ['RSYNC_USER', 'Rsync SSH user', { when: overSsh }],
  ['RSYNC_REMOTE_PATH', 'Rsync daemon module/path', { when: daemon, fallback: c => c.RSYNC_REMOTE_PATH.replace(/^\/+/, '') }],
  ['RSYNC_REMOTE_PATH', 'Rsync SSH remote path', { when: overSsh }],
  ['RSYNC_SSH_KEY', 'Rsync SSH key path', { when: overSsh }],
  ['RSYNC_PASSWORD', 'Rsync daemon password (optional)', { when: daemon, secret: true }],
  ['RSYNC_PASSWORD', 'Rsync SSH password (optional fallback)', { when: overSsh, secret: true }],
]

// Asks every applicable question and returns the new config. Enter keeps the current value, "-" clears it.
// `prompt` is injectable for tests.
function wizard(c, prompt = ask) {
  c = { ...c }
  for (const [key, question, opt = {}] of QUESTIONS) {
    if (opt.when && !opt.when(c)) continue
    const current = opt.fallback ? opt.fallback(c) : c[key]
    const shown = opt.secret ? (current && '********') : opt.bool ? (on(current) ? 'y' : 'n') : current
    for (;;) {
      const typed = prompt(`${question}${shown === '' ? '' : ` [${shown}]`}: `, { secret: !!opt.secret })
      let answer = opt.secret ? typed : typed.trim()
      if (answer === '') answer = current
      else if (answer === '-' && !opt.bool) answer = ''
      if (opt.bool) answer = TRUE.test(answer) ? 'true' : FALSE.test(answer) ? 'false' : null
      const problem = answer === null ? 'answer y or n' : opt.check ? opt.check(answer) : true
      if (problem === true) { c[key] = answer; break }
      process.stderr.write(`  ${problem}\n`)
    }
  }
  c.ENABLED_REMOTES = REMOTE_NAMES.filter(r => on(c[`${r.toUpperCase()}_ENABLED`])).join(',')
  return c
}

function runWizard() {
  process.stderr.write('Press Enter to keep the value in [brackets]; type - to clear a value.\n')
  const c = wizard(loadConfig({ lenient: true }))
  writeConf(c)
  info(`Config saved: ${c.CONFIG_FILE}`)
  info(`Enabled remotes: ${c.ENABLED_REMOTES || 'none'}`)
}

const masked = c => Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, SECRET.test(k) && c[k] ? '***' : c[k]]))

module.exports = { DEFAULTS, REMOTE_NAMES, on, parseConf, formatConf, writeConf, loadConfig, enabledRemotes, wizard, runWizard, masked }
