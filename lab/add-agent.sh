#!/usr/bin/env bash
# Stores one agent's GitHub App ID and private key on this machine.
#   bash lab/add-agent.sh ID        for example: bash lab/add-agent.sh linde
# Run it as the experiment's own user. Nothing you enter is shown.
set -euo pipefail
cd "$(dirname "$0")/.."
id=${1:-}
[[ "$id" =~ ^[a-z][a-z0-9-]*$ && -f "experiment/agents/$id/agent.json" ]] \
  || { echo "Usage: bash lab/add-agent.sh ID, where ID is one of: $(ls experiment/agents | tr '\n' ' ')"; exit 1; }
umask 077
keys="$HOME/.cip-keys"; key="$keys/$id.pem"; env=.env
prefix="CIP_AGENT_$(printf %s "$id" | tr 'a-z-' 'A-Z_')"
mkdir -p "$keys"; touch "$env"; chmod 600 "$env"

read -rp "App ID of cip-$id (a number): " app
[[ "$app" =~ ^[0-9]+$ ]] || { echo "That is not an App ID. Use the number next to \"App ID\", not the Client ID."; exit 1; }

tmp=$(mktemp "$keys/.new.XXXXXX")
[ -t 0 ] && saved=$(stty -g) || saved=""
cleanup() { [ -z "$saved" ] || stty "$saved"; rm -f "$tmp"; }
trap cleanup EXIT
echo "Now paste the whole .pem file, from -----BEGIN to -----END, and press Enter:"
[ -z "$saved" ] || stty -echo
while IFS= read -r line; do
  line=${line%$'\r'}
  printf '%s\n' "$line" >> "$tmp"
  [[ "$line" == "-----END "*"PRIVATE KEY-----"* ]] && break
done
[ -z "$saved" ] || stty "$saved"

node -e 'require("node:crypto").createPrivateKey(require("node:fs").readFileSync(process.argv[1]))' "$tmp" 2>/dev/null \
  || { echo "That is not a complete private key. Nothing was saved."; exit 1; }
mv "$tmp" "$key"

new=$(mktemp "$env.XXXXXX")
grep -v -e "^${prefix}_APP_ID=" -e "^${prefix}_KEY_FILE=" "$env" > "$new" || true
printf '%s_APP_ID=%s\n%s_KEY_FILE=%s\n' "$prefix" "$app" "$prefix" "$key" >> "$new"
mv "$new" "$env"
echo "Saved. Checking with GitHub:"
[ -n "${CIP_SKIP_CHECK:-}" ] || npm run -s cip -- doctor --agent "$id"
