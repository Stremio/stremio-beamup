# Test image for beamup-sync: Debian 12 + Node 20 (what the deployer runs) plus the servers the tests talk to.
FROM node:20-bookworm-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      age lftp rsync awscli xz-utils openssh-client util-linux ca-certificates procps \
      vsftpd openssl openssh-server sshpass \
    && rm -rf /var/lib/apt/lists/*
