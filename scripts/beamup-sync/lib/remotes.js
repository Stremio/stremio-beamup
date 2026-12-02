'use strict'
// One object per remote: { needs, check(), push(files), list(), pull(names, destDir) }.
// Each shells out to one tool (lftp / aws / rsync). A failure throws Fail; callers decide what to do next.
const fs = require('node:fs')
const path = require('node:path')
const { exec, run, ok, die, warn, Fail } = require('./sh')
const { on } = require('./config')

// Archive names are restricted to a safe alphabet. Names read from a remote listing that do not match are
// ignored, so a hostile file name can never reach a command line or a local path.
const ARCHIVE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.xz(\.age)?$/
// Only names carrying a timestamp can be "the latest": they sort chronologically.
const STAMPED = /^beamup-backup-\d{8}_\d{6}\.tar\.xz(\.age)?$/
const isArchive = name => ARCHIVE.test(name)
const latest = list => list.filter(n => STAMPED.test(n)).sort().pop()

// Works for `lftp cls -1`, `aws s3 ls` and `rsync --list-only`: last column, basename, archives only, sorted.
const names = text => [...new Set(text.split('\n')
  .map(line => line.trim().split(/\s+/).pop().split('/').pop())
  .filter(isArchive))].sort()

function ftp(c) {
  const q = s => `"${String(s).replace(/["\\]/g, '\\$&')}"` // lftp quoting
  const dir = c.FTP_REMOTE_PATH
  // FTP_VERIFY_TLS=true fails closed: TLS is required, so a server (or attacker) refusing it cannot
  // downgrade the session to cleartext. false keeps "TLS if offered, any certificate".
  const tls = on(c.FTP_VERIFY_TLS)
    ? ['set ftp:ssl-force yes', 'set ftp:ssl-protect-data yes', 'set ssl:verify-certificate yes']
    : ['set ftp:ssl-allow yes', 'set ssl:verify-certificate no']
  const lftp = (cmds, capture) => run('lftp', [
    '--env-password', ...(c.FTP_USER ? ['-u', c.FTP_USER] : []), '-p', c.FTP_PORT,
    '-e', [
      'set cmd:fail-exit yes', // any failed command fails the run (lftp otherwise reports only the last one)
      'set net:max-retries 2', 'set net:timeout 20', 'set net:reconnect-interval-base 5', // give up in under a minute
      ...tls, ...cmds, 'bye',
    ].join('; '),
    c.FTP_HOST,
  ], { env: { LFTP_PASSWORD: c.FTP_PASSWORD }, capture })
  // Servers answer 550 both for a missing directory and an unreadable one, so look in the parent instead:
  // the directory is "not created yet" (push runs mkdir -p) only if the parent can be listed and does not
  // contain it. A parent that cannot be listed may itself be missing, so walk up. A login or network
  // failure fails every listing and ends at the top, which is not "missing".
  const notCreatedYet = d => {
    const parent = path.posix.dirname(d)
    if (parent === d) return false
    let listing = ''
    if (!ok(() => { listing = lftp([`cls -1 -a ${q(`${parent}/`)}`], true) })) return notCreatedYet(parent)
    const name = path.posix.basename(d)
    return !listing.split('\n').some(line => line.trim().replace(/\/+$/, '').split('/').pop() === name)
  }
  return {
    needs: ['lftp'],
    check: () => [!c.FTP_HOST && 'FTP_HOST missing', !/^\d+$/.test(c.FTP_PORT) && 'FTP_PORT must be numeric'],
    push: files => lftp([`mkdir -p -f ${q(dir)}`, ...files.map(f => `put -O ${q(dir)} ${q(f)}`)]),
    list: () => {
      try { return names(lftp([`cls -1 ${q(`${dir}/`)}`], true)) } catch (e) {
        if (e instanceof Fail && notCreatedYet(dir.replace(/(.)\/+$/, '$1'))) return []
        throw e
      }
    },
    pull: (files, dest) => lftp(files.map(n => `get -O ${q(dest)} ${q(`${dir}/${n}`)}`)),
  }
}

function s3(c) {
  const args = rest => [
    '--region', c.S3_REGION,
    ...(c.S3_ENDPOINT_URL ? ['--endpoint-url', c.S3_ENDPOINT_URL] : []),
    ...(on(c.S3_VERIFY_SSL) ? [] : ['--no-verify-ssl']),
    ...rest,
  ]
  const env = { AWS_ACCESS_KEY_ID: c.S3_ACCESS_KEY, AWS_SECRET_ACCESS_KEY: c.S3_SECRET_KEY }
  const aws = (rest, capture) => run('aws', args(rest), { env, capture })
  const bucketExists = () => ok(() => aws(['s3api', 'head-bucket', '--bucket', c.S3_BUCKET]))
  const prefix = c.S3_PREFIX && !c.S3_PREFIX.endsWith('/') ? `${c.S3_PREFIX}/` : c.S3_PREFIX
  const url = name => `s3://${c.S3_BUCKET}/${prefix}${name}`
  const cp = (from, to) => aws(['s3', 'cp', '--only-show-errors', from, to])
  const ensureBucket = () => {
    if (bucketExists()) return
    if (!on(c.S3_AUTO_CREATE_BUCKET)) die(`S3 bucket is missing or unreachable: ${c.S3_BUCKET}`)
    warn(`S3 bucket not found: ${c.S3_BUCKET}. Creating it...`)
    aws(['s3api', 'create-bucket', '--bucket', c.S3_BUCKET, ...(c.S3_REGION === 'us-east-1' ? []
      : ['--create-bucket-configuration', `LocationConstraint=${c.S3_REGION}`])])
  }
  return {
    needs: ['aws'],
    check: () => ['S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'].map(k => !c[k] && `${k} missing`),
    push: files => { ensureBucket(); files.forEach(f => cp(f, url(path.basename(f)))) },
    list: () => {
      // `aws s3 ls` exits 1 for an empty prefix; real errors (auth, network) use other codes.
      const r = exec('aws', args(['s3', 'ls', url('')]), { env, capture: true })
      if (r.status <= 1) return names(r.stdout)
      // A bucket that push will create is simply empty: the endpoint and credentials work, only the bucket is missing.
      const notCreatedYet = on(c.S3_AUTO_CREATE_BUCKET) && ok(() => aws(['s3api', 'list-buckets'], true)) && !bucketExists()
      return notCreatedYet ? [] : die(`aws failed (exit ${r.status})`)
    },
    pull: (files, dest) => files.forEach(n => cp(url(n), path.join(dest, n))),
  }
}

function rsync(c) {
  const daemon = c.RSYNC_MODE === 'daemon'
  const port = c.RSYNC_PORT || (daemon ? '873' : '22')
  const user = c.RSYNC_USER ? `${c.RSYNC_USER}@` : ''
  const modulePath = c.RSYNC_REMOTE_PATH.replace(/^\/+/, '')
  // The two modes differ only in how the remote is spelled and how credentials are passed.
  const base = daemon ? `rsync://${user}${c.RSYNC_HOST}:${port}/${modulePath}/` : `${user}${c.RSYNC_HOST}:${c.RSYNC_REMOTE_PATH}/`
  const key = !daemon && c.RSYNC_SSH_KEY && fs.existsSync(c.RSYNC_SSH_KEY) ? c.RSYNC_SSH_KEY : ''
  const password = c.RSYNC_PASSWORD
  const ssh = `ssh -p ${port} -o StrictHostKeyChecking=accept-new`

  // Ways to authenticate, tried in order. ssh mode: key first, then password (sshpass).
  const attempts = daemon
    ? [{ cmd: 'rsync', pre: ['--contimeout=20'], env: password ? { RSYNC_PASSWORD: password } : {} }]
    : [
        key && { cmd: 'rsync', pre: ['-e', `${ssh} -o BatchMode=yes -i ${key}`] },
        password && { cmd: 'sshpass', pre: ['-e', 'rsync', '-e', `${ssh} -o PreferredAuthentications=password -o PubkeyAuthentication=no`], env: { SSHPASS: password } },
      ].filter(Boolean)
  if (!attempts.length) attempts.push({ cmd: 'rsync', pre: ['-e', `${ssh} -o BatchMode=yes`] })

  const rs = (args, capture) => {
    let failure
    for (const a of attempts) {
      try { return run(a.cmd, [...a.pre, '--timeout=120', ...args], { env: a.env, capture }) } catch (e) {
        if (!(e instanceof Fail)) throw e
        failure = e
      }
    }
    throw failure
  }
  return {
    needs: ['rsync', ...(!daemon && password ? ['sshpass'] : [])],
    check: () => [
      !c.RSYNC_HOST && 'RSYNC_HOST missing',
      !/^\d+$/.test(port) && 'RSYNC_PORT must be numeric',
      daemon && !modulePath && 'RSYNC_REMOTE_PATH (module[/path]) missing for daemon mode',
      !daemon && !c.RSYNC_USER && 'RSYNC_USER missing for ssh mode',
      !daemon && !key && !password && 'rsync ssh mode has no valid auth: set RSYNC_PASSWORD or a valid RSYNC_SSH_KEY',
    ],
    push: files => rs(['-a', ...files, base]),
    list: () => names(rs(['--list-only', base], true)),
    pull: (files, dest) => rs(['-a', ...files.map(n => base + n), `${dest}/`]),
  }
}

const REMOTES = { ftp, s3, rsync }
const remote = (name, c) => (REMOTES[name] ?? (() => die(`Unknown remote: ${name}`)))(c)

module.exports = { remote, names, latest, isArchive, ARCHIVE, STAMPED }
