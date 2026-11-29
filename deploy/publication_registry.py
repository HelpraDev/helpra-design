"""Transactional, append-only operation identities shared with the app writer."""
import hashlib
import json
import os
import re
import secrets
import sqlite3
import stat
from contextlib import closing
from pathlib import Path

from updater_files import UpdateError

MAX_DATABASE_BYTES = 32 * 1024 * 1024
SCHEMA = (
    "CREATE TABLE registry_meta (database_id TEXT NOT NULL)",
    "CREATE TABLE identity (operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, source_commit TEXT NOT NULL) WITHOUT ROWID",
    "CREATE TRIGGER identity_no_update BEFORE UPDATE ON identity BEGIN SELECT RAISE(ABORT, 'immutable'); END",
    "CREATE TRIGGER identity_no_delete BEFORE DELETE ON identity BEGIN SELECT RAISE(ABORT, 'immutable'); END",
    "CREATE TRIGGER meta_no_update BEFORE UPDATE ON registry_meta BEGIN SELECT RAISE(ABORT, 'immutable'); END",
    "CREATE TRIGGER meta_no_delete BEFORE DELETE ON registry_meta BEGIN SELECT RAISE(ABORT, 'immutable'); END",
)


def canonical(value):
    return (json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":")) + "\n").encode("ascii")


def read_small(filename, maximum):
    try:
        fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > maximum:
            raise UpdateError("ipc_invalid")
        data = stream.read(maximum + 1)
        after = os.fstat(stream.fileno())
        if (len(data) != before.st_size or len(data) > maximum or after.st_nlink != 1 or
                (before.st_size, before.st_mtime_ns, before.st_ctime_ns) !=
                (after.st_size, after.st_mtime_ns, after.st_ctime_ns)):
            raise UpdateError("ipc_invalid")
        return data


def schema_digest(connection):
    rows = connection.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").fetchall()
    data = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def validate_identity(value):
    if (not isinstance(value, dict) or set(value) != {"operationId", "requestFingerprint", "sourceCommit"} or
            not isinstance(value["operationId"], str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", value["operationId"]) is None or
            not isinstance(value["requestFingerprint"], str) or re.fullmatch(r"sha256:[a-f0-9]{64}", value["requestFingerprint"]) is None or
            not isinstance(value["sourceCommit"], str) or re.fullmatch(r"[a-f0-9]{40}", value["sourceCommit"]) is None):
        raise UpdateError("ipc_invalid")
    return value


def ready(directory):
    directory = Path(directory)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or directory.resolve() != directory.absolute() or info.st_mode & 0o022:
        raise UpdateError("ipc_invalid")
    data = read_small(directory / "ready.json", 1024)
    if data is None:
        raise UpdateError("ipc_invalid")
    marker = json.loads(data)
    if (not isinstance(marker, dict) or set(marker) != {"version", "databaseId", "schemaDigest"} or
            type(marker["version"]) is not int or marker["version"] != 1 or any(not isinstance(marker[key], str) or re.fullmatch(r"[a-f0-9]{64}", marker[key]) is None for key in ("databaseId", "schemaDigest")) or
            canonical(marker) != data):
        raise UpdateError("ipc_invalid")
    database = directory / "identity.sqlite"
    metadata = database.lstat()
    if (not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 or metadata.st_uid != info.st_uid or
            metadata.st_mode & 0o007 or metadata.st_size > MAX_DATABASE_BYTES or database.resolve() != database.absolute()):
        raise UpdateError("ipc_invalid")
    return database, marker


def lookup(directory, operation_id):
    if not isinstance(operation_id, str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", operation_id) is None:
        raise UpdateError("ipc_invalid")
    database, marker = ready(directory)
    journal = Path(directory) / "identity.sqlite-journal"
    metadata = journal.lstat()
    if (not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 or metadata.st_uid != database.stat().st_uid or
            metadata.st_mode & 0o007 or metadata.st_size > 2 * MAX_DATABASE_BYTES):
        raise UpdateError("ipc_invalid")
    fd = os.open(journal, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(fd)
        header = os.read(fd, 8)
        after = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_uid != database.stat().st_uid or
                len(header) != 8 or any(header) or (before.st_size, before.st_mtime_ns, before.st_ctime_ns) !=
                (after.st_size, after.st_mtime_ns, after.st_ctime_ns)):
            raise UpdateError("ipc_invalid")
    finally:
        os.close(fd)
    try:
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=0.2)) as connection:
            connection.execute("PRAGMA query_only=ON")
            connection.execute("BEGIN")
            metadata = connection.execute("SELECT database_id FROM registry_meta").fetchall()
            if schema_digest(connection) != marker["schemaDigest"] or metadata != [(marker["databaseId"],)]:
                raise UpdateError("ipc_invalid")
            row = connection.execute("SELECT operation_id,fingerprint,source_commit FROM identity WHERE operation_id = ?", (operation_id,)).fetchone()
            if row is None and connection.execute("PRAGMA quick_check(1)").fetchall() != [("ok",)]:
                raise UpdateError("ipc_invalid")
            return validate_identity(dict(zip(("operationId", "requestFingerprint", "sourceCommit"), row))) if row else None
    except sqlite3.Error:
        raise UpdateError("ipc_invalid") from None


def sync_directory(directory):
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def recover_registry(directory, claims):
    """Host-only SQLite hot-journal recovery; ordinary lookups never write."""
    directory, claims = Path(directory), Path(claims)
    claim_info = claims.lstat()
    if (not stat.S_ISDIR(claim_info.st_mode) or claim_info.st_uid != os.geteuid() or
            claim_info.st_mode & 0o022 or claims.resolve() != claims.absolute()):
        raise UpdateError("ipc_invalid")
    database, marker = ready(directory)
    journal = directory / "identity.sqlite-journal"
    intent = claims / ".identity-recovery"
    expected_intent = canonical({"databaseId": marker["databaseId"], "schemaDigest": marker["schemaDigest"]})
    existing_intent = read_small(intent, 1024)
    if existing_intent is not None and existing_intent != expected_intent:
        raise UpdateError("ipc_invalid")
    try:
        fd = os.open(journal, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        header = None
    else:
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != directory.stat().st_uid or info.st_size > 64 * 1024 * 1024:
                raise UpdateError("ipc_invalid")
            header = os.read(fd, 8)
        finally:
            os.close(fd)
    if (header is None or len(header) != 8) and existing_intent is None:
        raise UpdateError("ipc_invalid")
    if header is not None and any(header) and header != bytes.fromhex("d9d505f920a163d7"):
        raise UpdateError("ipc_invalid")
    if header is not None and not any(header) and existing_intent is None:
        return
    if existing_intent is None:
        fd = os.open(intent, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(expected_intent); stream.flush(); os.fsync(stream.fileno())
        sync_directory(claims)
    try:
        with closing(sqlite3.connect(database, timeout=0.2)) as connection:
            connection.execute("PRAGMA busy_timeout=200")
            connection.execute("PRAGMA journal_mode=PERSIST")
            if (schema_digest(connection) != marker["schemaDigest"] or
                    connection.execute("SELECT database_id FROM registry_meta").fetchall() != [(marker["databaseId"],)] or
                    connection.execute("PRAGMA quick_check(1)").fetchall() != [("ok",)]):
                raise UpdateError("ipc_invalid")
            # SQLite may remove a hot journal during recovery. Recreate the
            # persistent file with a transaction that is rolled back.
            if header is None or len(header) != 8 or not journal.exists():
                connection.execute("BEGIN IMMEDIATE")
                connection.execute("INSERT INTO identity VALUES (?,?,?)", ("recovery-" + secrets.token_hex(16), "sha256:" + "0" * 64, "0" * 40))
                connection.rollback()
        fd = os.open(journal, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            clean_header = os.read(fd, 8)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or len(clean_header) != 8 or any(clean_header):
                raise UpdateError("ipc_invalid")
            os.fchown(fd, -1, directory.stat().st_gid)
            os.fchmod(fd, 0o660)
            os.fsync(fd)
        finally:
            os.close(fd)
        sync_directory(directory)
        intent.unlink()
        sync_directory(claims)
    except sqlite3.Error:
        raise UpdateError("ipc_invalid") from None


def create_registry(directory, identities, app_gid):
    """Migration-only; caller owns a new private staging directory and the update lock."""
    directory = Path(directory)
    directory.mkdir(mode=0o750)
    database = directory / "identity.sqlite"
    database_id = secrets.token_hex(32)
    with closing(sqlite3.connect(database, timeout=1)) as connection:
        connection.execute("PRAGMA journal_mode=PERSIST")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA max_page_count=8192")
        for statement in SCHEMA:
            connection.execute(statement)
        connection.execute("INSERT INTO registry_meta(database_id) VALUES (?)", (database_id,))
        for identity in identities:
            value = validate_identity(identity)
            connection.execute("INSERT INTO identity VALUES (?,?,?)", (value["operationId"], value["requestFingerprint"], value["sourceCommit"]))
        connection.commit()
        if connection.execute("PRAGMA quick_check(1)").fetchall() != [("ok",)]:
            raise UpdateError("ipc_invalid")
        digest = schema_digest(connection)
    journal = directory / "identity.sqlite-journal"
    if not journal.is_file():
        raise UpdateError("ipc_invalid")
    for filename in (database, journal):
        os.chown(filename, -1, app_gid)
        os.chmod(filename, 0o660)
        with filename.open("rb") as stream:
            os.fsync(stream.fileno())
    os.chown(directory, -1, app_gid)
    os.chmod(directory, 0o750)
    marker = {"version": 1, "databaseId": database_id, "schemaDigest": digest}
    marker_path = directory / "ready.json"
    with marker_path.open("xb") as stream:
        os.fchown(stream.fileno(), -1, app_gid)
        os.fchmod(stream.fileno(), 0o640)
        stream.write(canonical(marker)); stream.flush(); os.fsync(stream.fileno())
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
