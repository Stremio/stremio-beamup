# beamup-sync

Backs up the deployer's state, copies the backups to FTP, S3 and rsync remotes, and restores them.

It is a small Node.js program with no npm dependencies. It drives the system tools that do the real
work: `tar`/`xz`, `age`, `lftp`, `aws`, `rsync`, `flock` and `dokku`.

## Files

| File | What it holds |
|---|---|
| `beamup-sync.js` | The CLI: argument parsing, locking, and the `verify`, `push`, `list` and `pull` commands |
| `lib/config.js` | Defaults, the `sync.conf` parser and writer, and the `config` wizard |
| `lib/remotes.js` | The three remotes (`ftp`, `s3`, `rsync`), each with `push`, `list` and `pull` |
| `lib/backup.js` | What is backed up, archive creation, checksums, signatures, retention |
| `lib/restore.js` | The restore steps, including the ban list |
| `lib/sh.js` | Running commands, logging, prompts |
| `sync.conf.example` | Every config key with its default and a short explanation |
| `test/` | Unit tests and an end-to-end test in Docker |

Ansible (`ansible/playbooks/deployer_setup.yml`) installs `beamup-sync.js` and `lib/` under
`/usr/local/lib/beamup-sync/` and links `/usr/local/bin/beamup-sync` to it.

## Commands

All commands must run as root.

```bash
beamup-sync config                 # interactive wizard; writes /etc/beamup/sync.conf
beamup-sync config --show          # print the effective config, secrets masked
beamup-sync verify [--online]      # check config and tools; --online also contacts each remote
beamup-sync backup [-n NAME]
beamup-sync push [--force] [--all] [--ftp] [--s3] [--rsync]
beamup-sync list [--ftp] [--s3] [--rsync]
beamup-sync pull <archive-name|--latest> [--restore [--rebuild]] [--allow-unsigned] [--ftp] [--s3] [--rsync]
beamup-sync restore [archive-path] [--force] [--rebuild] [--allow-unsigned]
```

| Option | Meaning |
|---|---|
| `-v, --verbose` | Show the output of every tool on the terminal instead of writing it to the log |
| `-f, --force` | `push`: create a backup first. `restore`, `pull --restore`: overwrite a host that is in use |
| `-a, --all` | `push`: all local archives instead of only the newest |
| `-r, --restore` | `pull`: restore the downloaded archive straight away |
| `--latest` | `pull`: the newest timestamped backup found on the selected remotes |
| `--rebuild` | `restore`: also run `dokku ps:rebuild --all` (see [Restore](#restore)) |
| `--allow-unsigned` | `pull`, `restore`: accept an archive that has no signature although signing is on (see [Signing](#signing)) |
| `--ftp --s3 --rsync` | Use only these remotes. Default: the ones enabled in the config |

Each run writes a log to `LOG_DIR`. When a command fails, the last line tells you which log to read.

A typical scheduled job is `beamup-sync push --force`. Nothing in this repo schedules it yet.

## Config

Path: `/etc/beamup/sync.conf`. Create it with `beamup-sync config`, or copy
[`sync.conf.example`](sync.conf.example) to `creds/sync/sync.conf` and let Ansible install it.

The file uses shell-style `KEY="value"` lines, but it is **parsed, not executed**:

- Write a literal dollar sign as `\$`, or put the value in single quotes.
- `$OTHER_KEY` refers to a key set earlier in the file.
- `$(...)` and backticks are rejected.
- Booleans must be `true` or `false` (`yes`/`no`, `on`/`off`, `1`/`0` also work). Anything else is
  an error, so a typo cannot silently turn encryption or TLS verification off.

Config files written by the earlier bash version of this tool work unchanged.

## What is backed up

| Path | Notes |
|---|---|
| `/home/dokku` | App directories. `<app>/cache` is left out |
| `/home/dokku/.ssh/authorized_keys` | The only file taken from `/home/dokku/.ssh`. It holds every user's SSH key and cannot be rebuilt (only hashes of the GitHub user names are kept), so a backup fails if it is missing. The deployer's own keys next to it are re-created by provisioning and are not backed up |
| `/etc/ssh/ssh_host_*` | SSH host keys |
| `/etc/cron.daily`, `/etc/crontab` | Cron jobs |
| `/etc/beamup/ban_list.txt` | The ban list, when it exists |

Archives are named `beamup-backup-<YYYYMMDD_HHMMSS>.tar.xz`, or `.tar.xz.age` when
`BACKUP_ENCRYPTION_ENABLED="true"`. Each has a `.sha256` file next to it.

- Encryption uses `age` with the public half of `BACKUP_ENCRYPT_SSH_KEY`. The same private key
  decrypts on restore, so keep a copy of it somewhere other than the deployer.
- Turn encryption on for any remote you do not fully control: an archive contains the SSH host
  keys and every app's environment.
- With `BACKUP_SIGNING_ENABLED="true"` there is also a `.sha256.sig` file (see [Signing](#signing)).
- An encrypted archive is never written to disk in plaintext.
- A failed backup leaves nothing behind.
- Local archives and logs older than `RETENTION_DAYS` are deleted after each backup. Remote copies
  are never deleted.
- Archive, download and log directories are only readable by root.

The registry (`/var/lib/registry`) is not backed up: it holds every addon's image, too much for
these archives. After losing the deployer, the swarm nodes push the images they run back into it
(see [Rebuilding a lost deployer](#rebuilding-a-lost-deployer)).

## Signing

A restore installs files as root, so it must only accept archives this deployer made. Encryption
does not ensure that (anyone with the public key can encrypt), and neither does the checksum
(whoever can replace the archive can replace its checksum).

With `BACKUP_SIGNING_ENABLED="true"`:

- `backup` signs each archive with `BACKUP_SIGN_SSH_KEY`, using OpenSSH file signatures
  (`ssh-keygen -Y sign`). No extra tool or key is needed; by default it is the same key that
  encrypts.
- `pull` and `restore` refuse an archive unless its signature was made with that key. The check
  runs before anything is decrypted or unpacked.
- The signature covers the `.sha256` file, which holds the archive's digest and its name. So a
  genuine old archive that someone renamed to look like the newest one is refused too.
- Archives made before signing was switched on have no signature. `--allow-unsigned` accepts
  them, with a warning. It never accepts an archive whose signature is present but wrong.

The key must be an SSH private key without a passphrase. Keep a copy outside the deployer: a new
deployer needs it to verify (and decrypt) the backups of the old one.

Signing protects against a tampered remote or connection. It does not help if the deployer itself
or the key is compromised, and it does not stop someone from deleting backups on a remote.

You can check a signature by hand:

```bash
echo "beamup-sync $(ssh-keygen -y -f /etc/beamup/keys/sync)" > /tmp/signers
ssh-keygen -Y verify -f /tmp/signers -I beamup-sync -n beamup-backup \
    -s ARCHIVE.sha256.sig < ARCHIVE.sha256
```

## Restore

A restore only goes ahead on an **empty host**: no Dokku apps and no user keys in
`authorized_keys`. On a host that is in use it stops with an error before changing or downloading
anything. Pass `--force` to overwrite such a host on purpose.

`beamup-sync restore` (or `pull --restore`) then does this, in order:

1. Verifies the signature (when signing is on) and the checksum, then extracts the archive into a
   staging directory under `BEAMUP_BASE`.
2. Creates Dokku apps that exist in the archive but not on the host.
3. Copies `/home/dokku` into place, except the top-level `.ssh`.
4. Restores the ban list and `authorized_keys` (see below).
5. Restores the SSH host keys and restarts sshd.
6. Restores `/etc/cron.daily` and `/etc/crontab`.
7. Fixes ownership and permissions under `/home/dokku`.

It does **not** rebuild the apps unless you pass `--rebuild`. A rebuild runs
`dokku ps:rebuild --all`, which builds every app again and redeploys it to the swarm. After losing
only the deployer, the apps are still running on the swarm and don't need a rebuild, but the
registry was on the deployer and starts empty: the swarm nodes push the images back (step 4 below).

### Rebuilding a lost deployer

Provisioning never restores anything by itself. Someone runs the restore and picks the archive,
because a valid signature only proves that a backup is yours, not that it is good, and because a
copied `creds/sync/` would otherwise pull production data into another environment.

1. Check that `creds/sync/` holds this environment's `sync.conf` and key, then provision the
   deployer. Ansible installs both on it.
2. If only the deployer was rebuilt and the swarm kept running (`terraform apply -replace=...`),
   fix up what provisioning does not handle on a re-run:
   - `ansible_beamup_users` and `ansible_configure_ssh` connect as root to every host, and the
     swarm nodes refuse root after their first provisioning. Run those steps by hand with
     `--limit deployer`, then `terraform untaint` the resource and apply again.
   - The swarm nodes' `/etc/hosts` gets the new deployer address appended after the old one;
     delete the old line.

   A replaced deployer makes Terraform run `null_resource.deployer_registry_tunnels` again: it starts
   the registry and one tunnel per swarm node, and puts the deployer's sync key on the swarm nodes in
   place of the old one.
3. On the new deployer, as root:
   ```bash
   beamup-sync verify --online
   beamup-sync list                       # pick the newest archive taken before the incident
   beamup-sync pull <archive-name> --restore
   ```
   Add `--rebuild` only if the swarm was lost too.
4. If the swarm kept running, put the addons' images back into the empty registry. Until then every
   sync refuses to deploy, so no addon is taken down: a `git push` builds the app but does not
   deploy it, and the push output says why. On every swarm node, as root:
   ```bash
   beamup-registry-reseed      # pushes the image of each addon running on this node
   ```
   It skips addons that are already in the registry, so running it twice is harmless. An addon that
   was not running anywhere has no image to push; the sync then counts it as removed, and its next
   `git push` brings it back.
5. On swarm-0, as `beamup`, run `/home/beamup/beamup-sync-swarm.sh`. It must finish without
   refusing.
6. Check that `dokku apps:list` shows the apps and that a user can deploy. The restore puts the
   old SSH host keys back, so clients that knew the old deployer connect without a warning.

### Ban list

Restoring an older `authorized_keys` would give banned users their keys back, so the ban list is
restored together with it:

- The restored list is the union of the list on the host and the list in the archive. A restore
  never un-bans anyone.
- Keys of banned users are dropped from the restored `authorized_keys`, the same way
  `beamup-ban-user` removes them.
- `/etc/beamup` is set to mode 755 and the list to 644, because `beamup-entry` reads it as the
  `dokku` user.

## Remotes

- **Failures.** `push` tries every selected remote and exits non-zero if any of them failed.
  `pull` tries the selected remotes in order (ftp, s3, rsync) until one delivers an archive that
  passes verification. The reason for each failure is printed next to the remote's name.
- **File names.** Only names made of letters, digits, `.`, `_` and `-` are accepted. Anything else
  in a remote listing is ignored.
- **FTP.** `FTP_VERIFY_TLS="true"` requires TLS and verifies the certificate.
  `"false"` uses TLS only if the server offers it and accepts any certificate.
  `FTP_REMOTE_PATH` is created on the first push; until then `verify --online` and `list` report it
  as empty. A directory that exists but cannot be read is still an error.
- **S3.** With `S3_AUTO_CREATE_BUCKET="true"` the bucket is created on the first push; until then
  `verify --online` and `list` report it as empty.
- **rsync.** `RSYNC_MODE="ssh"` uses `user@host:path`, trying `RSYNC_SSH_KEY` first and then
  `RSYNC_PASSWORD` (needs `sshpass`, which Ansible does not install). Unknown SSH hosts are
  accepted on first contact. `RSYNC_MODE="daemon"` uses `rsync://user@host:port/module/path`.

## Known limits

- Without signing, the `.sha256` file only detects a damaged download, not a forged archive:
  whoever can write to a remote can replace both files. Turn signing on.
- `/etc/cron.daily` and the SSH host keys are restored as they were on the old host.

## Tests

```bash
node --test scripts/beamup-sync/test/unit.test.js   # fast, no root or network needed
scripts/beamup-sync/test/integration.sh             # end to end, needs Docker
```

The end-to-end test builds a fake deployer in a container and runs the real tool against real
FTPS, S3-compatible, rsync-daemon and SSH servers. Dokku and `systemctl` are stand-ins that record
how they were called.
