#!/usr/bin/env bash
# set -x
cd /home/beamup/
echo "Let's wait 5 seconds for registry to update new addons"
sleep 5
beamup-sync-swarm $HOME/apps.yaml && docker stack deploy --prune --compose-file $HOME/apps.yaml beamup \
	&& { beamup-swarm-entry sync-nginx || echo "Warning: this node's nginx did not update, it retries every 5 minutes"; }
