#!/usr/bin/env bash
# Prepares the lab machine to run the experiment without the laptop.
# Run it inside a clone at ~/world-researcher, as the experiment's own user:
#   bash lab/setup.sh
# It installs no system packages and does not start the schedule. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$PWD" = "$HOME/world-researcher" ] || { echo "Clone the repository to $HOME/world-researcher first."; exit 1; }

echo "1/5 Requirements"
command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] \
  || { echo "Node.js 24 or newer is needed: https://nodejs.org/en/download"; exit 1; }
engine=""
for e in podman docker; do
  if command -v "$e" >/dev/null && "$e" info >/dev/null 2>&1; then engine=$e; break; fi
done
[ -n "$engine" ] || { echo "No usable podman or docker. Rootless podman is recommended: https://podman.io/docs/installation"; exit 1; }
command -v claude >/dev/null || { echo "Claude Code is needed: curl -fsSL https://claude.ai/install.sh | bash"; exit 1; }
echo "    node $(node --version), $engine, claude $(claude --version)"

echo "2/5 Dependencies"
npm ci --silent

echo "3/5 Settings"
umask 077
if [ ! -e .env ]; then sed "s/^CIP_CONTAINER_ENGINE=.*/CIP_CONTAINER_ENGINE=$engine/" .env.example > .env; echo "    created .env"; fi
chmod 600 .env

echo "4/5 Agent image and tests (includes the container isolation tests)"
export CIP_CONTAINER_ENGINE=$engine
npm run -s build:agent
npm test

echo "5/5 Background units (installed, not started)"
mkdir -p "$HOME/.config/systemd/user"
cp lab/world-researcher*.service lab/world-researcher*.timer "$HOME/.config/systemd/user/"
systemctl --user daemon-reload

cat <<MSG

Ready. By hand (docs/SETUP.md explains each step):
  a) Claude token into .env:   claude setup-token
  b) For each new agent:       bash lab/add-agent.sh ID
  c) Check everything:         npm run cip -- doctor
  d) After changed conditions: npm run cip -- accept-config --reason "why"
  e) One supervised round:     npm run cip -- round
  f) Start the schedule:       systemctl --user enable --now world-researcher.timer world-researcher-daily.timer
Watch: journalctl --user -u world-researcher -f
Stop:  systemctl --user disable --now world-researcher.timer world-researcher-daily.timer
MSG
