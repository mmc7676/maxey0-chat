#!/usr/bin/env bash
# Puts a small 0.4.0 workspace into the LOCAL KV (wrangler dev's, never your account's), to test the move to the
# Durable Object. Run from server/ before `npx wrangler dev`, then: SEEDED=1 node test/e2e.mjs
# Afterwards, the background copy should have put the stray file in local R2:
#   npx wrangler r2 object get maxey0-scw-files/ws/ws-testlocal/stray --local --pipe   -> prints "not listed"
set -euo pipefail
WS=ws-testlocal
DOC='{"id":"ws-testlocal","scws":[{"id":"scw-old","name":"Old (0.4.0)","description":"seeded","createdAt":"2026-11-01T00:00:00Z","files":[{"id":"f1","name":"a.md","mime":"text/plain","size":16,"encoding":"text","region":"durable","addedBy":"claude","addedAt":"2026-11-01T00:00:00Z"}]}],"agents":[],"loops":[],"gates":[],"plans":[],"events":[],"updatedAt":"2026-11-01T00:00:00Z"}'
npx wrangler kv key put --local --binding MAXEY0_KV "ws:$WS" "$DOC"
npx wrangler kv key put --local --binding MAXEY0_KV "file:$WS:f1" "hello from 0.4.0"
npx wrangler kv key put --local --binding MAXEY0_KV "file:$WS:stray" "not listed"
echo "seeded $WS"
