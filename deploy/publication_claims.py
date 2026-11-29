"""Transfer complete app reservations to the existing protected host records."""
import json
import os
from pathlib import Path

from publication_protocol import SLOTS, fingerprint, validate_record
from publication_registry import canonical, lookup, read_small
from updater_files import UpdateError, read_json, write_json


def reservation(directory, operation_id):
    data = read_small(Path(directory) / (operation_id + ".json"), 8192)
    if data is None:
        return None
    value = validate_record(json.loads(data))
    if canonical(value) != data or value["result"]["state"] != "queued" or value["request"]["operationId"] != operation_id:
        raise UpdateError("ipc_invalid")
    return value


def sync_directory(directory):
    descriptor = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def check_identity(directory, value):
    request = value["request"]
    actual = lookup(directory, request["operationId"])
    expected = {"operationId": request["operationId"], "requestFingerprint": fingerprint(request), "sourceCommit": request["sourceCommit"]}
    if actual != expected:
        raise UpdateError("ipc_invalid")


def save_record(filename, record, reader_gid):
    """Private host primary is durable before its optional public projection."""
    filename = Path(filename)
    temporary = filename.with_name(filename.name + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o640)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        os.fchown(stream.fileno(), -1, reader_gid)
        os.fchmod(stream.fileno(), 0o640)
        json.dump(validate_record(record), stream, ensure_ascii=False, indent=2)
        stream.write("\n"); stream.flush(); os.fsync(stream.fileno())
    os.replace(temporary, filename)
    sync_directory(filename.parent)


def admit_claim(jobs, identifier):
    """Keep the claimed file until primary and pending index are both durable."""
    value = reservation(jobs.claims, identifier)
    if value is None:
        return
    check_identity(jobs.identity, value)
    filename = jobs.path(identifier)
    record = validate_record(read_json(filename)) if filename.exists() else value
    if fingerprint(record["request"]) != fingerprint(value["request"]):
        raise UpdateError("ipc_invalid")
    if not filename.exists():
        save_record(filename, record, jobs.records.stat().st_gid)
    if record["result"]["state"] in ("queued", "running") and identifier not in jobs.pending:
        if len(jobs.pending) >= len(SLOTS):
            return
        pending = [*jobs.pending, identifier]
        write_json(jobs.index, pending)
        jobs.pending = pending
    jobs.project(record)
    (jobs.claims / (identifier + ".json")).unlink()
    sync_directory(jobs.claims)


def claim(jobs, identifier, queued):
    value = reservation(jobs.reservations, identifier)
    if value is None or fingerprint(value["request"]) != fingerprint(queued):
        raise UpdateError("ipc_invalid")
    check_identity(jobs.identity, value)
    destination = jobs.claims / (identifier + ".json")
    if destination.exists() or destination.is_symlink():
        raise UpdateError("ipc_invalid")
    # Both directories are under the same publish mount and updater lock.
    os.rename(jobs.reservations / (identifier + ".json"), destination)
    sync_directory(jobs.reservations)
    sync_directory(jobs.claims)
    admit_claim(jobs, identifier)
