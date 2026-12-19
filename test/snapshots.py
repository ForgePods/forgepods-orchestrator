"""Run with PYTHONPATH=storage against a dedicated loopback Moto S3 server."""
import io
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import uuid

import boto3
from botocore.exceptions import ClientError

from archive import unpack
from snapshot import Store, run


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.volume = Path(temp.name)
        self.root = self.volume / "files"
        client = boto3.client("s3", endpoint_url="http://127.0.0.1:25896",
                              aws_access_key_id="test", aws_secret_access_key="test",
                              region_name="us-east-1")
        bucket = "fp-test-" + uuid.uuid4().hex
        client.create_bucket(Bucket=bucket)
        self.store = Store(client, f"s3://{bucket}/code/{uuid.uuid4()}/")
        client.put_object(Bucket=bucket, Key=self.store.prefix + "main.js", Body=b"hello")
        self.store.restore(self.volume)

    def reopen(self):
        shutil.rmtree(self.root)
        (self.volume / "restored").unlink()
        self.store.restore(self.volume)

    def test_git_and_files(self):
        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c",
                "user.email=fixture@example.test", *args], cwd=self.root)
        git("init", "-q")
        git("add", "main.js")
        git("commit", "-qm", "first")
        git("branch", "feature")
        (self.root / "main.js").write_bytes(b"stash")
        git("stash", "push", "-q")
        head = git("rev-parse", "HEAD")
        stash = git("rev-parse", "stash")
        (self.root / "empty").mkdir()
        for folder in ["build", "dist", "node_modules"]:
            (self.root / folder).mkdir()
            (self.root / folder / "nested").write_bytes(b"\0\xff")
        (self.root / "launch").symlink_to("main.js")
        (self.root / "broken").symlink_to("../missing")
        (self.root / "main.js").chmod(0o755)
        git("add", "main.js")
        self.store.save(self.root, "auto")
        (self.root / "main.js").write_bytes(b"world")
        run(self.store, self.volume, "stop", 1)
        self.reopen()
        self.assertEqual(git("rev-parse", "feature"), head)
        self.assertEqual(git("rev-parse", "stash"), stash)
        self.assertEqual(git("show", ":main.js"), b"hello")
        git("fsck", "--full")
        self.assertEqual((self.root / "launch").read_bytes(), b"world")
        self.assertEqual(os.readlink(self.root / "broken"), "../missing")
        self.assertEqual((self.root / "main.js").stat().st_mode & 0o777, 0o755)
        self.assertTrue((self.root / "empty").is_dir())
        self.assertEqual((self.root / "node_modules/nested").read_bytes(), b"\0\xff")

    def test_recovery_and_retention(self):
        for i in range(12):
            (self.root / "main.js").write_text(str(i))
            self.store.save(self.root, "stop")
        (self.root / "main.js").unlink()
        for i in range(5):
            (self.root / "x").write_text(str(i))
            self.store.save(self.root, "auto")
        history, _ = self.store.history()
        self.assertEqual(len(history), 13)
        self.reopen()
        self.assertFalse((self.root / "main.js").exists())
        target = history[-1]["id"]
        archive = self.volume / "export.tar.gz"
        self.store.recover(target, archive)
        with tarfile.open(archive) as exported:
            self.assertEqual(exported.extractfile("main.js").read(), b"2")
        self.store.recover(target)
        self.reopen()
        self.assertEqual((self.root / "main.js").read_text(), "2")
        self.assertFalse((self.root / "x").exists())

    def test_failure_does_not_publish(self):
        self.store.save(self.root, "stop")
        previous, etag = self.store.history()
        (self.root / "main.js").write_text("changed")
        with patch.object(self.store, "publish", side_effect=OSError("interrupted")):
            with self.assertRaises(OSError):
                run(self.store, self.volume, "stop", 1)
        self.assertEqual(self.store.history(), (previous, etag))
        self.assertTrue((self.volume / "restored").exists())
        self.store.save(self.root, "stop")
        with self.assertRaises(ClientError):
            self.store.publish(previous[0], previous, etag)
        self.reopen()
        self.assertEqual((self.root / "main.js").read_text(), "changed")

    def test_no_partial_restore_or_stale_fallback(self):
        sig = self.store.save(self.root, "auto")
        self.assertEqual(sig, self.store.save(self.root, "auto", sig))
        self.store.save(self.root, "stop")
        history, _ = self.store.history()
        self.assertEqual(len(history), 1)
        record = history[0]
        self.store.s3.put_object(Bucket=self.store.bucket, Key=self.store.key(record),
                                 Body=b"x" * record["compressed"])
        with self.assertRaises(ValueError):
            self.reopen()
        self.assertFalse((self.volume / "restored").exists())
        self.assertFalse(self.root.exists())
        run(self.store, self.volume, "stop", 1)
        self.assertEqual(self.store.history()[0], history)

    def test_interrupted_legacy_import(self):
        store = Store(self.store.s3, f"s3://{self.store.bucket}/code/{uuid.uuid4()}/")
        store.s3.put_object(Bucket=store.bucket, Key=store.prefix + "folder/item", Body=b"legacy")
        with tempfile.TemporaryDirectory() as volume:
            with patch.object(store, "publish", side_effect=OSError("interrupted")):
                with self.assertRaises(OSError):
                    store.restore(Path(volume))
            self.assertFalse((Path(volume) / "restored").exists())
            store.restore(Path(volume))
            self.assertEqual((Path(volume) / "files/folder/item").read_bytes(), b"legacy")

    def test_invalid_paths(self):
        for path in ["../outside", "/absolute", "link/inside"]:
            with self.subTest(path=path), io.BytesIO() as buf, tempfile.TemporaryDirectory() as parent:
                root = Path(parent) / "empty"
                root.mkdir()
                with tarfile.open(fileobj=buf, mode="w:gz") as tar:
                    for name in ["link", path]:
                        member = tarfile.TarInfo(name)
                        member.type = tarfile.SYMTYPE
                        member.linkname = ".."
                        tar.addfile(member)
                buf.seek(0)
                with self.assertRaises(ValueError):
                    unpack(buf, root)
                self.assertFalse((Path(parent) / "inside").is_symlink())


if __name__ == "__main__":
    unittest.main()
