# Installation

The installer supports Linux x64 with Homebridge 2.6 or later in the 2.x series, Node.js 26.5 or later in the 26.x series, and Python 3.12+. It expects the standard `homebridge` service account and storage directory (`/var/lib/homebridge`).

## Install from source

Install [Blood](https://blood-lang.org/) 0.0.19, Clang, GCC and npm. Make sure `blood` is on your path or set `BLOOD_HOME` to the toolchain directory.

```sh
git clone https://github.com/brandonarrindell/homebridge-amazon-smart-plug-blood.git
cd homebridge-amazon-smart-plug-blood
npm run setup
```

Setup discovers plugs that are already in the Alexa app. Select one or more, then choose a name for each switch. The installer uses `sudo` to back up Homebridge and install the plugin.

Restart Homebridge and pair the **Amazon Smart Plugs** child bridge in Apple Home. Additional plugs use the same bridge.

To renew your Amazon sign-in, run `npm run setup -- --sign-in`.

## Uninstall

```sh
sudo python3 -I ops/install.py remove
```

Restart Homebridge, remove the bridge from Apple Home and [revoke Amazon access](../SECURITY.md).
