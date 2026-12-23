"""Exercise the installer in a temporary tree, without privileges or a real Homebridge."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / "ops" / "install.py"
spec = importlib.util.spec_from_file_location("installer", source)
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)
LAMP = {"name": "Desk Lamp", "endpointId": "amzn1.alexa.endpoint.00000000-0000-0000-0000-000000000001"}
FAN = {"name": "Fan", "endpointId": "amzn1.alexa.endpoint.00000000-0000-0000-0000-000000000002"}


class InstallerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.root = self.base / "homebridge"
        self.backups = self.base / "backups"
        self.backups.mkdir()
        (self.root / "node_modules").mkdir(parents=True)
        (self.root / "persist").mkdir()
        (self.root / "persist" / "pairing").write_text("unchanged")
        self.config = self.root / "config.json"
        self.package = self.root / "package.json"
        self.initial = {"platforms": [{"platform": "Other"}], "accessories": [{"accessory": "Existing"}]}
        self.config.write_text(json.dumps(self.initial))
        self.package.write_text(json.dumps({"dependencies": {"other": "file:local-plugins/other.tgz"}}))
        self.token = self.base / "token.json"
        self.token.write_text(json.dumps({"refreshToken": "test-only"}))
        self.selection = self.base / "plugs.json"
        self.selection.write_text(json.dumps([LAMP]))
        self.installed_token = self.root / installer.TOKEN
        self.archive = self.base / "package.tgz"
        self.enterContext(patch.multiple(installer, ROOT=self.root, BACKUPS=self.backups))
        self.enterContext(patch.object(installer.pwd, "getpwnam", return_value=pwd.getpwuid(os.getuid())))
        self.output = self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.make_package()

    def make_package(self, version="1.0.0", extra=None):
        manifest = {"name": installer.NAME, "main": "./smartplugs.node", "version": version,
                    "os": ["linux"], "cpu": ["x64"]}
        files = {"package/package.json": json.dumps(manifest).encode(), "package/smartplugs.node": b"fixture",
                 "package/README.md": b"fixture",
                 "package/licenses/ISC.txt": b"fixture", "package/config.schema.json": source.parents[1].joinpath("config.schema.json").read_bytes()}
        files.update({"package/" + name: b"fixture" for name in installer.UI_FILES})
        if extra:
            files[extra] = b"unexpected"
        with tarfile.open(self.archive, "w:gz") as tar:
            for name, content in files.items():
                item = tarfile.TarInfo(name)
                item.size = len(content)
                tar.addfile(item, io.BytesIO(content))

    def install(self, rows):
        self.selection.write_text(json.dumps(rows))
        installer.apply("install", self.archive, self.base)
        return installer.matching(json.loads(self.config.read_text()))

    def guided(self, answers, sign_in=False):
        # Substitute only the OS user change and Amazon network. Run the actual prompts.
        command = subprocess.run
        fake = (source.parents[1] / "test/fixtures/alexa.mjs").as_uri()
        bootstrap = self.base / "offline.mjs"
        bootstrap.write_text(f'import {{ household }} from "{fake}"; globalThis.fetch = household;')
        node = shutil.which("node")
        self.assertIsNotNone(node)

        def launch(args, **options):
            self.assertEqual(options["user"], os.getuid())
            self.assertEqual(options["group"], os.getgid())
            self.assertEqual(options["extra_groups"], [])
            self.assertEqual(options["umask"], 0o077)
            self.assertEqual(args[0], node)
            result = command([node, "--import", bootstrap, *args[1:]], cwd=options["cwd"],
                             env=options["env"], text=True, input=answers, capture_output=True, timeout=10)
            self.assertNotRegex(result.stdout + result.stderr, "example-code|mock-sign-in|mock-csrf|amzn1.alexa.endpoint")
            self.prompts = result.stdout
            return result

        with patch.object(installer.subprocess, "run", side_effect=launch):
            try:
                installer.setup(self.archive, node, sign_in)
            finally:
                self.assertEqual(list(self.root.glob(".amazon-signin-*")), [])
        return installer.matching(json.loads(self.config.read_text()))

    def test_guided_setup_reuses_sign_in_names_and_pairing(self):
        landing = "https://www.amazon.com/ap/maplanding?openid.oa2.authorization_code=example-code\n"
        first = self.guided(landing + "1\nReading Lamp\n")
        self.assertIn("/ap/signin?", self.prompts)
        self.assertEqual([p["name"] for p in first["plugs"]], ["Reading Lamp"])
        more = self.guided("all\n\nDesk Light\n\n")
        self.assertNotIn("/ap/signin?", self.prompts)
        self.assertEqual([p["name"] for p in more["plugs"]], ["Reading Lamp", "Desk Light", "Fan"])
        self.assertEqual(first["_bridge"], more["_bridge"])
        renewed = self.guided(landing + "3\n\n", sign_in=True)
        self.assertIn("/ap/signin?", self.prompts)
        self.assertEqual(more, renewed)
        self.assertEqual(self.installed_token.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("mock-sign-in", self.config.read_text())

    def test_interrupted_setup_leaves_prior_configuration_and_token_intact(self):
        self.install([FAN])
        before = {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        with self.assertRaisesRegex(SystemExit, "Setup stopped"):
            self.guided("1,3\nLamp\n")
        self.assertEqual(before, {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()})
        self.assertEqual(len(list(self.backups.iterdir())), 1)

    def test_add_and_rename_plugs_without_replacing_the_bridge(self):
        first = self.install([LAMP])
        self.assertEqual(first["plugs"], [LAMP])
        self.assertEqual(first["_bridge"]["name"], "Amazon Smart Plugs")
        self.assertTrue(first["_bridge"]["port"])
        second = self.install([FAN])
        self.assertEqual(second["_bridge"], first["_bridge"])
        self.assertEqual(second["plugs"], [LAMP, FAN])
        new_name = dict(LAMP, name="Reading Lamp")
        renamed = self.install([FAN, new_name])
        self.assertEqual(renamed["plugs"], [new_name, FAN])
        self.assertEqual(renamed["_bridge"], first["_bridge"])
        self.assertEqual(len(json.loads(self.config.read_text())["platforms"]), 2)
        self.assertEqual(self.install([new_name, FAN]), renamed)
        self.assertNotIn("test-only", self.output.getvalue())
        self.assertNotIn("amzn1.", self.output.getvalue())

    def test_install_update_and_remove(self):
        self.install([LAMP, FAN])
        configured = self.config.read_bytes()
        token = self.installed_token.read_bytes()
        self.assertEqual(self.installed_token.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(token)["refreshToken"], "test-only")
        self.assertNotIn(b"test-only", configured)
        package_file = self.root / json.loads(self.package.read_text())["dependencies"][installer.NAME].removeprefix("file:")
        self.assertEqual(package_file.read_bytes(), self.archive.read_bytes())
        installer.apply("update", package_file)
        self.assertEqual(self.config.read_bytes(), configured)
        self.assertEqual(self.installed_token.read_bytes(), token)
        installer.apply("remove")
        self.assertEqual(json.loads(self.config.read_text()), self.initial)
        self.assertEqual(json.loads(self.package.read_text())["dependencies"], {"other": "file:local-plugins/other.tgz"})
        self.assertEqual((self.root / "persist" / "pairing").read_text(), "unchanged")
        self.assertFalse(self.installed_token.exists())
        self.assertFalse((self.root / "node_modules" / installer.NAME).exists())
        backups = list(self.backups.iterdir())
        self.assertEqual(len(backups), 3)
        for folder in backups:
            self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
            with tarfile.open(folder / "homebridge.tar.gz") as tar:
                self.assertIn("persist/pairing", tar.getnames())

    def test_ui_sign_in_survives_updates_and_is_backed_up_before_removal(self):
        self.install([LAMP])
        config = json.loads(self.config.read_text())
        account = "a" * 32
        installer.matching(config)["accountId"] = account
        self.config.write_text(json.dumps(config))
        managed = self.root / f"amazon-smart-plugs-token-{account}.json"
        self.installed_token.rename(managed)
        with self.assertRaisesRegex(SystemExit, "plugin settings"):
            self.install([FAN])
        installer.apply("update", self.archive)
        self.assertEqual(json.loads(self.config.read_text()), config)
        self.assertTrue(managed.exists())
        before = set(self.backups.iterdir())
        installer.apply("remove")
        self.assertFalse(managed.exists())
        folder, = set(self.backups.iterdir()) - before
        with tarfile.open(folder / "homebridge.tar.gz") as tar:
            self.assertIn(managed.name, tar.getnames())
        self.assertEqual(json.loads(self.config.read_text()), self.initial)

    def test_invalid_inputs_leave_storage_untouched(self):
        for rows in [[], [LAMP, LAMP], [None], [dict(LAMP, name="  ")], [dict(LAMP, name="a" * 65)],
                     [dict(LAMP, endpointId="invalid")], [dict(LAMP, endpointId=7)]]:
            with self.subTest(rows=rows), self.assertRaises(SystemExit):
                self.install(rows)
        for options in ({"version": "../bad"}, {"extra": "package/unexpected.js"}, {"extra": "package/licenses/../bad"}):
            self.make_package(**options)
            with self.assertRaises(SystemExit):
                self.install([LAMP])
        self.make_package()
        self.token.write_text('{"refreshToken": ""}')
        with self.assertRaises(SystemExit):
            self.install([LAMP])
        self.assertEqual(json.loads(self.config.read_text()), self.initial)
        self.assertEqual(list(self.backups.iterdir()), [])
        self.assertFalse((self.root / "local-plugins").exists())
        self.assertFalse(self.installed_token.exists())

    def test_conflicting_edit_rolls_back_only_the_installers_changes(self):
        self.install([LAMP])
        before = {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        self.token.write_text('{"refreshToken": "different-test-value"}')
        self.make_package(version="1.1.0")
        newer = json.loads(self.config.read_text())
        newer["accessories"].append({"accessory": "ConcurrentEdit"})
        backup = installer.backup

        def simultaneous_edit():
            backup()
            self.config.write_text(json.dumps(newer))

        with patch.object(installer, 'backup', simultaneous_edit), self.assertRaisesRegex(SystemExit, 'changed'):
            self.install([FAN])
        self.assertEqual(json.loads(self.config.read_text()), newer)
        self.assertEqual({p: p.read_bytes() for p in self.root.rglob("*") if p.is_file() and p != self.config},
                         {p: data for p, data in before.items() if p != self.config})


if __name__ == "__main__":
    unittest.main()
