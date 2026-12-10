#!/usr/bin/env bash
# End-to-end test of beamup-sync inside Docker, against real servers:
# FTPS (vsftpd), S3-compatible (versitygw), rsync daemon and rsync over SSH. Dokku and systemctl are fakes.
#
#   scripts/beamup-sync/test/integration.sh
#
# Optional: OLD_SCRIPTS=/path/to/the/old/bash/scripts also checks archive compatibility in both directions.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image=beamup-sync-test net=beamup-sync-test s3=beamup-sync-test-s3

cleanup() {
    docker rm -f "$s3" >/dev/null 2>&1 || true
    docker network rm "$net" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

docker build -q -t "$image" "$here/integration" >/dev/null
docker network create "$net" >/dev/null
docker run -d --name "$s3" --network "$net" --network-alias s3 --tmpfs /data \
    -e ROOT_ACCESS_KEY=testaccess -e ROOT_SECRET_KEY=testsecret123 \
    versity/versitygw:latest posix /data >/dev/null

docker run --rm --network "$net" -v "$here/..:/src:ro" ${OLD_SCRIPTS:+-v "$OLD_SCRIPTS:/old:ro"} \
    "$image" bash /src/test/integration/run.sh
