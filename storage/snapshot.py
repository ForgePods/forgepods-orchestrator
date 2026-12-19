"""Storage-only process. The editor has neither this image nor its S3 credentials."""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
import uuid

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from archive import MAX_ARCHIVE, MAX_BYTES, MAX_ENTRIES, child, pack, unpack, walk

RESERVED = ".forgepods-snapshots-v1/"
KEEP = {"auto": 3, "stop": 10}


def digest(file):
    file.seek(0)
    result = hashlib.file_digest(file, "sha256").digest()
    file.seek(0)
    return base64.b64encode(result).decode()


class Store:
    def __init__(self, client, uri):
        match = re.fullmatch(r"s3://([a-z0-9.-]+)/code/([a-f0-9-]+)/", uri)
        if not match or str(uuid.UUID(match[2])) != match[2]:
            raise ValueError("invalid workspace location")
        self.s3 = client
        self.bucket = match[1]
        self.prefix = f"code/{match[2]}/"
        self.base = self.prefix + RESERVED
        self.index = self.base + "history.json"

    def key(self, record):
        return self.base + str(uuid.UUID(record["id"])) + ".tar.gz"

    def history(self):
        try:
            obj = self.s3.get_object(Bucket=self.bucket, Key=self.index)
        except ClientError as exc:
            if exc.response["Error"]["Code"] == "NoSuchKey":
                return [], None
            raise
        with obj["Body"] as body:
            index = json.loads(body.read(32768))
        if index == {"importing": True}:
            return [], obj["ETag"]
        history = index
        if not isinstance(history, list) or not history or obj["ContentLength"] > 32768:
            raise ValueError("invalid snapshot index")
        for item in history:
            self.key(item)
            if item["kind"] not in KEEP or not item["sha256"]:
                raise ValueError("invalid snapshot record")
        return history, obj["ETag"]

    def publish(self, record, history, etag):
        # Only switch the head after a complete upload. Never prune on a lost race.
        keep, expired = [], []
        remaining = KEEP.copy()
        for item in [record] + [r for r in history if r["id"] != record["id"]]:
            kind = item["kind"]
            remaining[kind] -= 1
            (keep if remaining[kind] >= 0 else expired).append(item)
        guard = {"IfMatch": etag} if etag else {"IfNoneMatch": "*"}
        self.s3.put_object(Bucket=self.bucket, Key=self.index, Body=json.dumps(keep).encode(),
                           ContentType="application/json", **guard)
        for item in expired:
            try:
                self.s3.delete_object(Bucket=self.bucket, Key=self.key(item))
            except Exception:
                print("Snapshot cleanup deferred", file=sys.stderr)

    def save(self, root, kind, previous=None):
        if previous is not None and walk(root)[0] == previous:
            return previous
        history, etag = self.history()
        if etag is None:
            # A crash between the first blob and the first index must leave legacy
            # import retryable. A missing index after migration is still an error.
            init = self.s3.put_object(Bucket=self.bucket, Key=self.index,
                                      Body=b'{"importing":true}', IfNoneMatch="*")
            etag = init["ETag"]
        with tempfile.TemporaryFile() as file:
            signature, used = pack(root, file)
            size = file.tell()
            checksum = digest(file)
            if history and history[0]["sha256"] == checksum:
                record = history[0].copy()
                if kind == "auto":
                    return signature
                # Before releasing the PVC, check the remote copy still exists and matches.
                file.truncate(0)
                self.download(record, file)
                if record["kind"] == "stop":
                    return signature
                record["kind"] = "stop"
            else:
                record = dict(id=str(uuid.uuid4()), kind=kind, bytes=used, compressed=size,
                              sha256=checksum, created=datetime.now(timezone.utc).isoformat())
                self.s3.put_object(Bucket=self.bucket, Key=self.key(record), Body=file,
                                   IfNoneMatch="*", ChecksumSHA256=checksum)
            self.publish(record, history, etag)
        return signature

    def download(self, record, file):
        obj = self.s3.get_object(Bucket=self.bucket, Key=self.key(record))
        with obj["Body"] as body:
            if obj["ContentLength"] != record["compressed"] or obj["ContentLength"] > MAX_ARCHIVE:
                raise ValueError("invalid archive size")
            shutil.copyfileobj(body, file, 1024 * 1024)
        if digest(file) != record["sha256"]:
            raise ValueError("snapshot checksum mismatch")

    def legacy(self, root, importing):
        # Import pre-snapshot workspaces and launcher-created starter files once.
        used = count = 0
        pages = self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=self.prefix)
        for page in pages:
            for item in page.get("Contents", []):
                relative = item["Key"].removeprefix(self.prefix)
                if relative.startswith(RESERVED):
                    if importing and (item["Key"] == self.index or re.fullmatch(
                            r"[0-9a-f-]{36}\.tar\.gz", relative.removeprefix(RESERVED))):
                        continue
                    raise ValueError("snapshot data without an index requires recovery")
                if relative.endswith("/"):
                    continue
                used += item["Size"]
                count += 1
                if count > MAX_ENTRIES or used > MAX_BYTES:
                    raise ValueError("legacy workspace exceeds capacity")
                dest = child(root, relative)
                dest.parent.mkdir(parents=True, exist_ok=True)
                obj = self.s3.get_object(Bucket=self.bucket, Key=item["Key"])
                with obj["Body"] as body, dest.open("xb") as out:
                    shutil.copyfileobj(body, out)

    def restore(self, volume):
        marker = volume / "restored"
        root = volume / "files"
        if marker.is_file():
            if not root.is_dir() or root.is_symlink():
                raise ValueError("missing project on restored volume")
            return
        # No editor can mount files until the init container exits successfully.
        stage = volume / ".snapshot-restore"
        if stage.exists():
            shutil.rmtree(stage)
        if root.exists():
            if not (volume / ".snapshot-ready").is_file():
                raise ValueError("refusing to overwrite unmarked workspace")
            (volume / ".snapshot-ready").replace(marker)
            return
        stage.mkdir(mode=0o700)
        history, etag = self.history()
        if history:
            with tempfile.TemporaryFile() as file:
                self.download(history[0], file)
                unpack(file, stage)
        else:
            self.legacy(stage, importing=etag is not None)
            # Keep the pre-edit starter or migrated files as a recovery point.
            self.save(stage, "stop")
        ready = volume / ".snapshot-ready"
        ready.touch()
        stage.rename(root)
        ready.replace(marker)

    def recover(self, version, export=None):
        history, etag = self.history()
        record = next((r for r in history if r["id"] == version), None)
        if not record:
            raise ValueError("unknown snapshot")
        with tempfile.TemporaryFile() as file:
            self.download(record, file)
            if export:
                with export.open("xb") as dest:
                    shutil.copyfileobj(file, dest)
            else:
                self.publish({**record, "kind": "stop"}, history, etag)


def run(store, volume, action, interval):
    if action == "restore":
        store.restore(volume)
    elif action == "stop":
        if (volume / "restored").is_file():
            store.save(volume / "files", "stop")
        elif (volume / "files").exists() and not (volume / ".snapshot-ready").exists():
            raise ValueError("cannot safely discard unmarked project")
    else:
        if not (volume / "restored").is_file():
            raise ValueError("workspace has not finished restoring")
        signature = None
        while True:
            try:
                signature = store.save(volume / "files", "auto", signature)
            except Exception as exc:
                # Do not log customer paths, file contents or credentials.
                print(f"Autosave failed ({type(exc).__name__}), retrying", file=sys.stderr)
            time.sleep(interval)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["restore", "sync", "stop", "history", "recover", "export"])
    parser.add_argument("--version")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--interval", type=int, default=60)
    args = parser.parse_args()
    if args.interval < 1 or (args.action == "export" and not args.output):
        parser.error("invalid interval or missing export path")
    os.umask(0o077)
    client = boto3.client("s3", region_name=os.environ["AWS_REGION"],
                          config=Config(retries={"mode": "standard", "max_attempts": 4}))
    store = Store(client, os.environ["WORKSPACE_S3_URI"])
    if args.action == "history":
        print(json.dumps(store.history()[0], indent=2))
    elif args.action in ("recover", "export"):
        store.recover(args.version, args.output if args.action == "export" else None)
    else:
        run(store, Path("/data"), args.action, args.interval)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Snapshot operation failed ({type(exc).__name__})", file=sys.stderr)
        sys.exit(1)
