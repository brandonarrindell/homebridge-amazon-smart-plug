#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
case "${1:-}" in
    ''|--sign-in) ;;
    *) echo 'Usage: npm run setup [-- --sign-in]' >&2; exit 2 ;;
esac
node -e '
const [major, minor] = process.versions.node.split(".").map(Number);
if (process.platform !== "linux" || process.arch !== "x64" || major !== 26 || minor < 5) {
    console.error("Setup requires Linux x64 and Node.js 26.5 or later in the 26.x series.");
    process.exit(1);
}'
python3 -I -c 'import sys; sys.version_info >= (3, 12) or sys.exit("Setup requires Python 3.12 or later.")'
command -v sudo >/dev/null || { echo 'Setup needs sudo to install the plugin.' >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
sh scripts/build.sh
archive=$(npm pack --ignore-scripts --silent --pack-destination "$tmp" ./out/linux-x64)
sudo python3 -I ops/install.py setup "$tmp/$archive" "$(command -v node)" "$@"
