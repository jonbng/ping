#!/usr/bin/env bash
# Builds the app icon files from the Ping mark (a blob sending one sound arc).
# The mark is drawn in a 100-unit box centered on 0,0; each output only changes its scale and colors.
# Needs ImageMagick with librsvg. Run from mobile/: scripts/render-icons.sh
set -euo pipefail
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
cd "$(dirname "$0")/.."

CORAL="#ff6b4a"
CREAM="#f6f5f2"
BLOB="M-14.75 -27 C7.25 -33 25.25 -19 23.25 3 C22.25 25 5.25 33 -12.75 30 C-32.75 27 -40.75 11 -37.75 -5 C-35.75 -17 -27.75 -24 -14.75 -27Z"
ARC="M31.25 -19 Q43.25 -1 31.25 17"

mark() { # color
  echo "<path d=\"$BLOB\" fill=\"$1\"/><path d=\"$ARC\" fill=\"none\" stroke=\"$1\" stroke-width=\"8.5\" stroke-linecap=\"round\"/>"
}
canvas() { # scale color background
  local bg=""; [ -n "$3" ] && bg="<rect width=\"1024\" height=\"1024\" fill=\"$3\"/>"
  echo "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1024\" height=\"1024\" viewBox=\"0 0 1024 1024\">$bg<g transform=\"translate(512 512) scale($1)\">$(mark "$2")</g></svg>"
}

# Sources
canvas 7.3 "$CREAM" "$CORAL" > assets/logo/ping-icon.svg
echo "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"100\" height=\"100\" viewBox=\"-50 -50 100 100\">$(mark "$CREAM")</svg>" > assets/logo/ping-mark.svg
# Icon Composer layer: same scale as the full icon on its 1024 pt canvas.
echo "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"730\" height=\"730\" viewBox=\"-50 -50 100 100\">$(mark "$CREAM")</svg>" > assets/expo.icon/Assets/ping-mark.svg

# Android adaptive icon: the mark sits inside the 66/108 safe circle, so it's smaller than on the full icon.
canvas 5.0 "$CREAM" "" > $TMP/ping-fg.svg
canvas 5.0 "#ffffff" "" > $TMP/ping-mono.svg

r() { magick -background none -density 96 "$1" -resize "$3x$3" "PNG32:$2"; }
r assets/logo/ping-icon.svg assets/images/icon.png 1024
r $TMP/ping-fg.svg assets/images/android-icon-foreground.png 1024
r $TMP/ping-mono.svg assets/images/android-icon-monochrome.png 1024
magick -size 1024x1024 "xc:$CORAL" "PNG32:assets/images/android-icon-background.png"
canvas 9.5 "$CREAM" "" > $TMP/ping-splash.svg
r $TMP/ping-splash.svg assets/images/splash-icon.png 1024
r assets/logo/ping-icon.svg assets/images/favicon.png 48
echo "icons rendered"
