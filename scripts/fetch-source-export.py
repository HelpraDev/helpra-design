#!/usr/bin/env python3
"""Download, verify and restore an immutable portable source archive.

Read the ready operation result as JSON on stdin. Never print its ticket URL.
"""
import argparse
from contextlib import contextmanager
import ctypes
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import shutil
import stat
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

MAX_ARCHIVE = 384 * 1024 * 1024
MAX_FILE = 64 * 1024 * 1024
MAX_ENTRIES = 60000
HASH = re.compile(r"^sha256:[a-f0-9]{64}$")
TICKET_PATH = re.compile(r"^/api/source-exports/(export-[a-f0-9]{64})/[0-9]{10,13}-[a-f0-9]{64}$")
ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$")


class TransferError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        raise TransferError("redirect rejected")


def timestamp(value):
    try:
        result = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if result.tzinfo is None:
            raise ValueError()
        return result.timestamp()
    except (AttributeError, ValueError, OverflowError) as error:
        raise TransferError("invalid expiry") from error


def descriptor(value, configured_origin):
    if isinstance(value, dict) and value.get("ok") is True:
        value = value.get("data")
    if not isinstance(value, dict) or value.get("state") != "ready":
        raise TransferError("export is not ready")
    ticket = value.get("download")
    if not isinstance(ticket, dict):
        raise TransferError("invalid ticket")
    url, sha, size = ticket.get("url"), value.get("sha256"), value.get("size")
    if not isinstance(url, str) or not isinstance(sha, str) or not HASH.fullmatch(sha) or type(size) is not int or not 0 < size <= MAX_ARCHIVE:
        raise TransferError("invalid descriptor")
    origin = urllib.parse.urlsplit(configured_origin)
    target = urllib.parse.urlsplit(url)
    matched = TICKET_PATH.fullmatch(target.path)
    if (origin.scheme != "https" or not origin.netloc or origin.username or origin.password
            or origin.path not in ("", "/") or origin.query or origin.fragment
            or target.scheme != "https" or target.netloc != origin.netloc or target.username or target.password
            or target.query or target.fragment or not matched or matched.group(1) != value.get("exportId")
            or not isinstance(value.get("contentRevision"), str) or not HASH.fullmatch(value["contentRevision"])
            or not isinstance(value.get("reviewSnapshotDigest"), str) or not HASH.fullmatch(value["reviewSnapshotDigest"])):
        raise TransferError("download origin or path rejected")
    issued_deadline = timestamp(ticket.get("expiresAt")) + 300
    package_deadline = timestamp(value.get("expiresAt"))
    if time.time() >= timestamp(ticket.get("expiresAt")):
        raise TransferError("ticket expired")
    return url, sha, size, min(issued_deadline, package_deadline)


@contextmanager
def locked_partial(part):
    flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(part, flags, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with os.fdopen(fd, "r+b", closefd=False) as output:
            yield output
    finally:
        os.close(fd)


def partial_state(output, part):
    info = os.fstat(output.fileno())
    named = os.stat(part, follow_symlinks=False)
    if (not stat.S_ISREG(info.st_mode) or not stat.S_ISREG(named.st_mode) or info.st_nlink != 1
            or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077
            or (info.st_dev, info.st_ino) != (named.st_dev, named.st_ino)):
        raise TransferError("unsafe partial file")
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def download(value, configured_origin, output, part):
    url, sha, size, deadline = descriptor(value, configured_origin)
    offset = partial_state(output, part)[5]
    if offset > size:
        raise TransferError("unsafe partial file")
    output.seek(offset)
    if offset < size:
        headers = {"If-Match": f'"{sha}"'}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        request = urllib.request.Request(url, headers=headers, method="GET")
        opener = urllib.request.build_opener(NoRedirect())
        def deadline_expired(_signum, _frame):
            raise TransferError("download deadline exceeded")
        previous = signal.signal(signal.SIGALRM, deadline_expired)
        signal.setitimer(signal.ITIMER_REAL, max(0.001, deadline - time.time()))
        try:
            with opener.open(request, timeout=30) as response:
                receive(response, output, offset, size, sha, deadline)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0); signal.signal(signal.SIGALRM, previous)
    output.flush(); os.fsync(output.fileno())
    before = partial_state(output, part)
    if before[5] != size:
        raise TransferError("archive size mismatch")
    output.seek(0); digest = hashlib.sha256()
    while data := output.read(65536):
        digest.update(data)
    if partial_state(output, part) != before or "sha256:" + digest.hexdigest() != sha:
        raise TransferError("archive hash mismatch")
    return before


def receive(response, output, offset, size, sha, deadline):
    expected_status = 206 if offset else 200
    if response.status != expected_status or response.headers.get("ETag") != f'"{sha}"' or response.headers.get("Content-Length") != str(size - offset):
        raise TransferError("download response mismatch")
    if offset and response.headers.get("Content-Range") != f"bytes {offset}-{size - 1}/{size}":
        raise TransferError("download range mismatch")
    while offset < size:
        if time.time() >= deadline:
            raise TransferError("download deadline exceeded")
        data = response.read(min(65536, size - offset))
        if not data:
            raise TransferError("download incomplete")
        output.write(data); offset += len(data)
    output.flush(); os.fsync(output.fileno())


def safe_name(name):
    if not isinstance(name, str) or not name or len(name) > 1032 or "\\" in name or any(ord(c) < 32 for c in name):
        raise TransferError("invalid member path")
    decoded = name
    for _ in range(len(name)):
        if re.search(r"%(?![a-fA-F0-9]{2})", decoded):
            raise TransferError("invalid member path")
        next_value = urllib.parse.unquote(decoded, errors="strict")
        if next_value == decoded:
            break
        decoded = next_value
    if decoded.startswith("/") or re.match(r"^[A-Za-z]:", decoded) or any(part in ("", ".", "..") for part in decoded.split("/")):
        raise TransferError("invalid member path")
    return name


def commit_directory(source, destination):
    libc = ctypes.CDLL(None, use_errno=True)
    source = os.fsencode(source)
    destination = os.fsencode(destination)
    if sys.platform == "darwin":
        rename = getattr(libc, "renamex_np", None)
        arguments = (source, destination, 0x00000004)  # RENAME_EXCL
        argument_types = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    else:
        rename = getattr(libc, "renameat2", None)
        arguments = (-100, source, -100, destination, 1)  # AT_FDCWD, RENAME_NOREPLACE
        argument_types = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    if rename is None:
        raise TransferError("atomic no-replace rename unavailable")
    rename.argtypes = argument_types
    rename.restype = ctypes.c_int
    if rename(*arguments) != 0:
        raise TransferError("destination unavailable")


def restore(source, destination, expected, check_source):
    destination = Path(destination)
    if destination.exists() or destination.is_symlink():
        raise TransferError("destination already exists")
    check_source()
    staging = Path(tempfile.mkdtemp(prefix=".source-export-", dir=destination.parent))
    try:
        with zipfile.ZipFile(source) as archive:
            infos = archive.infolist()
            if not infos or len(infos) > MAX_ENTRIES:
                raise TransferError("archive entry count invalid")
            entries = {}
            for info in infos:
                name = safe_name(info.filename)
                mode = stat.S_IFMT(info.external_attr >> 16)
                if name in entries or info.is_dir() or mode not in (0, stat.S_IFREG) or info.compress_type != zipfile.ZIP_STORED or info.file_size > MAX_FILE or info.flag_bits & 1:
                    raise TransferError("unsafe archive entry")
                entries[name] = info
            manifest_info = entries.get("export-manifest.json")
            if not manifest_info:
                raise TransferError("manifest missing")
            manifest = json.loads(archive.read(manifest_info))
            keys = {"schemaVersion", "kind", "projectId", "contentRevision", "reviewSnapshotDigest", "threadVersions", "historyRevisions", "files"}
            if (not isinstance(manifest, dict) or set(manifest) != keys or manifest.get("schemaVersion") != 1
                    or manifest.get("kind") != "helpra-portable-source" or not isinstance(manifest.get("files"), list)
                    or not isinstance(manifest.get("projectId"), str) or not ID.fullmatch(manifest["projectId"])
                    or not isinstance(manifest.get("contentRevision"), str) or not HASH.fullmatch(manifest["contentRevision"])
                    or not isinstance(manifest.get("reviewSnapshotDigest"), str) or not HASH.fullmatch(manifest["reviewSnapshotDigest"])
                    or not isinstance(manifest.get("historyRevisions"), list) or not isinstance(manifest.get("threadVersions"), list)):
                raise TransferError("manifest invalid")
            revisions, threads = manifest["historyRevisions"], manifest["threadVersions"]
            if (len(revisions) > MAX_ENTRIES or any(not isinstance(item, str) or not HASH.fullmatch(item) for item in revisions)
                    or len(set(revisions)) != len(revisions) or manifest["contentRevision"] not in revisions
                    or len(threads) > MAX_ENTRIES or any(not isinstance(item, dict) or set(item) != {"id", "version"}
                       or not isinstance(item["id"], str) or not ID.fullmatch(item["id"])
                       or type(item["version"]) is not int or item["version"] < 1 for item in threads)):
                raise TransferError("manifest identity invalid")
            if expected is not None and (manifest["contentRevision"] != expected.get("contentRevision")
                                         or manifest["reviewSnapshotDigest"] != expected.get("reviewSnapshotDigest")):
                raise TransferError("manifest identity mismatch")
            expected = {}
            for item in manifest["files"]:
                if not isinstance(item, dict) or set(item) != {"path", "size", "sha256"}:
                    raise TransferError("manifest member invalid")
                name = safe_name(item["path"])
                if not name.startswith("project/") or name in expected or type(item["size"]) is not int or not 0 <= item["size"] <= MAX_FILE or not isinstance(item["sha256"], str) or not HASH.fullmatch(item["sha256"]):
                    raise TransferError("manifest member invalid")
                expected[name] = item
            if set(entries) != set(expected) | {"export-manifest.json"} or sum(item["size"] for item in expected.values()) > MAX_ARCHIVE:
                raise TransferError("manifest membership mismatch")
            review = [{"path": item["path"], "size": item["size"], "sha256": item["sha256"]}
                      for item in expected.values() if item["path"].startswith("project/.system/review/")]
            review_bytes = json.dumps(review, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if "sha256:" + hashlib.sha256(review_bytes).hexdigest() != manifest["reviewSnapshotDigest"]:
                raise TransferError("review snapshot digest mismatch")
            for name, item in expected.items():
                info = entries[name]
                if info.file_size != item["size"]:
                    raise TransferError("member size mismatch")
                relative = PurePosixPath(name).relative_to("project")
                target = staging.joinpath(*relative.parts)
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                digest = hashlib.sha256(); count = 0
                with os.fdopen(fd, "wb") as output, archive.open(info) as source:
                    while data := source.read(65536):
                        count += len(data)
                        if count > item["size"]:
                            raise TransferError("member size mismatch")
                        output.write(data); digest.update(data)
                    output.flush(); os.fsync(output.fileno())
                if count != item["size"] or "sha256:" + digest.hexdigest() != item["sha256"]:
                    raise TransferError("member hash mismatch")
        check_source()
        commit_directory(staging, destination)
    finally:
        if staging.exists():
            shutil.rmtree(staging)


def download_and_restore(value, configured_origin, part, destination):
    with locked_partial(part) as output:
        verified = download(value, configured_origin, output, part)
        expected = value.get("data") if isinstance(value, dict) and value.get("ok") is True else value
        def check_source():
            if partial_state(output, part) != verified:
                raise TransferError("archive changed after verification")
        restore(output, destination, expected, check_source)


def main():
    parser = argparse.ArgumentParser(description="Verify and restore a portable source export from a ready descriptor on stdin.")
    parser.add_argument("--origin", required=True, help="Exact configured HTTPS control origin")
    parser.add_argument("--destination", required=True, help="New local project directory")
    args = parser.parse_args()
    destination = Path(args.destination).absolute()
    if destination.exists() or destination.is_symlink() or not destination.parent.is_dir() or destination.parent.resolve(strict=True) != destination.parent:
        raise TransferError("destination unavailable")
    part = destination.parent / (destination.name + ".download.part")
    value = json.load(sys.stdin)
    download_and_restore(value, args.origin, part, destination)
    print("Verified portable project is ready to open; the downloaded archive is retained.")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Export download or verification failed; retain the partial file for a new ticket.", file=sys.stderr)
        sys.exit(1)
