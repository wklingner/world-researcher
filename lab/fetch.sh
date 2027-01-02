#!/usr/bin/env bash
# Run on your own computer: copies the reading page and the newest backup from the lab.
#   bash lab/fetch.sh cip@LAB-ADDRESS
set -euo pipefail
host=${1:-}
[[ "$host" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || { echo "Usage: bash lab/fetch.sh cip@LAB-ADDRESS"; exit 1; }
umask 077
to="$HOME/world-researcher-private"
mkdir -p "$to"
newest=$(ssh "$host" 'ls world-researcher/var/backups | grep -E "^events-[0-9]{4}-[0-9]{2}-[0-9]{2}\.db$" | tail -1')
[[ "$newest" =~ ^events-[0-9]{4}-[0-9]{2}-[0-9]{2}\.db$ ]] || { echo "No backup on the lab yet. Run there: npm run cip -- daily"; exit 1; }
scp -q "$host:world-researcher/var/report.html" "$host:world-researcher/var/backups/$newest" "$to/"
echo "Saved to $to: report.html, $newest"
if command -v open >/dev/null; then open "$to/report.html"; fi
