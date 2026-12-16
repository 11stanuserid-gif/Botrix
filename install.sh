#!/usr/bin/env bash
# Smart Form Bot — local one-command install + run (Linux/Mac)
# Default: HALKA install — Chromium download NAHI hota. Bot Chromium
# API mode me chalega (alag server se, admin panel me URL + key dalo).
# Local Chromium chahiye (badi machine) to: bash install.sh --with-chromium
set -e
cd "$(dirname "$0")"
WITH_CHROMIUM=0
for a in "$@"; do [ "$a" = "--with-chromium" ] && WITH_CHROMIUM=1; done
echo "=== Smart Form Bot Install ==="
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js nahi mila. Pehle Node 22+ install karo: https://nodejs.org"
  exit 1
fi
echo "Node: $(node -v)"
echo "📦 Packages install ho rahe hain (Chromium download nahi hoga)..."
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev
if [ "$WITH_CHROMIUM" = "1" ]; then
  echo "🌐 Local Chromium download ho raha hai (--with-chromium)..."
  npx playwright install chromium || npx playwright install --with-deps chromium
  export CHROMIUM_MODE=local
else
  echo "🌐 Chromium API mode: is machine par browser install nahi hua."
  echo "   Setup ke baad admin panel me Chromium base URL + API key dalna."
fi
echo ""
echo "✅ Install ho gaya! Bot chalu ho raha hai..."
echo "📌 Neeche SETUP LINK aayega — browser me kholo, token + admin ID + password dalo."
echo ""
exec node index.js
