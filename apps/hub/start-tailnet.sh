#!/bin/sh
# Starts the Hub for the team's tailnet: Postgres in Docker, the Hub on port 8787.
# Run from the repo root on the host: sh apps/hub/start-tailnet.sh
set -e
docker start slcode-pg 2>/dev/null || docker run -d --name slcode-pg --restart unless-stopped \
  -e POSTGRES_PASSWORD=slcode -v slcode-pg:/var/lib/postgresql/data -p 127.0.0.1:55432:5432 postgres:17
sleep 3
DATABASE_URL=postgres://postgres:slcode@127.0.0.1:55432/postgres PORT=8787 exec node apps/hub/src/main.ts
