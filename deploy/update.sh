#!/bin/sh
# Update the CodeGeni brain on the server: pull, rebuild, restart, verify.
#   cd /var/www/html/codegeni.solutionmindz.com && sh deploy/update.sh
set -e
cd "$(dirname "$0")/.."
COMPOSE="docker compose -f deploy/docker-compose.server.yml"
git pull --ff-only
$COMPOSE build
$COMPOSE up -d --force-recreate
echo "waiting for health…"
for i in $(seq 1 30); do
  if docker exec codegeni curl -fsS http://127.0.0.1:4100/health >/dev/null 2>&1; then
    echo "CodeGeni brain is up at $(git log --oneline -1)"
    exit 0
  fi
  sleep 2
done
echo "brain did not become healthy; recent logs:" >&2
docker logs --tail 30 codegeni >&2
exit 1
