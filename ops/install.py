#!/usr/bin/env python3
"""Install the native Homebridge package and merge selected plugs on a Linux service host.

    install.py setup PACKAGE.tgz NODE [--sign-in]
    install.py install PACKAGE.tgz SETUP_DIR
    install.py update PACKAGE.tgz
    install.py remove

Backs up configuration, pairing data and existing plugin files. Leaves service restarts
and firewall policy to the operator.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = Path("/var/lib/homebridge")
BACKUPS = Path("/var/backups")
NAME = "homebridge-amazon-smart-plug-blood"
ALIAS = "AmazonSmartPlugs"
DISPLAY = "Amazon Smart Plugs"
TOKEN = "amazon-smart-plugs-token.json"
UI_FILES = {"homebridge-ui/" + path for path in ("amazon.mjs", "server.js", "public/settings.js",
                                                "public/index.html", "public/settings.css")}
UI_FILES |= {"node_modules/@homebridge/plugin-ui-utils/" + path for path in
             ("package.json", "LICENSE", "dist/index.js", "dist/server.js")}
BINARY = "smartplugs.node"
ID = re.compile(r"amzn1\.alexa\.endpoint\.[a-zA-Z0-9.-]{9,107}")


def backup():
    where = Path(tempfile.mkdtemp(dir=BACKUPS, prefix=time.strftime("amazon-smart-plugs-%Y%m%d-%H%M%S-")))
    archives = (ROOT / "local-plugins").glob(f"{NAME}-*.tgz")
    archive = where / "homebridge.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        for item in ("config.json", "package.json", "persist", "accessories", TOKEN,
                     *(p.name for p in ROOT.glob("amazon-smart-plugs-token-*.json")),
                     f"node_modules/{NAME}", *(str(p.relative_to(ROOT)) for p in archives)):
            if (ROOT / item).exists():
                tar.add(ROOT / item, item)
    with archive.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
    (where / "SHA256SUMS").write_text(f"{digest}  homebridge.tar.gz\n")
    print("Backup:", where)


def decode(contents, label):
    try:
        return json.loads(contents)
    except (ValueError, TypeError):
        sys.exit(f"Invalid JSON in {label}.")


def check_rows(rows):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 149:
        sys.exit("Choose between 1 and 149 plugs for a bridge.")
    seen = set()
    for index, row in enumerate(rows, 1):
        if not isinstance(row, dict):
            sys.exit(f"Invalid plug at position {index}.")
        name, endpoint = row.get("name"), row.get("endpointId")
        if (not isinstance(name, str) or not name.strip() or len(name.encode()) > 64
                or any(ord(ch) < 32 or ord(ch) == 127 for ch in name)):
            sys.exit(f"Invalid name for plug {index}.")
        if not isinstance(endpoint, str) or not ID.fullmatch(endpoint):
            sys.exit(f"Invalid Alexa endpoint ID for plug {index}.")
        if endpoint in seen:
            sys.exit(f"Duplicate Alexa endpoint ID for plug {index}.")
        seen.add(endpoint)


def new_bridge(config):
    used = json.dumps(config).upper()
    while (username := "0E:" + ":".join(f"{b:02X}" for b in secrets.token_bytes(5))) in used:
        pass
    for _ in range(100):
        port = 40000 + secrets.randbelow(20000)
        if str(port) in used:
            continue
        try:
            with socket.socket() as sock:
                sock.bind(("0.0.0.0", port))
        except OSError:
            continue
        return {"name": DISPLAY, "username": username, "port": port}
    sys.exit("No available child bridge port found.")


def matching(config):
    platforms = config.get("platforms", [])
    if not isinstance(platforms, list) or not all(isinstance(p, dict) for p in platforms):
        sys.exit("Check the platforms array in Homebridge config.json.")
    matches = [p for p in platforms if p.get("platform") in (ALIAS, f"{NAME}.{ALIAS}")]
    if len(matches) > 1:
        sys.exit("Keep all plugs in one Amazon Smart Plugs platform.")
    return matches[0] if matches else None


def configure(config, directory):
    selected = decode((directory / "plugs.json").read_bytes(), "plugs.json")
    check_rows(selected)
    token = decode((directory / "token.json").read_bytes(), "token.json")
    refresh = token.get("refreshToken") if isinstance(token, dict) else None
    if not isinstance(refresh, str) or not refresh.strip():
        sys.exit("Missing refresh token.")
    platform = matching(config)
    if platform is None:
        platform = {"platform": ALIAS, "name": DISPLAY, "plugs": [], "_bridge": new_bridge(config)}
        config.setdefault("platforms", []).append(platform)
    if platform.get("accountId"):
        sys.exit("Manage this sign-in in the Homebridge plugin settings.")
    if platform.get("tokenFile") and platform["tokenFile"] != str(ROOT / TOKEN):
        sys.exit("Custom tokenFile configured. Use the settings form to add plugs and update to replace only the package.")
    previous = platform.get("plugs", [])
    if previous != []:
        check_rows(previous)
    # The endpoint, never its name or position, identifies the physical device.
    merged = {row["endpointId"]: row for row in previous}
    for row in selected:
        key = row["endpointId"]
        merged[key] = {**merged.get(key, {}), "endpointId": key, "name": row["name"].strip()}
    platform["plugs"] = list(merged.values())
    check_rows(platform["plugs"])
    return (json.dumps({"version": 1, "domain": "amazon.com", "refreshToken": refresh}) + "\n").encode()


def unpack(package, stage):
    # Only use a trusted, locally built package. A native module runs as the service user.
    shutil.copyfile(package, stage / "archive.tgz")
    with tarfile.open(stage / "archive.tgz", "r:gz") as tar:
        members = tar.getmembers()
        required = {"package/package.json", f"package/{BINARY}", "package/config.schema.json", "package/README.md"}
        required.update("package/" + file for file in UI_FILES)
        names = {m.name for m in members}
        if (not required <= names or len(names) != len(members) or
                any(not m.isfile() or ".." in m.name or
                    (m.name not in required and not m.name.startswith("package/licenses/")) for m in members)):
            sys.exit("Unexpected package contents.")
        manifest = json.load(tar.extractfile("package/package.json"))
        schema = json.load(tar.extractfile("package/config.schema.json"))
        version = manifest.get("version")
        if (manifest.get("name") != NAME or manifest.get("main") != f"./{BINARY}"
                or manifest.get("os") != ["linux"] or manifest.get("cpu") != ["x64"]
                or schema.get("customUi") is not True or schema.get("pluginAlias") != ALIAS or schema.get("pluginType") != "platform"
                or not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)):
            sys.exit("Expected the Amazon Smart Plugs package for Linux x64.")
        tar.extractall(stage, filter="data")
    return version


def publish(changes, before, stage):
    # Save old paths on the same filesystem until every swap has succeeded.
    backup()
    previous = stage / "previous"
    previous.mkdir()
    swaps = []
    try:
        for index, (target, source) in enumerate(changes.items()):
            if target in before and target.read_bytes() != before[target]:
                sys.exit(f"{target.name} changed during installation. Retry with the new settings.")
            old = previous / str(index)
            if target.exists() or target.is_symlink():
                os.replace(target, old)
            swaps.append((target, source, old))
            if source is not None:
                os.replace(source, target)
    except BaseException:
        for target, source, old in reversed(swaps):
            if source is not None and (target.exists() or target.is_symlink()):
                os.replace(target, source)
            if old.exists() or old.is_symlink():
                os.replace(old, target)
        raise


def setup(package, node, sign_in=False):
    """Keep the token in service-owned storage. Only the installer needs administrator rights."""
    user = pwd.getpwnam("homebridge")
    config = decode((ROOT / "config.json").read_bytes(), "config.json")
    platform = matching(config)
    if platform and platform.get("accountId"):
        sys.exit("Manage this sign-in in the Homebridge plugin settings.")
    if platform and platform.get("tokenFile") and platform["tokenFile"] != str(ROOT / TOKEN):
        sys.exit("Custom tokenFile configured. Add plugs in the plugin settings.")
    if not (ROOT / "node_modules").is_dir() or not (ROOT / "package.json").is_file():
        sys.exit("Homebridge storage is incomplete.")
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".amazon-signin-") as folder:
        directory = Path(folder)
        helper = directory / "ops" / "amazon.mjs"
        for path in ("ops/amazon.mjs", "homebridge-ui/amazon.mjs"):
            item = directory / path
            item.parent.mkdir()
            item.parent.chmod(0o755)
            shutil.copyfile(Path(__file__).resolve().parents[1] / path, item)
            item.chmod(0o444)
        saved = ROOT / TOKEN
        if not sign_in and saved.exists():
            if saved.is_symlink() or not saved.is_file() or saved.stat().st_uid != user.pw_uid:
                sys.exit("Check the ownership of the saved sign-in file.")
            copy = directory / "token.json"
            shutil.copyfile(saved, copy)
            copy.chmod(0o600)
            os.chown(copy, user.pw_uid, user.pw_gid)
        if platform and platform.get("plugs"):
            check_rows(platform["plugs"])
            names = {p["endpointId"]: p["name"] for p in platform["plugs"]}
            (directory / "names.json").write_text(json.dumps(names))
            (directory / "names.json").chmod(0o444)
        os.chown(directory, user.pw_uid, user.pw_gid)
        result = subprocess.run(
            [node, str(helper), "setup", directory], cwd=directory,
            user=user.pw_uid, group=user.pw_gid, extra_groups=[],
            env={"HOME": str(ROOT), "PATH": os.defpath}, umask=0o077,
        )
        if result.returncode:
            sys.exit("Setup stopped. To sign in again, run npm run setup -- --sign-in.")
        if any((directory / item).is_symlink() for item in ("token.json", "plugs.json")):
            sys.exit("Invalid setup files.")
        apply("install", package, directory)


def apply(action, package=None, directory=None):
    config_path, manifest_path = ROOT / "config.json", ROOT / "package.json"
    before = {p: p.read_bytes() for p in (config_path, manifest_path)}
    config = decode(before[config_path], "config.json")
    manifest = decode(before[manifest_path], "package.json")
    platform = matching(config)
    target = ROOT / "node_modules" / NAME
    changes = {}
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".amazon-smart-plugs-") as folder:
        stage = Path(folder)
        if action == "remove":
            if platform is None and NAME not in manifest.get("dependencies", {}):
                sys.exit("Amazon Smart Plugs is not installed.")
            if platform is not None:
                config["platforms"].remove(platform)
                account = platform.get("accountId", "")
                if isinstance(account, str) and re.fullmatch(r"[a-f0-9]{32}", account):
                    changes[ROOT / f"amazon-smart-plugs-token-{account}.json"] = None
            manifest.get("dependencies", {}).pop(NAME, None)
            changes.update({target: None, ROOT / TOKEN: None})
        else:
            if action == "update" and platform is None:
                sys.exit("Install the platform and select plugs first.")
            user = pwd.getpwnam("homebridge")
            if action == "install":
                (stage / TOKEN).write_bytes(configure(config, Path(directory)))
                changes[ROOT / TOKEN] = stage / TOKEN
            version = unpack(package, stage)
            archive = ROOT / "local-plugins" / f"{NAME}-{version}.tgz"
            archive.parent.mkdir(exist_ok=True, mode=0o755)
            changes.update({archive: stage / "archive.tgz", target: stage / "package"})
            manifest.setdefault("dependencies", {})[NAME] = f"file:local-plugins/{archive.name}"
            for path in [*changes.values(), *(stage / "package").rglob("*")]:
                os.chown(path, user.pw_uid, user.pw_gid)
                os.chmod(path, 0o755 if path.is_dir() else (0o600 if path == stage / TOKEN else 0o644))
        for path, data in ((manifest_path, manifest), (config_path, config)):
            if data == json.loads(before[path]):
                continue
            info = path.stat()
            if path.is_symlink():
                sys.exit(f"The installer cannot replace a symlinked {path.name}.")
            indent = 4 if b'\n    "' in before[path] and b'\n  "' not in before[path] else 2
            part = stage / path.name
            part.write_text(json.dumps(data, indent=indent, ensure_ascii=False) + "\n")
            os.chown(part, info.st_uid, info.st_gid)
            os.chmod(part, info.st_mode & 0o777)
            changes[path] = part
        publish(changes, before, stage)
    if action == "remove":
        print("Removed Amazon Smart Plugs. Restart Homebridge.")
    else:
        current = matching(config)
        print(f"Installed {version} with {len(current.get('plugs', []))} plug(s). Restart Homebridge.")
        if current.get("_bridge", {}).get("port"):
            print("Child bridge TCP port:", current["_bridge"]["port"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    guided = actions.add_parser("setup", help="Sign in and select plugs interactively.")
    guided.add_argument("package")
    guided.add_argument("node", type=Path)
    guided.add_argument("--sign-in", action="store_true")
    install = actions.add_parser("install", help="Add selected plugs or update names, keeping the others.")
    install.add_argument("package")
    install.add_argument("directory")
    actions.add_parser("update", help="Replace only the native plugin.").add_argument("package")
    actions.add_parser("remove", help="Uninstall the entire platform and its stored token.")
    try:
        args = vars(parser.parse_args())
        if args["action"] == "setup":
            setup(args["package"], args["node"], args["sign_in"])
        else:
            apply(**args)
    except (OSError, tarfile.TarError, ValueError, KeyError) as error:
        sys.exit(f"Installation failed ({type(error).__name__}). Check the package, storage paths and permissions.")
