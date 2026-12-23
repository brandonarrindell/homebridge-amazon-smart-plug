#!/bin/sh
# Blood checks, lint and unit tests, side by side on separate copies.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "${BLOOD_HOME:-}" ]; then PATH="$BLOOD_HOME/bin:$PATH"; fi
if [ "$(uname -s)" = Darwin ]; then
    SDKROOT=$(xcrun --sdk macosx --show-sdk-path)
    export SDKROOT BLOOD_CC=/usr/bin/clang
fi
export PATH
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for job in check lint test; do
    cp -R "$root/src" "$tmp/$job"
    (cd "$tmp/$job" && if blood "$job" > "$tmp/$job.log" 2>&1; then echo ok; else echo failed; fi > "$tmp/$job.status") &
done
wait
bad=0
for job in check lint test; do
    echo "== $job: $(cat "$tmp/$job.status")"
    tail -n 60 "$tmp/$job.log"
    [ "$(cat "$tmp/$job.status")" = ok ] || bad=1
done
exit $bad
