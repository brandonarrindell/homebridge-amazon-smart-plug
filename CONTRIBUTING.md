# Development

Use Node.js 26.5 or later in the 26.x series, [Blood](https://blood-lang.org/) 0.0.19, Clang and Python 3.12+. Linux x64 builds also require GCC.

```sh
npm ci --ignore-scripts
npm ci --prefix test --ignore-scripts
npm test
```

## Homebridge UI tests

The browser tests run Homebridge UI with temporary storage, a local npm registry and simulated Amazon responses. They need no Amazon account or physical devices.

```sh
npm ci --prefix test/ui --ignore-scripts
npm --prefix test/ui exec -- playwright install chromium
npm run test:ui
```

To use an existing Chromium installation, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to its executable.

## Package

`npm run package` builds a native archive for the current platform in `out/`. The archive includes the settings panel and its server dependency. Installation runs no build scripts.

The archive inherits `private: true` from the source manifest until release. Only the built archive contains the native plugin.
