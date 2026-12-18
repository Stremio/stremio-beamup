[Unit]
Description=Secure tunnel that gives swarm node %i access to the registry on the deployer
After=network.target docker.service

[Service]
ExecStart=/usr/bin/ssh -i /home/dokku/.ssh/id_ed25519_sync -NT -o ServerAliveInterval=60 -o ExitOnForwardFailure=yes -R 5000:127.0.0.1:5000 ${username}@%i

# Restart every >2 seconds to avoid StartLimitInterval failure
RestartSec=5
Restart=always

[Install]
WantedBy=multi-user.target
