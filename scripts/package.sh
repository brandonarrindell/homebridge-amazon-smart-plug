#!/bin/sh
# Create a locally installable archive for the current host. Never publish automatically.
set -eu
cd "$(dirname "$0")/.."
sh scripts/build.sh "$@"
platform=$(node -p 'process.platform + "-" + process.arch')
npm pack --ignore-scripts --pack-destination out "./out/$platform"
