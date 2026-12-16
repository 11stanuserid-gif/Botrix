#!/data/data/com.termux/files/usr/bin/bash
# Smart Form Bot — Android (Termux) one-command install
# HALKA install: Chromium download NAHI hota (phone par hota bhi nahi
# tha). Bot Chromium API mode me chalega — admin panel me Chromium
# base URL + API key dalo, browser alag server se chalega.
#   curl -fsSL https://raw.githubusercontent.com/11stanuserid-gif/Botrix/main/install-android.sh | bash
set -e
REPO_URL="${REPO_URL:-https://github.com/11stanuserid-gif/Botrix.git}"
echo "📱 Smart Form Bot — Android install shuru (halka, bina Chromium)..."
pkg update -y >/dev/null 2>&1 || true
pkg install -y nodejs git >/dev/null 2>&1 || true
cd "$HOME"
if [ -d Botrix/.git ]; then
  echo "🔄 Purana folder mila, update kar raha hoon..."
  cd Botrix && git pull
elif [ -f "$HOME/smart-form-bot/index.js" ]; then
  cd "$HOME/smart-form-bot"
else
  rm -rf Botrix
  git clone "$REPO_URL" Botrix
  cd Botrix
fi
echo "📦 Packages install ho rahe hain..."
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --ignore-scripts
echo ""
echo "✅ Install ho gaya! Bot chalu ho raha hai..."
echo "📌 Neeche SETUP LINK aayega — phone ke browser me kholo (localhost wala)."
echo "   Wahan bot token + admin ID + password dalte hi bot live ho jayega."
echo "🌐 Phir admin panel me Chromium base URL + API key dalna (browser alag server se chalega)."
echo "   Termux band mat karo; phone ko jagaye rakhne ke liye: termux-wake-lock"
echo ""
exec node index.js
