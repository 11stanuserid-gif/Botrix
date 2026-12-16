#!/bin/bash
# Smart Form Bot — Ubuntu/VPS one-command install (Docker)
# Default: LITE image — Chromium download NAHI hota, bot Chromium API
# mode me chalega (admin panel me URL + key dalo). Image halki, jaldi
# banti hai. Local Chromium chahiye to --with-chromium lagao:
#   curl -fsSL .../install-vps.sh | bash -s -- --with-chromium
set -e
REPO_URL="${REPO_URL:-https://github.com/11stanuserid-gif/Botrix.git}"
WITH_CHROMIUM=0
for a in "$@"; do [ "$a" = "--with-chromium" ] && WITH_CHROMIUM=1; done
echo "🖥️ Smart Form Bot — VPS install shuru..."
if ! command -v docker >/dev/null 2>&1; then
  echo "🐳 Docker install ho raha hai..."
  curl -fsSL https://get.docker.com | sh
fi
if ! command -v git >/dev/null 2>&1; then
  apt-get update -y && apt-get install -y git
fi
cd "$HOME"
if [ -d Botrix/.git ]; then
  echo "🔄 Purana folder mila, update kar raha hoon..."
  cd Botrix && git pull
else
  rm -rf Botrix
  git clone "$REPO_URL" Botrix
  cd Botrix
fi
touch .env
if [ "$WITH_CHROMIUM" = "1" ]; then
  echo "🚀 Bot chalu ho raha hai (full image, pehli baar Chromium download hoga)..."
  docker compose up -d --build
else
  echo "🚀 Bot chalu ho raha hai (LITE image, Chromium download nahi hoga)..."
  docker compose -f docker-compose.lite.yml up -d --build
fi
echo ""
echo "✅ Ho gaya! Neeche logs me SETUP LINK dikhega."
echo "📌 Browser me kholo: http://SERVER-IP:3102/setup/..."
echo "   Wahan bot token + admin ID + password dalte hi bot live ho jayega."
echo "🌐 Phir admin panel me Chromium base URL + API key dalna (API mode)."
echo "   (VPS firewall me port 3102 khula rakho)"
echo ""
if [ "$WITH_CHROMIUM" = "1" ]; then docker compose logs -f; else docker compose -f docker-compose.lite.yml logs -f; fi
