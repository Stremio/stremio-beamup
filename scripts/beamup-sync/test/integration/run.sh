#!/usr/bin/env bash
# Runs inside the test container (see ../integration.sh). Exits non-zero if any check fails.
set -uo pipefail
bash /src/test/integration/setup.sh || { echo "SETUP FAILED"; exit 1; }

B=beamup-sync
A=/var/backups/beamup/archives
D=/var/backups/beamup/downloads
KEY=/etc/beamup/keys/sync
CONF=/etc/beamup/sync.conf
LOGS=/var/log/beamup-sync
cp "$CONF" /tmp/conf.orig

pass=0; fail=0
check() {
    if eval "$2" >/tmp/check.out 2>&1; then echo "PASS  $1"; pass=$((pass + 1))
    else echo "FAIL  $1"; sed 's/^/      | /' /tmp/check.out | tail -12; fail=$((fail + 1)); fi
}
note() { echo; echo "---- $*"; }
# conf KEY VALUE: set one key in sync.conf.  reset_conf: back to the starting config.
conf() {
    node -e 'const fs = require("fs"); const [f, k, v] = process.argv.slice(1)
      const line = k + "=" + JSON.stringify(v).replace(/\$/g, "\\$")
      fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(new RegExp("^" + k + "=.*$", "m"), () => line))' "$CONF" "$1" "$2"
}
reset_conf() { cp /tmp/conf.orig "$CONF"; }
members() { age -d -i "$KEY" "$1" | tar -tJ; }
newest() { ls -t "$A" | grep -E '\.tar\.xz(\.age)?$' | sed -n 1p; }

note "unit tests (Node $(node --version))"
check "node --test" "node --test /src/test/unit.test.js"

note "config + verify"
check "verify" "$B verify"
check "verify --online reaches ftp, s3 (bucket not created yet) and the rsync daemon" "$B verify --online && [ \$(grep -c reachable /tmp/check.out) = 3 ]"
check "config --show masks secrets" "$B config --show | grep -q 'FTP_PASSWORD=\"\*\*\*\"' && ! $B config --show | grep -E 'ftp-pw|testsecret123|rsync.pw'"
check "a typo in a boolean is an error, not 'false'" "conf BACKUP_ENCRYPTION_ENABLED enabled; ! $B verify && grep -q 'not a boolean' /tmp/check.out"
reset_conf
# push creates the ftp directory (mkdir -p), so a missing one only means "no archives yet".
conf FTP_REMOTE_PATH /home/ftpuser/fresh/nested
check "verify --online: an ftp directory that does not exist yet is reachable with 0 archives" "$B verify --online --ftp && grep -q '\[ftp\] reachable, 0 archive' /tmp/check.out"
mkdir -p /home/ftpuser/locked && chmod 000 /home/ftpuser/locked
conf FTP_REMOTE_PATH /home/ftpuser/locked
check "verify --online: an ftp directory that exists but cannot be read still fails" "! $B verify --online --ftp && grep -q '\[ftp\] could not be listed' /tmp/check.out"
rmdir /home/ftpuser/locked
reset_conf
conf FTP_PASSWORD wrong
check "verify --online: a wrong ftp password still fails" "! $B verify --online --ftp && grep -q '\[ftp\] could not be listed' /tmp/check.out"
reset_conf

note "backup"
check "backup" "$B backup"
NAME=$(newest); ARCH="$A/$NAME"; echo "      archive: $NAME"
members "$ARCH" > /tmp/members 2>/dev/null
check "archive contains the ban list" "grep -qx etc/beamup/ban_list.txt /tmp/members"
check "archive contains authorized_keys, crontab, cron.daily, host keys" "grep -qx home/dokku/.ssh/authorized_keys /tmp/members && grep -qx etc/crontab /tmp/members && grep -qx etc/cron.daily/beamup-test /tmp/members && grep -q '^etc/ssh/ssh_host_.*_key$' /tmp/members"
check "from /home/dokku/.ssh the archive holds authorized_keys and nothing else" "[ \"\$(grep '^home/dokku/.ssh/.' /tmp/members)\" = home/dokku/.ssh/authorized_keys ]"
check "archive leaves out <app>/cache but keeps nested dirs named cache or .ssh" "! grep -q 'app-one/cache' /tmp/members && grep -qx home/dokku/app-one/src/cache/keep /tmp/members && grep -qx home/dokku/app-one/.ssh/known_hosts /tmp/members"
check "nothing but the encrypted archive and its checksum on disk" "[ \"\$(ls $A | sort | tr '\n' ' ')\" = '$NAME $NAME.sha256 ' ]"
check "archive dir is 700, archive is 600, log dir is 700" "[ \$(stat -c %a $A) = 700 ] && [ \$(stat -c %a $ARCH) = 600 ] && [ \$(stat -c %a $LOGS) = 700 ]"
check ".sha256 is compatible with sha256sum -c" "(cd $A && sha256sum -c $NAME.sha256)"
check "backup --name with unsafe characters is refused" "! $B backup -n 'x;y' && grep -q 'Invalid archive name' /tmp/check.out"

note "push / list / pull"
check "push to ftp, s3 and rsync" "$B push && grep -q 'ok=3 failed=0' /tmp/check.out"
check "verify --online sees one archive on each remote" "$B verify --online && [ \$(grep -c 'reachable, 1 archive' /tmp/check.out) = 3 ]"
check "the archive and checksum are on every remote" "[ -f /home/ftpuser/backups/$NAME.sha256 ] && [ -f /srv/rsync/beamup/$NAME ] && [ \$($B list | grep -c $NAME) = 3 ]"
check "no secret appears in any log" "! grep -rE 'ftp-pw|testsecret123|rsync.pw' $LOGS"
check "lock: a second run is refused while one holds the lock" "( flock -n 9; ! $B backup ) 9>/var/lock/beamup-sync.lock && grep -q 'already running' /tmp/check.out"
for r in rsync ftp s3; do
    rm -rf "$D"
    check "pull --latest --$r -v downloads and verifies" "$B pull --latest --$r -v && [ -f $D/$NAME ] && [ -f $D/$NAME.sha256 ]"
done
check "pull by name" "rm -rf $D; $B pull $NAME --s3 && [ -f $D/$NAME ]"

note "hostile and custom names on a remote"
# If the name reached lftp unquoted, "!touch pwned" would run locally, in the current directory.
cd /tmp
touch '/home/ftpuser/backups/zz;!touch pwned;.tar.xz' /srv/rsync/beamup/beamup-backup-pre-migration.tar.xz
check "ftp listing hides the hostile name" "$B list --ftp && ! grep -q zz /tmp/check.out"
check "pull --latest --ftp ignores it and runs nothing" "rm -rf $D; $B pull --latest --ftp && [ -f $D/$NAME ] && [ ! -e /tmp/pwned ]"
check "asking for the hostile name is refused" "! $B pull 'zz;!touch pwned;.tar.xz' --ftp && grep -q 'Not a valid archive name' /tmp/check.out && [ ! -e /tmp/pwned ]"
check "a custom-named archive does not shadow the newest backup" "rm -rf $D; $B pull --latest --rsync && [ -f $D/$NAME ]"
rm -f /home/ftpuser/backups/zz* /srv/rsync/beamup/beamup-backup-pre-migration.tar.xz

note "failure handling"
conf RSYNC_PASSWORD wrong
check "push: one failing remote -> non-zero exit, the others still get the archive" "! $B push && grep -q '\[ftp\] ok' /tmp/check.out && grep -q '\[s3\] ok' /tmp/check.out && grep -q '\[rsync\] failed' /tmp/check.out"
reset_conf
conf FTP_PORT 2121
start=$(date +%s)
check "pull: unreachable ftp falls back to s3" "rm -rf $D; $B pull $NAME && grep -q '\[ftp\] failed' /tmp/check.out && [ -f $D/$NAME ]"
echo "      (took $(($(date +%s) - start))s)"
reset_conf
echo corrupt >> "/home/ftpuser/backups/$NAME"
check "pull: corrupt copy on ftp is rejected, s3 copy is used" "rm -rf $D; $B pull $NAME && grep -q '\[ftp\] failed: Checksum mismatch' /tmp/check.out && (cd $D && sha256sum -c $NAME.sha256)"
check "pull: corrupt copy alone fails and leaves nothing behind" "rm -rf $D; ! $B pull $NAME --ftp && [ -z \"\$(ls -A $D)\" ]"
$B push --ftp >/dev/null 2>&1   # put the good copy back

# A tar wrapper that can force the exit status of archive creation.
printf '#!/bin/sh\n/usr/bin/tar "$@"; s=$?\ncase " $* " in *" -cJf "*) exit "${FAKE_TAR_EXIT:-$s}" ;; esac\nexit $s\n' > /usr/local/sbin/tar
chmod +x /usr/local/sbin/tar
before=$(ls "$A" | wc -l)
check "backup: tar exit 1 (file changed while reading) is a warning" "sleep 1; FAKE_TAR_EXIT=1 $B backup && grep -q 'changed while being read' /tmp/check.out && [ \$(ls $A | wc -l) = $((before + 2)) ]"
check "backup: tar exit 2 fails and leaves no partial archive" "sleep 1; ! FAKE_TAR_EXIT=2 $B backup && [ \$(ls $A | wc -l) = $((before + 2)) ]"
rm /usr/local/sbin/tar
conf BACKUP_ENCRYPT_SSH_KEY /etc/beamup/keys/locked
check "backup: unusable encryption key fails before anything is written" "! $B backup && [ \$(ls $A | wc -l) = $((before + 2)) ] && ! $B verify"
reset_conf

note "disaster: restore from a remote onto a wiped box"
rm -rf /home/dokku/app-one /home/dokku/app-two /tmp/fake/apps/* /tmp/fake/calls "$A" /etc/crontab /etc/cron.daily/beamup-test
echo dddddddddddd > /etc/beamup/ban_list.txt        # a ban made on the new box before the restore
chmod 700 /etc/beamup                                # the state Ansible could leave behind
# A newly provisioned deployer: no apps, and only the control key in authorized_keys.
echo 'command="beamup-entry $SSH_ORIGINAL_COMMAND",restrict ssh-rsa AAAAcontrol Control Key' > /home/dokku/.ssh/authorized_keys
echo freshly-provisioned-key > /home/dokku/.ssh/id_ed25519_sync   # what Ansible installs on a new deployer
cp /etc/ssh/ssh_host_ed25519_key.pub /tmp/hostkey.before
ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key <<< y >/dev/null
mkdir -p /var/backups/beamup/restore-stale
check "pull --latest --restore needs no --force on an empty host" "rm -rf $D; $B pull --latest --restore --rsync && grep -q 'Restore completed' /tmp/check.out"
check "apps created through dokku, hidden dirs ignored" "grep -q 'apps:create app-one' /tmp/fake/calls && grep -q 'apps:create app-two' /tmp/fake/calls && ! grep -q 'apps:create \.' /tmp/fake/calls"
check "app data restored and owned by dokku" "[ \"\$(cat /home/dokku/app-one/ENV)\" = data1 ] && [ \"\$(stat -c %U /home/dokku/app-two/ENV)\" = dokku ]"
check "authorized_keys restored, mode 640" "grep -q aaaaaaaaaaaa /home/dokku/.ssh/authorized_keys && [ \$(stat -c %a /home/dokku/.ssh/authorized_keys) = 640 ]"
check "ban list is the union of the box and the archive" "[ \"\$(sort /etc/beamup/ban_list.txt | tr '\n' ' ')\" = 'cccccccccccc dddddddddddd ' ]"
check "ban list is readable by the dokku user (dir 755, file 644)" "su dokku -c 'cat /etc/beamup/ban_list.txt' && [ \$(stat -c %a /etc/beamup) = 755 ] && [ \$(stat -c %a /etc/beamup/ban_list.txt) = 644 ]"
check "sync.conf and keys are still private" "[ \$(stat -c %a $CONF) = 600 ] && [ \$(stat -c %a /etc/beamup/keys) = 700 ]"
check "host keys restored, sshd restarted" "cmp /tmp/hostkey.before /etc/ssh/ssh_host_ed25519_key.pub && grep -q 'systemctl restart sshd' /tmp/fake/calls"
check "crontab and cron.daily restored" "grep -q 'backed-up host' /etc/crontab && [ -f /etc/cron.daily/beamup-test ]"
check "the host's own deployer key in /home/dokku/.ssh is left alone" "[ \"\$(cat /home/dokku/.ssh/id_ed25519_sync)\" = freshly-provisioned-key ]"
check "apps are NOT rebuilt unless asked" "! grep -q ps:rebuild /tmp/fake/calls"
check "staging dirs cleaned up, including a stale one" "! ls -d /var/backups/beamup/restore-* 2>/dev/null | grep -q ."

note "restore onto a host that is in use, --rebuild, and a user banned after the backup"
echo bbbbbbbbbbbb >> /etc/beamup/ban_list.txt        # banned after the backup was taken; the archive still has the key
cp -a /home/dokku/app-one/ENV /tmp/env.before; echo changed-since-backup > /home/dokku/app-one/ENV
check "restore is refused on a host that has apps" "! $B restore $D/$NAME && grep -q 'This host is in use (2 app(s), 2 user key(s))' /tmp/check.out && [ \"\$(cat /home/dokku/app-one/ENV)\" = changed-since-backup ]"
check "pull --restore is refused too, before anything is downloaded" "rm -rf $D; ! $B pull --latest --restore --rsync && grep -q 'This host is in use' /tmp/check.out && [ ! -e $D/$NAME ]"
$B pull --latest --rsync >/dev/null 2>&1             # fetch it again for the checks below
mv /home/dokku/app-one /tmp/app-one.aside; mv /home/dokku/app-two /tmp/app-two.aside
check "a host with registered users but no apps counts as in use" "! $B restore $D/$NAME && grep -q 'This host is in use (0 app(s), 2 user key(s))' /tmp/check.out"
mv /tmp/app-one.aside /home/dokku/app-one; mv /tmp/app-two.aside /home/dokku/app-two
check "restore --force --rebuild overwrites it" "$B restore --force $D/$NAME --rebuild && grep -q 'Restore completed' /tmp/check.out && [ \"\$(cat /home/dokku/app-one/ENV)\" = data1 ]"
check "banned user's key is not restored; other keys are" "! grep -q bbbbbbbbbbbb /home/dokku/.ssh/authorized_keys && grep -q aaaaaaaaaaaa /home/dokku/.ssh/authorized_keys && grep -q 'Control Key' /home/dokku/.ssh/authorized_keys"
check "the ban itself survives the restore" "grep -qx bbbbbbbbbbbb /etc/beamup/ban_list.txt"
check "--rebuild ran dokku ps:rebuild" "grep -q 'ps:rebuild --all --parallel 3' /tmp/fake/calls"
check "existing apps are not created a second time" "[ \$(grep -c 'apps:create app-one' /tmp/fake/calls) = 1 ]"
check "restore without an archive and without local archives fails clearly" "! $B restore -f && grep -q 'No local archive found' /tmp/check.out"

note "unencrypted archives"
conf BACKUP_ENCRYPTION_ENABLED false
check "backup without encryption" "$B backup && tar -tJf $A/\$(newest) | grep -qx etc/beamup/ban_list.txt && [[ \$(newest) = *.tar.xz ]]"
rm -rf /home/dokku/app-two
check "restore -f of the latest local archive" "$B restore -f && [ \"\$(cat /home/dokku/app-two/ENV)\" = data2 ]"
reset_conf

note "signed archives"
R=/srv/rsync/beamup
UNSIGNED=$(newest)                                    # made above, before signing was switched on
$B push >/dev/null 2>&1
printf 'BACKUP_SIGNING_ENABLED="true"\nBACKUP_SIGN_SSH_KEY="%s"\n' "$KEY" >> "$CONF"
cp "$CONF" /tmp/conf.signing
check "verify accepts the signing key" "$B verify"
check "backup writes a signature that plain ssh-keygen accepts" "sleep 1; $B backup && echo \"beamup-sync \$(cat $KEY.pub)\" > /tmp/signers && ssh-keygen -Y verify -f /tmp/signers -I beamup-sync -n beamup-backup -s $A/\$(newest).sha256.sig < $A/\$(newest).sha256"
SIGNED=$(newest); echo "      signed archive: $SIGNED"
s3ls() { AWS_ACCESS_KEY_ID=testaccess AWS_SECRET_ACCESS_KEY=testsecret123 aws --region us-east-1 --endpoint-url http://s3:7070 s3 ls s3://beamup-backups/deployer/; }
check "push uploads the signature to every remote" "$B push && [ -f /home/ftpuser/backups/$SIGNED.sha256.sig ] && [ -f $R/$SIGNED.sha256.sig ] && s3ls | grep -q $SIGNED.sha256.sig"
for r in ftp s3 rsync; do
    check "pull --latest --$r verifies the signature" "rm -rf $D; $B pull --latest --$r && [ -f $D/$SIGNED ] && [ -f $D/$SIGNED.sha256.sig ]"
done
check "restore of a signed archive" "$B restore -f $D/$SIGNED && grep -q 'Restore completed' /tmp/check.out"

check "an unsigned archive on a remote is refused" "rm -rf $D; ! $B pull $UNSIGNED --rsync && grep -q 'Signature not found' /tmp/check.out && [ -z \"\$(ls -A $D)\" ]"
check "...unless --allow-unsigned is given, which warns" "$B pull $UNSIGNED --rsync --allow-unsigned && grep -q 'UNSIGNED archive accepted' /tmp/check.out && [ -f $D/$UNSIGNED ]"
check "a local unsigned archive is refused by restore, accepted with --allow-unsigned" "! $B restore -f $D/$UNSIGNED && grep -q 'Signature not found' /tmp/check.out && $B restore -f --allow-unsigned $D/$UNSIGNED"

# An attacker with write access to the remote replaces the archive and its checksum. They have the public key
# (so they can encrypt), but not the private key (so they cannot sign).
cp -a $R /tmp/rsync.good
echo evil | age -r "$(cat $KEY.pub)" -o $R/$SIGNED && (cd $R && sha256sum $SIGNED > $SIGNED.sha256)
check "forged archive + matching checksum, old signature: refused" "rm -rf $D; ! $B pull $SIGNED --rsync && grep -q 'Signature check failed' /tmp/check.out && [ -z \"\$(ls -A $D)\" ]"
check "...and --allow-unsigned does not let a bad signature through" "! $B pull $SIGNED --rsync --allow-unsigned && grep -q 'Signature check failed' /tmp/check.out"
ssh-keygen -q -t ed25519 -N '' -f /tmp/attacker && rm -f $R/$SIGNED.sha256.sig && ssh-keygen -q -Y sign -f /tmp/attacker -n beamup-backup $R/$SIGNED.sha256
check "forged archive signed with another key: refused" "! $B pull $SIGNED --rsync && grep -q 'Signature check failed' /tmp/check.out && [ -z \"\$(ls -A $D)\" ]"
rm -rf $R && cp -a /tmp/rsync.good $R

# Rollback: a genuine, correctly signed archive is copied under a name that looks newer.
FUTURE=${SIGNED/beamup-backup-????????/beamup-backup-20991231}
for ext in '' .sha256 .sha256.sig; do cp $R/$SIGNED$ext $R/$FUTURE$ext; done
check "a genuine archive renamed to look newest is refused" "! $B pull --latest --rsync && grep -q 'Signature is for a different archive' /tmp/check.out && [ -z \"\$(ls -A $D)\" ]"
sed -i "s/$SIGNED/$FUTURE/" $R/$FUTURE.sha256
check "...also when the name inside the checksum file is edited to match" "! $B pull --latest --rsync && grep -q 'Signature check failed' /tmp/check.out && [ -z \"\$(ls -A $D)\" ]"
rm -rf $R && cp -a /tmp/rsync.good $R
check "with the remote clean again, pull --latest works" "$B pull --latest --rsync && [ -f $D/$SIGNED ]"
reset_conf

note "rsync over ssh"
conf RSYNC_MODE ssh; conf RSYNC_PORT 2222; conf RSYNC_USER sshbk; conf RSYNC_REMOTE_PATH /home/sshbk/backups
conf RSYNC_SSH_KEY "$KEY"; conf RSYNC_PASSWORD ''
check "key auth: push, list, pull" "$B verify && $B push --rsync && $B list --rsync | grep -q beamup-backup && rm -rf $D && $B pull --latest --rsync"
conf RSYNC_SSH_KEY ''; conf RSYNC_PASSWORD ssh-pw
check "password auth (sshpass)" "$B verify && $B list --rsync | grep -q beamup-backup"
conf RSYNC_SSH_KEY /etc/ssh/ssh_host_ed25519_key
check "a key the server rejects falls back to the password" "$B list --rsync | grep -q beamup-backup"
conf RSYNC_PASSWORD ''
check "a rejected key and no password fails" "! $B list --rsync"
reset_conf

note "ftp with FTP_VERIFY_TLS=true"
conf FTP_VERIFY_TLS true; conf FTP_HOST localhost
check "trusted certificate: works" "$B list --ftp | grep -q beamup-backup"
conf FTP_HOST 127.0.0.1
check "certificate that does not match the host: refused" "! $B list --ftp"
reset_conf

note "config shaped like a typical real one: relative ftp path, no s3 prefix, s3 TLS verification off"
conf FTP_REMOTE_PATH backups; conf S3_PREFIX ''; conf S3_VERIFY_SSL false
check "push to all three" "$B push && grep -q 'ok=3 failed=0' /tmp/check.out"
check "verify --online lists all three" "$B verify --online && [ \$(grep -c 'reachable' /tmp/check.out) = 3 ]"
for r in ftp s3 rsync; do
    check "pull --latest --$r" "rm -rf $D; $B pull --latest --$r && [ -n \"\$(ls $D)\" ]"
done
reset_conf

note "config wizard"
export CONFIG_FILE=/tmp/wizard/sync.conf
# Answers in question order: 4 dirs (keep), retention, encrypt?, sign? (Enter = suggested yes) + key path,
# ftp? + 6 answers, s3?, rsync? + 6 answers.
printf '%s\n' '' '' '' '' 14 n  '' ''  y ftp.example.com '' bob 'p"a$$ `x`' /up n  n  y daemon rs.example.com '' '' mod/dir 's3cr$t' > /tmp/answers
check "wizard writes a config" "$B config < /tmp/answers && grep -q 'Enabled remotes: ftp,rsync' /tmp/check.out"
check "a new config gets signing switched on by default" "$B config --show | grep -qx 'BACKUP_SIGNING_ENABLED=\"true\"'"
check "the file is 600 and holds what was typed" "[ \$(stat -c %a $CONFIG_FILE) = 600 ] && $B config --show | grep -qx 'RETENTION_DAYS=\"14\"' && $B config --show | grep -qx 'RSYNC_PORT=\"873\"' && $B config --show | grep -qx 'FTP_HOST=\"ftp.example.com\"'"
check "passwords with quotes, dollars and backticks survive, also when bash reads the file" "bash -c '. $CONFIG_FILE; [ \"\$FTP_PASSWORD\" = \"p\\\"a\\\$\\\$ \\\`x\\\`\" ] && [ \"\$RSYNC_PASSWORD\" = \"s3cr\\\$t\" ]'"
printf '%s\n' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '' > /tmp/answers
cp "$CONFIG_FILE" /tmp/wizard/before
check "re-running and pressing Enter everywhere changes nothing (secrets kept)" "$B config < /tmp/answers && cmp $CONFIG_FILE /tmp/wizard/before"
unset CONFIG_FILE

if [ -d /old ]; then
    note "compatibility with the previous bash scripts (mounted at /old)"
    # Not a check: shows that the hostile-name test above is meaningful (the old scripts ran the command).
    touch '/home/ftpuser/backups/zz;!touch pwned;.tar.xz'
    (cd /tmp && bash /old/beamup-sync.sh pull --latest --ftp >/dev/null 2>&1)
    echo "      old scripts given the hostile ftp file name: $([ -e /tmp/pwned ] && echo 'command was executed' || echo 'command was not executed')"
    rm -f /tmp/pwned
    rm -rf "$A" "$D" /home/ftpuser/backups/* /srv/rsync/beamup/*
    check "old scripts: backup + push" "bash /old/beamup-sync.sh backup && bash /old/beamup-sync.sh push --rsync"
    OLDNAME=$(newest); echo "      old archive: $OLDNAME"
    rm -rf /home/dokku/app-one
    check "new tool restores an archive made by the old scripts" "$B pull $OLDNAME --rsync --restore --force && [ \"\$(cat /home/dokku/app-one/ENV)\" = data1 ]"
    check "...and keeps the ban list that the old archive did not contain" "grep -qx bbbbbbbbbbbb /etc/beamup/ban_list.txt"
    sleep 1; $B backup >/dev/null 2>&1
    rm -rf /home/dokku/app-one
    check "old scripts restore an archive made by the new tool" "bash /old/beamup-restore.sh --force $A/\$(newest) && [ \"\$(cat /home/dokku/app-one/ENV)\" = data1 ]"
fi

echo
echo "RESULT pass=$pass fail=$fail"
[ "$fail" -eq 0 ]
