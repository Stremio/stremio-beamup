'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { exec, run, ok, pipe, die, info, warn, has } = require('./sh')
const { localArchives, verifyArchive } = require('./backup')

const DOKKU_HOME = '/home/dokku'
const AUTH_KEYS = `${DOKKU_HOME}/.ssh/authorized_keys`
const BAN_LIST = '/etc/beamup/ban_list.txt'
const APP_NAME = /^[a-z0-9][^/:_A-Z\s]*$/ // Dokku's rule for app names

const lines = text => text.split('\n').map(l => l.trim()).filter(Boolean)
const readLines = file => (fs.existsSync(file) ? lines(fs.readFileSync(file, 'utf8')) : [])

// A restore never un-bans anyone: the result is everything banned on this box plus everything in the archive.
const mergeBans = (onBox, inArchive) => [...new Set([...onBox, ...inArchive])]

// Drops the authorized_keys lines of banned users, the same match scripts/beamup-ban-user uses.
// Without this, restoring an older authorized_keys would give banned users their keys back.
function stripBanned(authorizedKeys, banned) {
  const all = authorizedKeys.split('\n').filter(l => l.trim())
  const kept = all.filter(line => !banned.some(hash => line.includes(`GITHUB_USER='${hash}'`)))
  return { text: kept.length ? `${kept.join('\n')}\n` : '', removed: all.length - kept.length }
}

// What a restore would overwrite: Dokku apps, and the keys of registered users (who may not have an app yet).
// A freshly provisioned deployer has neither; its authorized_keys only holds the control key.
function hostState() {
  const apps = fs.existsSync(DOKKU_HOME)
    ? fs.readdirSync(DOKKU_HOME, { withFileTypes: true }).filter(d => d.isDirectory() && APP_NAME.test(d.name)).length : 0
  const users = readLines(AUTH_KEYS).filter(line => line.includes("GITHUB_USER='")).length
  return { apps, users }
}

// A restore only goes ahead on an empty host. --force is the way to overwrite a host that is in use.
function refuseIfInUse(force) {
  const { apps, users } = hostState()
  if (force || (!apps && !users)) return
  die(`This host is in use (${apps} app(s), ${users} user key(s)); a restore would overwrite them. Use --force to restore anyway`)
}

function restoreBansAndKeys(staged) {
  const banned = mergeBans(readLines(BAN_LIST), readLines(staged(BAN_LIST)))
  if (banned.length) {
    // beamup-entry reads the list as the dokku user, so the directory and file must be world-readable.
    fs.mkdirSync(path.dirname(BAN_LIST), { recursive: true })
    fs.chmodSync(path.dirname(BAN_LIST), 0o755)
    fs.writeFileSync(BAN_LIST, `${banned.join('\n')}\n`)
    fs.chownSync(BAN_LIST, 0, 0)
    fs.chmodSync(BAN_LIST, 0o644)
  }
  const keys = stripBanned(fs.readFileSync(staged(AUTH_KEYS), 'utf8'), banned)
  fs.mkdirSync(path.dirname(AUTH_KEYS), { recursive: true })
  fs.writeFileSync(AUTH_KEYS, keys.text)
  info(`Restored ${AUTH_KEYS}; ban list has ${banned.length} entr${banned.length === 1 ? 'y' : 'ies'}, ${keys.removed} banned key(s) dropped`)
}

function createMissingApps(staged) {
  const apps = fs.readdirSync(staged(DOKKU_HOME), { withFileTypes: true })
    .filter(d => d.isDirectory() && APP_NAME.test(d.name)).map(d => d.name)
  if (!has('dokku')) { warn('dokku is not installed: app directories are restored without registering the apps'); return 0 }
  // One listing when it works; otherwise ask Dokku about each app.
  const listed = exec('dokku', ['--quiet', 'apps:list'], { capture: true })
  const known = new Set(lines(listed.stdout))
  const exists = listed.status === 0 ? app => known.has(app) : app => exec('dokku', ['apps:exists', app]).status === 0
  let failed = 0
  for (const app of apps.filter(a => !exists(a))) {
    info(`Creating missing Dokku app: ${app}`)
    if (exec('dokku', ['apps:create', app]).status !== 0) { warn(`Failed to create Dokku app: ${app}`); failed++ }
  }
  return failed
}

function restore(c, archive, { force = false, rebuild = false, allowUnsigned = false } = {}) {
  refuseIfInUse(force)
  archive ||= localArchives(c)[0] ?? die(`No local archive found in ${c.LOCAL_ARCHIVE_DIR}`)
  info(`Restore source: ${archive}`)
  verifyArchive(c, archive, { allowUnsigned })

  // Stage next to the archives (not in /tmp); we hold the lock, so older staging dirs are leftovers.
  fs.mkdirSync(c.BEAMUP_BASE, { recursive: true })
  for (const stale of fs.readdirSync(c.BEAMUP_BASE).filter(f => f.startsWith('restore-'))) fs.rmSync(path.join(c.BEAMUP_BASE, stale), { recursive: true, force: true })
  const tmp = fs.mkdtempSync(path.join(c.BEAMUP_BASE, 'restore-'))
  const staged = p => path.join(tmp, p)
  let problems = 0
  try {
    info('Extracting archive')
    const untar = ['tar', '-xJf', '-', '-C', tmp]
    const status = archive.endsWith('.age')
      ? pipe(['age', '-d', '-i', c.BACKUP_ENCRYPT_SSH_KEY, archive], untar)
      : pipe(['cat', archive], untar)
    if (status !== 0) die(archive.endsWith('.age') ? `Decrypting or extracting failed (key: ${c.BACKUP_ENCRYPT_SSH_KEY})` : 'Extracting failed')

    if (!fs.existsSync(staged(AUTH_KEYS))) die(`Backup archive is missing ${AUTH_KEYS}`)
    if (!fs.existsSync(staged('/etc/cron.daily'))) die('Backup archive is missing /etc/cron.daily')
    const hostKeys = fs.existsSync(staged('/etc/ssh')) ? fs.readdirSync(staged('/etc/ssh')).filter(f => f.startsWith('ssh_host_')) : []
    if (!hostKeys.length) die('Backup archive is missing /etc/ssh/ssh_host_*')

    // From here on dokku runs and system files are written: use the normal umask, not our private one.
    process.umask(0o022)

    // 1. Dokku apps must exist before their directories are filled in.
    problems += createMissingApps(staged)

    // 2. Files. From the top-level .ssh only authorized_keys is restored (below, minus banned users); the
    //    deployer's own keys and known_hosts on this host come from provisioning and are left alone.
    info(`Restoring ${DOKKU_HOME} (excluding .ssh)`)
    run('rsync', ['-a', '--exclude=/.ssh', staged(`${DOKKU_HOME}/`), `${DOKKU_HOME}/`])
    restoreBansAndKeys(staged)

    info('Restoring /etc/ssh/ssh_host_*')
    for (const k of hostKeys) {
      fs.copyFileSync(staged(`/etc/ssh/${k}`), `/etc/ssh/${k}`)
      fs.chownSync(`/etc/ssh/${k}`, 0, 0)
      fs.chmodSync(`/etc/ssh/${k}`, k.endsWith('.pub') ? 0o644 : 0o600)
    }
    if (has('systemctl') && !ok(() => run('systemctl', ['restart', 'sshd'])) && !ok(() => run('systemctl', ['restart', 'ssh']))) {
      warn('Failed to restart sshd/ssh after restoring host keys'); problems++
    }

    info('Restoring cron jobs')
    run('rsync', ['-a', staged('/etc/cron.daily/'), '/etc/cron.daily/'])
    if (fs.existsSync(staged('/etc/crontab'))) run('install', ['-o', 'root', '-g', 'root', '-m', '644', staged('/etc/crontab'), '/etc/crontab'])

    // 3. Ownership and permissions.
    run('chown', ['-R', 'dokku:dokku', DOKKU_HOME])
    fs.chmodSync(path.dirname(AUTH_KEYS), 0o700)
    fs.chmodSync(AUTH_KEYS, 0o640)

    // 4. Optional: rebuild. This redeploys EVERY app to the swarm, so it only runs when asked for.
    if (rebuild) {
      info('Rebuilding all dokku apps')
      if (exec('dokku', ['ps:rebuild', '--all', '--parallel', '3']).status !== 0) { warn('dokku ps:rebuild failed'); problems++ }
    } else info('Apps were not rebuilt. To rebuild and redeploy all of them: dokku ps:rebuild --all (or restore --rebuild)')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  if (problems) die(`Restore finished with ${problems} problem(s); see the warnings above`)
  info('Restore completed')
}

module.exports = { restore, refuseIfInUse, mergeBans, stripBanned }
