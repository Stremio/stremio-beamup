'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { exec, run, pipe, die, info, warn, stamp, privateDir } = require('./sh')
const { on } = require('./config')
const { isArchive } = require('./remotes')

// What gets backed up. Paths are relative to / (tar -C /); optional ones are skipped when absent.
const REQUIRED = ['home/dokku', 'etc/cron.daily']
const OPTIONAL = ['etc/crontab', 'etc/beamup/ban_list.txt'] // the ban list does not exist until the first ban
const SSH_DIR = 'home/dokku/.ssh'
// The one file taken from SSH_DIR. It holds every user's key and cannot be rebuilt (only hashes of the GitHub
// user names are stored). The deployer's own keys next to it are re-created by provisioning.
const KEEP_FROM_SSH_DIR = 'authorized_keys'

// Local archives, newest first (by modification time).
function localArchives(c) {
  const dir = c.LOCAL_ARCHIVE_DIR
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(isArchive)
    .map(n => ({ file: path.join(dir, n), mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime).map(a => a.file)
}

function sha256(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  const buf = Buffer.allocUnsafe(1 << 20)
  try { for (let n; (n = fs.readSync(fd, buf)) > 0;) hash.update(buf.subarray(0, n)) } finally { fs.closeSync(fd) }
  return hash.digest('hex')
}

// The files that travel with an archive: its checksum and, when signing is on, the signature of that checksum.
const sidecars = archive => [`${archive}.sha256`, `${archive}.sha256.sig`]

// "<hex>  <name>\n", the format `sha256sum` writes, so `sha256sum -c` keeps working.
const writeChecksum = file => fs.writeFileSync(`${file}.sha256`, `${sha256(file)}  ${path.basename(file)}\n`)

// Public half of the SSH private key that the config key `setting` points to.
function publicKey(c, setting) {
  const key = c[setting]
  if (!fs.existsSync(key)) die(`${setting} not found: ${key}`)
  const r = exec('ssh-keygen', ['-y', '-f', key], { capture: true })
  const pub = r.stdout.trim()
  if (r.status !== 0 || !/^(ssh|ecdsa|sk)-/.test(pub)) die(`${setting} is not a usable SSH private key without passphrase: ${key}`)
  return pub
}

// Signing uses OpenSSH's file signatures (ssh-keygen -Y). What is signed is the .sha256 file: it holds the
// archive's digest AND its name, so one small signature authenticates the content and the timestamped name.
const SIGN_NAMESPACE = 'beamup-backup'
const SIGNER = 'beamup-sync'

function sign(c, archive) {
  const [sum, sig] = sidecars(archive)
  fs.rmSync(sig, { force: true })
  run('ssh-keygen', ['-Y', 'sign', '-q', '-f', c.BACKUP_SIGN_SSH_KEY, '-n', SIGN_NAMESPACE, sum])
}

function verifySignature(c, archive) {
  const [sum, sig] = sidecars(archive)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beamup-sync-'))
  const fd = fs.openSync(sum, 'r')
  try {
    const signers = path.join(dir, 'allowed_signers')
    fs.writeFileSync(signers, `${SIGNER} ${publicKey(c, 'BACKUP_SIGN_SSH_KEY')}\n`)
    const r = exec('ssh-keygen', ['-Y', 'verify', '-f', signers, '-I', SIGNER, '-n', SIGN_NAMESPACE, '-s', sig], { stdin: fd })
    if (r.status !== 0) die(`Signature check failed: ${path.basename(archive)} was not signed with ${c.BACKUP_SIGN_SSH_KEY}`)
  } finally {
    fs.closeSync(fd)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Everything that must hold before an archive is trusted. Nothing here decrypts or unpacks it.
function verifyArchive(c, archive, { allowUnsigned = false } = {}) {
  const [sum, sig] = sidecars(archive)
  const base = path.basename(archive)
  if (!fs.existsSync(archive)) die(`Archive not found: ${archive}`)
  if (!fs.existsSync(sum)) die(`Checksum not found: ${sum}`)
  const [digest = '', name = ''] = fs.readFileSync(sum, 'utf8').trim().split(/\s+/)
  if (on(c.BACKUP_SIGNING_ENABLED)) {
    if (fs.existsSync(sig)) {
      verifySignature(c, archive)
      // A genuine old archive renamed to look like the newest one fails here.
      if (name.replace(/^\*/, '') !== base) die(`Signature is for a different archive (${name}), not ${base}`)
    } else if (allowUnsigned) warn(`UNSIGNED archive accepted because of --allow-unsigned: ${base}`)
    else die(`Signature not found for ${base}. BACKUP_SIGNING_ENABLED=true refuses unsigned archives (--allow-unsigned overrides)`)
  }
  // The digest of this exact file. (`sha256sum -c` would check whatever file the .sha256 names.)
  if (digest.toLowerCase() !== sha256(archive)) die(`Checksum mismatch: ${archive}`)
}

// Deletes files in `dir` older than `days` whose name passes `match`. 0 days keeps everything.
function pruneOlder(dir, days, match, onDelete = () => {}) {
  if (!(days > 0) || !fs.existsSync(dir)) return
  const cutoff = Date.now() - days * 86400e3
  for (const name of fs.readdirSync(dir).filter(match)) {
    const file = path.join(dir, name)
    if (fs.statSync(file).mtimeMs >= cutoff) continue
    fs.rmSync(file, { force: true })
    onDelete(file)
  }
}

// age recipient = public half of the configured SSH key.
function recipient(c) {
  const pub = publicKey(c, 'BACKUP_ENCRYPT_SSH_KEY')
  if (!/^ssh-(rsa|ed25519) /.test(pub)) die(`BACKUP_ENCRYPT_SSH_KEY must be an RSA or Ed25519 key (age supports no other type): ${c.BACKUP_ENCRYPT_SSH_KEY}`)
  return pub
}

function tarArgs() {
  for (const p of [...REQUIRED, `${SSH_DIR}/${KEEP_FROM_SSH_DIR}`]) if (!fs.existsSync(`/${p}`)) die(`Required backup path is missing: /${p}`)
  const hostKeys = fs.readdirSync('/etc/ssh').filter(f => f.startsWith('ssh_host_')).map(f => `etc/ssh/${f}`)
  if (!hostKeys.length) die('Required SSH host keys are missing under /etc/ssh/ssh_host_*')
  const sshExtras = fs.readdirSync(`/${SSH_DIR}`).filter(f => f !== KEEP_FROM_SSH_DIR)
  return [
    '-C', '/', '-cJf', '-',
    // Patterns are matched against the whole member name; "*" does not cross a "/".
    '--anchored', '--no-wildcards-match-slash', '--exclude=home/dokku/*/cache',
    '--no-wildcards', ...sshExtras.map(f => `--exclude=${SSH_DIR}/${f}`),
    ...REQUIRED, ...hostKeys, ...OPTIONAL.filter(p => fs.existsSync(`/${p}`)),
  ]
}

function backup(c, name) {
  name = (name || `beamup-backup-${stamp()}`).replace(/\.tar\.xz(\.age)?$/, '')
  const encrypt = on(c.BACKUP_ENCRYPTION_ENABLED)
  const base = `${name}.tar.xz${encrypt ? '.age' : ''}`
  if (!isArchive(base)) die(`Invalid archive name: ${name} (use letters, digits, ".", "_" and "-")`)
  const archive = path.join(privateDir(c.LOCAL_ARCHIVE_DIR), base)
  const part = `${archive}.part`
  if (fs.existsSync(archive)) die(`Archive already exists: ${archive}`)

  // Resolve everything that can fail cheaply before the long tar run.
  const args = tarArgs()
  const signing = on(c.BACKUP_SIGNING_ENABLED)
  if (signing) publicKey(c, 'BACKUP_SIGN_SSH_KEY')
  const sinkCmd = encrypt ? ['age', '-r', recipient(c), '-o', part] : ['dd', `of=${part}`, 'bs=1M', 'status=none']
  for (const stale of fs.readdirSync(c.LOCAL_ARCHIVE_DIR).filter(f => f.endsWith('.part'))) fs.rmSync(path.join(c.LOCAL_ARCHIVE_DIR, stale))

  info(`Creating archive: ${base}`)
  try {
    // The archive is written under a temporary name and, when encrypting, never exists in plaintext.
    const status = pipe(['tar', ...args], sinkCmd)
    // tar exits 1 when a file changed while it was being read (normal on a live /home/dokku): the archive is complete.
    if (status === 1) warn('tar reported files that changed while being read; the archive is complete')
    else if (status !== 0) die(status === 99 ? `Writing the archive failed (${sinkCmd[0]})` : `tar failed (exit ${status})`)
    fs.renameSync(part, archive)
    writeChecksum(archive)
    if (signing) sign(c, archive)
  } catch (e) {
    for (const f of [archive, ...sidecars(archive)]) fs.rmSync(f, { force: true }) // never leave a half-finished set
    throw e
  } finally {
    fs.rmSync(part, { force: true })
  }

  const days = Number(c.RETENTION_DAYS)
  pruneOlder(c.LOCAL_ARCHIVE_DIR, days, isArchive, f => {
    sidecars(f).forEach(s => fs.rmSync(s, { force: true }))
    info(`Pruned old archive: ${path.basename(f)}`)
  })
  pruneOlder(c.LOG_DIR, days, f => f.endsWith('.log'))
  info(`Archive: ${archive}`)
  return archive
}

module.exports = { backup, localArchives, verifyArchive, publicKey, sidecars, sha256 }
