#!/usr/bin/env bash
# Renders every image in images/: captures of the real UI against a demo host, laid out by the art pages (README hero, catalog cover and slides),
# and the icon. macOS, Google Chrome, Node, cwebp; REUSE_CAPTURES=1 reuses demo/captures.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
art="$root/.github/art"
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

shot() { # <file> <width> <height> <png> [extra flags]
  "$chrome" --headless=new --user-data-dir="$work/chrome" --no-first-run --disable-gpu --hide-scrollbars \
    --force-device-scale-factor=1 --window-size="$2,$3" "${@:5}" --screenshot="$4" "file://$1" >/dev/null 2>&1
}

if [[ "${REUSE_CAPTURES:-}" != 1 ]]; then
  echo "Capturing demo/captures"
  npx -y esbuild@0.25.10 "$art/demo/panel.ts" "$art/demo/journal.ts" --bundle --format=iife --outdir="$work/demo" --log-level=warning
  node "$art/demo/shoot.mjs" captures "$work/demo" "$art/demo/captures"
fi
echo "Writing images"
mkdir -p "$root/images" "$work/png"
# Pages render as PNG, then ship as WebP: a fifth of the size at no visible cost.
render() { node "$art/demo/shoot.mjs" render "$1" "$2" "$3" "$4" "$work/png/$5.png" && cwebp -quiet -q 88 -m 6 -metadata none "$work/png/$5.png" -o "$root/images/$5.webp" && echo "  images/$5.webp"; }
for theme in dark light; do
  render "$art/hero.html#$theme" 1600 1000 1.6 "hero-$theme"
  for slide in sessions filters week; do
    render "$art/slide.html#$slide-$theme" 1600 1000 1.6 "$slide-$theme"
  done
done
render "$art/cover.html" 1600 1000 1 cover

# The icon is drawn at 1024 on a transparent background and kept at 512 (Orca allows at most 256 KB).
shot "$art/icon.svg" 1024 1024 "$work/icon.png" --default-background-color=00000000
sips -Z 512 "$work/icon.png" --out "$root/images/icon.png" >/dev/null
echo "  images/icon.png"

# The catalog's limits: the cover at most 1 MB, each screenshot 1.5 MB.
too_big() { (($(stat -f %z "$1") > $2 * 1024)) && echo "$1 is over $2 KB" >&2; }
status=0
too_big "$root/images/cover.webp" 1024 && status=1
for f in "$root"/images/{sessions,filters,week}-*.webp; do too_big "$f" 1536 && status=1; done
exit $status
