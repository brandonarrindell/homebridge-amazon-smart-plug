#!/bin/sh
# Build the plugin for the current host. Optional targets split compilation and linking.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=$root/out
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [ -n "${BLOOD_HOME:-}" ]; then PATH="$BLOOD_HOME/bin:$PATH"; fi
if [ "$(uname -s)" = Darwin ] && command -v brew >/dev/null; then
    PATH="$(brew --prefix llvm)/bin:$PATH"
fi
export PATH
compile() {
    command -v blood >/dev/null || { echo 'Install Blood 0.0.19 before building.' >&2; exit 1; }
    cp -R "$root/src" "$tmp/src"
    (cd "$tmp/src" && blood build --release --emit staticlib --emit-header "$tmp/api.h" -o "$tmp/native.a" "$@")
}
package() {
    mkdir -p "$tmp/package/licenses"
    cp "$root/config.schema.json" "$tmp/package/"
    cp "$root/LICENSE" "$tmp/package/licenses/ISC.txt"
    cp -R "$root/licenses/blood" "$tmp/package/licenses/"
    mv "$tmp/smartplugs.node" "$tmp/package/"
    node - "$root/package.json" "$1" > "$tmp/package/package.json" <<'JS'
const { scripts, ...pkg } = require(process.argv[2]);
const [os, cpu] = process.argv[3].split('-');
console.log(JSON.stringify({ ...pkg, os: [os], cpu: [cpu] }, null, 2));
JS
    node -e 'if (typeof require(process.argv[1]) !== "function") throw Error("Invalid initializer")' "$tmp/package"
    if [ -e "$out/$1" ]; then mv "$out/$1" "$tmp/previous"; fi
    mv "$tmp/package" "$out/$1"
    echo "Built $out/$1"
}
compile_linux() {
    export BLOOD_CC="${BLOOD_CC:-clang}" BLOOD_CPU=generic
    compile --target x86_64-unknown-linux-gnu
}
link_linux() {
    echo '{ global: napi_register_module_v1; local: *; };' > "$tmp/exports.map"
    gcc -shared -s -Wl,-z,relro,-z,now,-z,noexecstack -Wl,--version-script="$tmp/exports.map" \
        -Wl,--whole-archive "$1" -Wl,--no-whole-archive -lm -pthread -ldl -o "$tmp/smartplugs.node"
    package linux-x64
}
case "${1:-$(uname -s)-$(uname -m)}" in
  Darwin-arm64)
    SDKROOT=$(xcrun --sdk macosx --show-sdk-path) BLOOD_CC=/usr/bin/clang
    export SDKROOT BLOOD_CC
    compile
    /usr/bin/clang -bundle -Wl,-force_load,"$tmp/native.a" -Wl,-exported_symbol,_napi_register_module_v1 \
        -undefined dynamic_lookup -o "$tmp/smartplugs.node"
    strip -x "$tmp/smartplugs.node"
    codesign -s - -f "$tmp/smartplugs.node"
    package darwin-arm64 ;;
  Linux-x86_64) compile_linux; link_linux "$tmp/native.a" ;;
  linux-archive) compile_linux; mv "$tmp/native.a" "$out/linux-x64.a" ;;
  link-linux) link_linux "$out/linux-x64.a" ;;
  *) echo 'Supported build targets are Linux x64 and macOS arm64.' >&2; exit 1 ;;
esac
