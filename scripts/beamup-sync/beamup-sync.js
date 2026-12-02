#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { parseArgs } = require('node:util')
const sh = require('./lib/sh')
const { die, info, warn, ok, has, Fail } = sh
const { loadConfig, enabledRemotes, runWizard, masked, on, REMOTE_NAMES } = require('./lib/config')
const { remote, latest, isArchive } = require('./lib/remotes')
const { backup, localArchives, verifyArchive, publicKey, sidecars } = require('./lib/backup')
const { restore, refuseIfInUse } = require('./lib/restore')

const USAGE = `Usage: beamup-sync <command> [options]

Commands:
  config                Create/update the config file interactively (--show prints it, secrets masked)
  verify                Validate config + dependencies (--online also contacts each remote)
  backup                Create local backup archive
  push                  Push local archive(s) to remote(s)
  pull <name|--latest>  Pull archive from remote(s)
  list                  List remote archives
  restore [archive]     Restore local archive (latest if omitted); only onto an empty host unless --force

Common options:
  -v, --verbose         Verbose output
  -h, --help            Show this help

Remote selection options (push/pull/list):
  --ftp --s3 --rsync

Other options:
  -n, --name NAME       backup: archive name (without extension)
  -f, --force           push: run backup first
                        restore, pull --restore: overwrite a host that already has apps or users
  -a, --all             push all local archives (default latest only)
  -r, --restore         pull, then restore what was downloaded
  --latest              pull the newest backup found on the selected remotes
  --rebuild             restore: also run "dokku ps:rebuild --all" (redeploys every app)
  --allow-unsigned      pull/restore: accept an archive without a signature although signing is on`

const flag = short => ({ type: 'boolean', ...(short && { short }) })
const OPTIONS = {
  verbose: flag('v'), help: flag('h'), force: flag('f'), all: flag('a'), restore: flag('r'),
  latest: flag(), rebuild: flag(), 'allow-unsigned': flag(), online: flag(), show: flag(), ftp: flag(), s3: flag(), rsync: flag(),
  name: { type: 'string', short: 'n' },
}
const LOCKED = ['backup', 'push', 'pull', 'restore'] // commands that change state run one at a time

function selectedRemotes(c, o) {
  const picked = REMOTE_NAMES.filter(r => o[r])
  const list = picked.length ? picked : enabledRemotes(c)
  return list.length ? list : die('No remotes selected')
}

// Downloads `name` with its checksum (and signature) from one remote into DOWNLOAD_DIR.
// The archive is verified before it is kept; nothing is left behind on failure.
function download(c, remoteName, name, allowUnsigned) {
  const tmp = fs.mkdtempSync(path.join(sh.privateDir(c.DOWNLOAD_DIR), '.pull-'))
  try {
    const r = remote(remoteName, c)
    const [sum, sig] = sidecars(name)
    r.pull([name, sum], tmp)
    // An unsigned archive has no signature to fetch; verifyArchive decides whether that is acceptable.
    if (on(c.BACKUP_SIGNING_ENABLED)) ok(() => r.pull([sig], tmp))
    verifyArchive(c, path.join(tmp, name), { allowUnsigned })
    for (const f of [name, sum, sig]) {
      fs.rmSync(path.join(c.DOWNLOAD_DIR, f), { force: true })
      if (fs.existsSync(path.join(tmp, f))) fs.renameSync(path.join(tmp, f), path.join(c.DOWNLOAD_DIR, f))
    }
    return path.join(c.DOWNLOAD_DIR, name)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

const commands = {
  config(c, o) {
    if (!o.show) return runWizard()
    console.log(Object.entries(masked(c)).map(([k, v]) => `${k}="${v}"`).join('\n'))
  },

  verify(c, o) {
    const errors = []
    for (const t of ['tar', 'xz', 'rsync', 'flock']) has(t) || errors.push(`${t} missing`)
    if (on(c.BACKUP_ENCRYPTION_ENABLED)) {
      for (const t of ['age', 'ssh-keygen']) has(t) || errors.push(`${t} missing but BACKUP_ENCRYPTION_ENABLED=true`)
      if (!fs.existsSync(c.BACKUP_ENCRYPT_SSH_KEY)) errors.push(`BACKUP_ENCRYPT_SSH_KEY not found: ${c.BACKUP_ENCRYPT_SSH_KEY}`)
      else if (sh.exec('ssh-keygen', ['-y', '-f', c.BACKUP_ENCRYPT_SSH_KEY], { capture: true }).status !== 0) {
        errors.push(`BACKUP_ENCRYPT_SSH_KEY must be an SSH private key without passphrase: ${c.BACKUP_ENCRYPT_SSH_KEY}`)
      }
    }
    if (on(c.BACKUP_SIGNING_ENABLED)) {
      has('ssh-keygen') || errors.push('ssh-keygen missing but BACKUP_SIGNING_ENABLED=true')
      ok(() => publicKey(c, 'BACKUP_SIGN_SSH_KEY')) || errors.push(`BACKUP_SIGN_SSH_KEY must be an SSH private key without passphrase: ${c.BACKUP_SIGN_SSH_KEY}`)
    }
    for (const name of enabledRemotes(c)) {
      const r = remote(name, c)
      r.needs.forEach(t => has(t) || errors.push(`${t} missing for ${name}`))
      const problems = r.check().filter(Boolean)
      errors.push(...problems)
      if (o.online && !problems.length) ok(() => info(`[${name}] reachable, ${r.list().length} archive(s)`), why => errors.push(`[${name}] could not be listed: ${why}`))
    }
    errors.forEach(e => sh.log('ERROR', e))
    if (errors.length) die('Verification failed')
    info('Verification passed')
  },

  backup: (c, o) => { backup(c, o.name) },

  push(c, o) {
    const remotes = selectedRemotes(c, o)
    if (o.force) { info('Creating fresh backup before push'); backup(c) }
    const archives = o.all ? localArchives(c) : localArchives(c).slice(0, 1)
    if (!archives.length) die('No local archives to push')
    // Every remote is tried for every archive; one dead remote does not stop the others.
    const failed = []
    for (const a of archives) {
      info(`Pushing ${path.basename(a)}`)
      const [sum, sig] = sidecars(a)
      const signed = fs.existsSync(sig)
      if (on(c.BACKUP_SIGNING_ENABLED) && !signed) warn('  this archive has no signature; restoring it will need --allow-unsigned')
      for (const name of remotes) {
        const pushed = ok(() => {
          if (!fs.existsSync(sum)) die(`Missing checksum for ${a}`)
          remote(name, c).push([a, sum, ...(signed ? [sig] : [])])
        }, why => warn(`  [${name}] failed: ${why}`))
        if (pushed) info(`  [${name}] ok`)
        else failed.push(`${name}:${path.basename(a)}`)
      }
    }
    info(`Push summary: ok=${archives.length * remotes.length - failed.length} failed=${failed.length}`)
    if (failed.length) die(`Push failed for: ${failed.join(', ')}`)
  },

  list(c, o) {
    let failures = 0
    for (const name of selectedRemotes(c, o)) {
      console.log(`\n=== ${name} ===`)
      if (!ok(() => console.log(remote(name, c).list().join('\n')), why => warn(`List failed on remote ${name}: ${why}`))) failures++
    }
    if (failures) die(`${failures} remote(s) could not be listed`)
  },

  pull(c, o, [wanted]) {
    if (!o.latest && !wanted) die('Provide archive name or --latest')
    if (o.restore) refuseIfInUse(o.force) // before downloading anything
    let remotes = selectedRemotes(c, o)
    let name = wanted && path.basename(wanted)
    if (o.latest) {
      // Newest archive across all selected remotes, then only the remotes that actually hold it.
      const listings = remotes.map(r => { let l = []; ok(() => { l = remote(r, c).list() }, why => warn(`List failed on remote ${r}: ${why}`)); return l })
      name = latest(listings.flat()) ?? die('No timestamped backup found on the selected remotes')
      remotes = remotes.filter((r, i) => listings[i].includes(name))
    } else if (!isArchive(name)) die(`Not a valid archive name: ${name}`)

    let file
    for (const r of remotes) {
      info(`Pulling ${name} from ${r}`)
      if (ok(() => { file = download(c, r, name, o['allow-unsigned']) }, why => warn(`  [${r}] failed: ${why}`))) break
    }
    if (!file) die('Pull failed on all selected remotes')
    info(`Downloaded: ${file}`)
    if (o.restore) restore(c, file, { force: o.force, rebuild: o.rebuild, allowUnsigned: o['allow-unsigned'] })
  },

  restore: (c, o, [archive]) => restore(c, archive, { force: o.force, rebuild: o.rebuild, allowUnsigned: o['allow-unsigned'] }),
}

function main() {
  const { values: o, positionals: [cmd, ...rest] } = parseArgs({ options: OPTIONS, allowPositionals: true })
  if (o.help || !cmd) return console.log(USAGE)
  if (!commands[cmd]) { console.error(USAGE); die(`Unknown command: ${cmd}`) }
  if (process.getuid() !== 0) die('This command must run as root')
  process.umask(0o077) // archives, downloads and logs contain host keys and app secrets

  if (cmd === 'config' && !o.show) return commands.config(null, o)
  const c = loadConfig()
  if (!['backup', 'restore'].includes(cmd) && !c.CONFIG_EXISTS) die(`Config not found: ${c.CONFIG_FILE} (run: beamup-sync config)`)

  // One lock for every state-changing command: re-run ourselves under flock(1) and hand over the exit status.
  if (LOCKED.includes(cmd) && !process.env.BEAMUP_SYNC_LOCKED) {
    fs.mkdirSync(path.dirname(c.LOCK_FILE), { recursive: true })
    const r = spawnSync('flock', ['-n', '-E', '75', c.LOCK_FILE, process.execPath, ...process.argv.slice(1)],
      { stdio: 'inherit', env: { ...process.env, BEAMUP_SYNC_LOCKED: '1' } })
    if (r.error) die(`flock: ${r.error.message}`)
    if (r.status === 75) die('Another beamup-sync process is already running')
    process.exit(r.status ?? 1)
  }

  sh.state.verbose = !!o.verbose
  if (cmd !== 'config') sh.initLog(c.LOG_DIR, cmd)
  commands[cmd](c, o, rest)
}

try { main() } catch (e) {
  if (!(e instanceof Fail) && !String(e.code).startsWith('ERR_PARSE_ARGS')) throw e
  sh.log('ERROR', e.message)
  if (sh.state.logFile && !sh.state.verbose) console.error(`Details: ${sh.state.logFile}`)
  process.exit(1)
}
