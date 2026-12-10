#!/usr/bin/env bash
# Builds a fake deployer inside the test container: dokku home, host keys, ban list, cron files,
# fake dokku/systemctl, an rsync daemon, an SSH server, an FTPS server and a sync.conf.
set -euo pipefail

# Install the tool the way Ansible does.
mkdir -p /usr/local/lib/beamup-sync
cp -r /src/beamup-sync.js /src/lib /usr/local/lib/beamup-sync/
chmod 755 /usr/local/lib/beamup-sync/beamup-sync.js
ln -sf /usr/local/lib/beamup-sync/beamup-sync.js /usr/local/bin/beamup-sync

# --- deployer state -------------------------------------------------------------------------------
useradd -m -d /home/dokku -s /bin/bash dokku
mkdir -p /home/dokku/.ssh/backups /home/dokku/app-one/cache /home/dokku/app-one/.ssh /home/dokku/app-one/src/cache /home/dokku/app-two
echo data1 > /home/dokku/app-one/ENV
echo cached > /home/dokku/app-one/cache/big
echo nested-cache > /home/dokku/app-one/src/cache/keep
echo nested > /home/dokku/app-one/.ssh/known_hosts
echo data2 > /home/dokku/app-two/ENV
echo beamup.test > /home/dokku/VHOST
cat > /home/dokku/.ssh/authorized_keys <<'KEYS'
command="beamup-entry $SSH_ORIGINAL_COMMAND",restrict ssh-rsa AAAAcontrol Control Key
command="GITHUB_USER='aaaaaaaaaaaa' beamup-entry $SSH_ORIGINAL_COMMAND",restrict ssh-ed25519 AAAAuserA
command="GITHUB_USER='bbbbbbbbbbbb' beamup-entry $SSH_ORIGINAL_COMMAND",restrict ssh-ed25519 AAAAuserB
KEYS
echo swarm-private-key > /home/dokku/.ssh/id_ed25519_sync
chmod 600 /home/dokku/.ssh/id_ed25519_sync
echo old-keys > /home/dokku/.ssh/backups/authorized_keys_backup_1
chown -R dokku:dokku /home/dokku
ssh-keygen -A >/dev/null
mkdir -p /etc/cron.daily /etc/beamup/keys
printf '#!/bin/sh\ntrue\n' > /etc/cron.daily/beamup-test
echo '# crontab from the backed-up host' > /etc/crontab
echo cccccccccccc > /etc/beamup/ban_list.txt
chmod 700 /etc/beamup/keys
ssh-keygen -q -t ed25519 -N '' -f /etc/beamup/keys/sync
ssh-keygen -q -t ed25519 -N 'passphrase' -f /etc/beamup/keys/locked

# --- fake dokku / systemctl that record their calls -----------------------------------------------
mkdir -p /tmp/fake/apps
cat > /usr/local/bin/dokku <<'FAKE'
#!/bin/sh
echo "dokku $*" >> /tmp/fake/calls
[ "$1" = --quiet ] && shift
case "$1" in
  apps:list) ls /tmp/fake/apps ;;
  apps:create) mkdir "/tmp/fake/apps/$2" ;;
  apps:exists) [ -d "/tmp/fake/apps/$2" ] ;;
esac
FAKE
printf '#!/bin/sh\necho "systemctl $*" >> /tmp/fake/calls\n' > /usr/local/bin/systemctl
chmod +x /usr/local/bin/dokku /usr/local/bin/systemctl

# --- rsync daemon: module + password ---------------------------------------------------------------
mkdir -p /srv/rsync/beamup
cat > /etc/rsyncd.conf <<'RSYNCD'
uid = root
gid = root
use chroot = no
[backups]
  path = /srv/rsync
  read only = false
  auth users = bkp
  secrets file = /etc/rsyncd.secrets
RSYNCD
echo 'bkp:rsync$pw' > /etc/rsyncd.secrets
chmod 600 /etc/rsyncd.secrets
rsync --daemon

# --- SSH server for rsync-over-ssh: key and password both work -------------------------------------
useradd -m -s /bin/bash sshbk
echo 'sshbk:ssh-pw' | chpasswd
mkdir -p /home/sshbk/.ssh /home/sshbk/backups /run/sshd
cp /etc/beamup/keys/sync.pub /home/sshbk/.ssh/authorized_keys
chown -R sshbk:sshbk /home/sshbk
/usr/sbin/sshd -p 2222 -o PasswordAuthentication=yes

# --- FTPS: explicit TLS, certificate trusted for "localhost" only ----------------------------------
useradd -m -s /bin/bash ftpuser
echo 'ftpuser:ftp-pw' | chpasswd
mkdir -p /home/ftpuser/backups /var/run/vsftpd/empty
chown ftpuser /home/ftpuser/backups
openssl req -x509 -nodes -newkey rsa:2048 -days 2 -subj /CN=localhost -addext 'subjectAltName=DNS:localhost' \
    -keyout /etc/ssl/private/vsftpd.key -out /usr/local/share/ca-certificates/vsftpd.crt 2>/dev/null
update-ca-certificates >/dev/null 2>&1
cat > /etc/vsftpd.conf <<'VSFTPD'
listen=YES
listen_ipv6=NO
background=YES
anonymous_enable=NO
local_enable=YES
write_enable=YES
ssl_enable=YES
rsa_cert_file=/usr/local/share/ca-certificates/vsftpd.crt
rsa_private_key_file=/etc/ssl/private/vsftpd.key
force_local_logins_ssl=YES
force_local_data_ssl=YES
require_ssl_reuse=NO
seccomp_sandbox=NO
pasv_min_port=30000
pasv_max_port=30010
secure_chroot_dir=/var/run/vsftpd/empty
pam_service_name=vsftpd
VSFTPD
vsftpd /etc/vsftpd.conf

# --- sync.conf in the exact format the old bash wizard wrote (unescaped apart from \$) ---------------
cat > /etc/beamup/sync.conf <<'CONF'
# Beamup sync config generated on 2026-11-19 10:00:00
BEAMUP_BASE="/var/backups/beamup"
LOCAL_ARCHIVE_DIR="/var/backups/beamup/archives"
DOWNLOAD_DIR="/var/backups/beamup/downloads"
LOG_DIR="/var/log/beamup-sync"
LOCK_FILE="/var/lock/beamup-sync.lock"
RETENTION_DAYS="30"
BACKUP_ENCRYPTION_ENABLED="true"
BACKUP_ENCRYPT_SSH_KEY="/etc/beamup/keys/sync"
ENABLED_REMOTES="ftp,s3,rsync"

FTP_ENABLED="true"
FTP_HOST="127.0.0.1"
FTP_PORT="21"
FTP_USER="ftpuser"
FTP_PASSWORD="ftp-pw"
FTP_REMOTE_PATH="/home/ftpuser/backups"
FTP_VERIFY_TLS="false"

S3_ENABLED="true"
S3_BUCKET="beamup-backups"
S3_REGION="us-east-1"
S3_ACCESS_KEY="testaccess"
S3_SECRET_KEY="testsecret123"
S3_PREFIX="deployer"
S3_ENDPOINT_URL="http://s3:7070"
S3_VERIFY_SSL="true"
S3_AUTO_CREATE_BUCKET="true"

RSYNC_ENABLED="true"
RSYNC_MODE="daemon"
RSYNC_HOST="127.0.0.1"
RSYNC_PORT="873"
RSYNC_USER="bkp"
RSYNC_REMOTE_PATH="backups/beamup"
RSYNC_SSH_KEY=""
RSYNC_PASSWORD="rsync\$pw"
CONF
chmod 600 /etc/beamup/sync.conf
