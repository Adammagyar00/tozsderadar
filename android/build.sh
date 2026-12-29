#!/usr/bin/env bash
# Az APK megépítése és aláírása (a .github/workflows/android-widget.yml futtatja).
# Az aláírókulcs titkosítva van a repóban (release.keystore.enc), a jelszava az ANDROID_KEY_PASS repó-titok; az első futás
# készíti el. Titok nélkül csak fordítási ellenőrzés fut, aláírt, letölthető app nem készül.
set -euo pipefail
cd "$(dirname "$0")"
enc=release.keystore.enc
result() { if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; fi; echo "$1"; }

if [ -z "${ANDROID_KEY_PASS:-}" ]; then
  echo "::warning::Nincs ANDROID_KEY_PASS repó-titok: csak fordítási ellenőrzés fut, a letölthető app a régi marad."
  gradle --no-daemon assembleRelease
  result "signed=false"
  exit 0
fi
if [ "${#ANDROID_KEY_PASS}" -lt 20 ]; then
  echo "::error::Az ANDROID_KEY_PASS túl rövid: legalább 20 karakter kell, mert a titkosított kulcs nyilvános repóban van."
  exit 1
fi
export ANDROID_KEY_PASS

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
export ANDROID_KEYSTORE="$work/release.keystore"
# A kulcstár belső jelszava a titokból számolt, ékezet nélküli érték (a Java az ékezetes jelszót nem fogadja el)
ANDROID_KEYSTORE_PASS="$(printf %s "$ANDROID_KEY_PASS" | sha256sum | cut -c1-64)"; export ANDROID_KEYSTORE_PASS
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$ANDROID_KEYSTORE_PASS"; fi
crypt() { openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -pass env:ANDROID_KEY_PASS "$@"; }

if [ -f "$enc" ]; then
  if ! crypt -d -in "$enc" -out "$ANDROID_KEYSTORE" 2>/dev/null || ! keytool -list -keystore "$ANDROID_KEYSTORE" -storepass:env ANDROID_KEYSTORE_PASS >/dev/null 2>&1; then
    echo "::error::Az ANDROID_KEY_PASS nem nyitja az android/$enc fájlt. Állítsd vissza a régi titkot. Ha elveszett: töröld ezt a fájlt, futtasd újra, és a telefonon a régi app törlése után telepítsd az újat."
    exit 1
  fi
else
  keytool -genkeypair -keystore "$ANDROID_KEYSTORE" -storetype PKCS12 -storepass:env ANDROID_KEYSTORE_PASS -alias tozsderadar \
    -keyalg RSA -keysize 3072 -sigalg SHA256withRSA -validity 18250 -dname "CN=TozsdeRadar" 2>/dev/null
  crypt -salt -in "$ANDROID_KEYSTORE" -out "$enc"
  echo "Új aláírókulcs készült."
fi

gradle --no-daemon assembleRelease
apk=app/build/outputs/apk/release/app-release.apk
signer="$(ls -d "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -n1)"
cert="$("$signer" verify --print-certs "$apk" | grep -oE 'SHA-256 digest: [0-9a-f]{64}' | head -n1 | cut -d' ' -f3)"
if [ -z "$cert" ]; then echo "::error::Az elkészült APK nincs aláírva."; exit 1; fi
result "cert=$cert"
result "version=$("$(dirname "$signer")/aapt2" dump badging "$apk" | sed -n "s/^package:.* versionName='\([^']*\)'.*/\1/p")"
result "signed=true"
