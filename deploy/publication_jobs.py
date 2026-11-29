"""Sixteen untrusted request slots; host-owned records share the updater lock."""
import json
import os
import stat
import sys
from pathlib import Path

from publication_protocol import ERROR_CODES, MAX_REQUEST_BYTES, SLOTS, fingerprint, public_receipt, request, result, validate_record
from publication_claims import admit_claim, check_identity, claim, save_record
from publication_registry import ready, recover_registry
from updater_files import UpdateError, read_json, write_json


def strict_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise UpdateError("ipc_invalid")
        value[key] = item
    return value


def directory(path, protected=True):
    path = Path(path)
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or path.resolve() != path.absolute() or
            protected and (info.st_uid != os.geteuid() or info.st_mode & 0o022)):
        raise UpdateError("ipc_invalid")
    return path


def read_slot(root, name):
    if name not in SLOTS:
        raise UpdateError("ipc_invalid")
    descriptor = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > MAX_REQUEST_BYTES:
                raise UpdateError("ipc_invalid")
            data = stream.read(MAX_REQUEST_BYTES + 1)
            after = os.fstat(stream.fileno())
            if len(data) > MAX_REQUEST_BYTES or (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                    after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                raise UpdateError("ipc_invalid")
        return request(json.loads(data.decode("utf-8"), object_pairs_hook=strict_object))
    finally:
        os.close(descriptor)


class PublicationJobs:
    def __init__(self, root, state):
        self.root = directory(root)
        self.requests = directory(self.root / "requests", protected=False)
        request_info = self.requests.stat()
        if request_info.st_uid not in (1000, os.geteuid()) or request_info.st_mode & 0o022:
            raise UpdateError("ipc_invalid")
        self.results = self.root / "results"
        status = directory(self.root / "status")
        self.identity = directory(status / "identity")
        ready(self.identity)  # An incomplete migration must never enable producer or timer work.
        self.claims = directory(status / "claims")
        recover_registry(self.identity, self.claims)
        self.reservations = directory(status / "reservations", protected=False)
        reservation_info = self.reservations.stat()
        if reservation_info.st_uid not in (1000, os.geteuid()) or reservation_info.st_mode & 0o022:
            raise UpdateError("ipc_invalid")
        self.private = Path(state) / "publication-jobs"
        self.private.mkdir(mode=0o700, exist_ok=True)
        directory(self.private)
        self.records = self.private / "records"
        self.records.mkdir(mode=0o700, exist_ok=True)
        directory(self.records)
        self.index = self.private / "pending.json"
        self.pending = read_json(self.index) if self.index.exists() else []
        self.deferred = False
        if not isinstance(self.pending, list) or len(self.pending) > len(SLOTS):
            raise UpdateError("ipc_invalid")

    def path(self, operation_id):
        # IDs also come from the trusted index/journal; validate before path composition.
        import re
        if not isinstance(operation_id, str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", operation_id) is None:
            raise UpdateError("ipc_invalid")
        return self.records / (operation_id + ".json")

    def load(self, operation_id):
        value = validate_record(read_json(self.path(operation_id)))
        check_identity(self.identity, value)
        return value

    def expose(self, record):
        directory(self.results)
        value = record["result"]
        target = self.results / (value["operationId"] + ".json")
        temporary = target.with_suffix(".tmp")
        # Only this host process owns results; the app has a separate read-only bind.
        with temporary.open("w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), 0o640)
            os.fchown(stream.fileno(), -1, self.results.stat().st_gid)
            json.dump(value, stream, separators=(",", ":"), ensure_ascii=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
        descriptor = os.open(self.results, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def save(self, record):
        check_identity(self.identity, validate_record(record))
        save_record(self.path(record["request"]["operationId"]), record, self.records.stat().st_gid)
        self.project(record)

    def project(self, record):
        try:
            self.expose(record)
        except (UpdateError, OSError, ValueError, TypeError):
            # Primary state is already durable; projection failure cannot roll it back.
            print("publication_projection_unavailable", file=sys.stderr)

    def admit(self):
        # Claims are host-private and remain as recovery evidence until indexed.
        for candidate in sorted(self.claims.iterdir()):
            identifier = candidate.name.removesuffix('.json')
            try:
                if candidate.name != identifier + '.json':
                    self.deferred = True
                    continue
                self.path(identifier)
                admit_claim(self, identifier)
                if candidate.exists() or candidate.is_symlink():
                    self.deferred = True
            except (UpdateError, OSError, ValueError, UnicodeError, TypeError):
                self.deferred = True
                continue
        # Slots have fixed names. A slot alone is never admission evidence.
        for slot in SLOTS:
            try:
                value = read_slot(self.requests, slot)
            except (UpdateError, OSError, ValueError, UnicodeError):
                continue  # Invalid slots cannot execute or produce an attacker-chosen result.
            if value is None:
                continue
            identifier = value["operationId"]
            try:
                filename = self.path(identifier)
                if not filename.exists():
                    claim(self, identifier, value)
                    continue
                record = self.load(identifier)
                if fingerprint(record["request"]) != fingerprint(value):
                    self.project(record)
                    continue
                if record["result"]["state"] in ("queued", "running") and identifier not in self.pending:
                    if len(self.pending) == len(SLOTS):
                        continue
                    pending = [*self.pending, identifier]
                    write_json(self.index, pending)
                    self.pending = pending
                self.project(record)
            except (UpdateError, OSError, ValueError, UnicodeError, TypeError):
                self.deferred = True
                continue  # Preserve the claim/slot and defer only this operation.
        # A reservation without its slot is ambiguous, not an empty queue.
        if next(self.reservations.iterdir(), None) is not None:
            self.deferred = True

    def finish(self, operation_id, state, **details):
        record = self.load(operation_id)
        if record["result"]["state"] not in ("succeeded", "failed"):
            record["result"] = result(record["request"], state, **details)
        self.save(record)

    def succeed(self, operation_id, status, receipt):
        record = self.load(operation_id)
        if receipt["gitCommit"] != record["request"]["sourceCommit"]:
            raise UpdateError("active_drift")
        self.finish(operation_id, "succeeded", receipt=public_receipt(status, receipt))

    def reconcile(self, runtime, recover):
        if (self.private / "halted.json").exists():
            raise UpdateError("rollback_failed")
        journal_path = runtime.state / "transition.json"
        journal = read_json(journal_path) if journal_path.exists() else None
        operation_id = journal.get("publicationJob") if journal else None
        try:
            recover(runtime, lambda status, receipt: self.succeed(operation_id, status, receipt) if operation_id else None)
        except (UpdateError, OSError, ValueError, KeyError, TypeError, AttributeError):
            if journal and journal.get("committed"):
                # Keep committed evidence retryable; never call a result-write/cleanup failure a rollback.
                raise UpdateError("result_pending") from None
            if operation_id:
                self.halt(operation_id)
            raise UpdateError("rollback_failed") from None
        for identifier in self.pending:
            try:
                record = self.load(identifier)
            except (UpdateError, OSError, ValueError, TypeError):
                continue
            if record["result"]["state"] == "running":
                # A failed terminal write can leave no journal after an attempted
                # activation. Do not start the same operation a second time.
                try:
                    self.finish(identifier, "failed", errorCode="interrupted_update")
                except (UpdateError, OSError, ValueError, TypeError):
                    self.deferred = True
        self.prune()

    def halt(self, identifier):
        write_json(self.private / "halted.json", {"operationId": identifier})
        self.finish(identifier, "failed", errorCode="rollback_failed")

    def prune(self):
        pending = []
        for identifier in self.pending:
            try:
                if self.load(identifier)["result"]["state"] in ("queued", "running"):
                    pending.append(identifier)
            except (UpdateError, OSError, ValueError, TypeError):
                pending.append(identifier)  # Missing/corrupt evidence cannot be silently forgotten.
        self.pending = pending
        write_json(self.index, self.pending)

    def process(self, runtime, update_locked):
        for identifier in list(self.pending):
            try:
                record = self.load(identifier)
                if record["result"]["state"] != "queued":
                    continue
                self.finish(identifier, "running")
            except (UpdateError, OSError, ValueError, TypeError):
                continue
            try:
                update_locked(runtime, record["request"], lambda status, receipt: self.succeed(identifier, status, receipt))
            except (UpdateError, OSError, ValueError, KeyError, TypeError, AttributeError) as error:
                journal = runtime.state / "transition.json"
                if journal.exists() and read_json(journal).get("committed"):
                    raise UpdateError("result_pending") from None
                code = str(error) if isinstance(error, UpdateError) and str(error) in ERROR_CODES else "update_failed"
                if code == "rollback_failed":
                    self.halt(identifier)
                    raise UpdateError(code) from None
                try:
                    self.finish(identifier, "failed", errorCode=code)
                except (UpdateError, OSError, ValueError, TypeError):
                    self.deferred = True
            if (runtime.state / "transition.json").exists():
                break  # Recovery must finish before any following activation or timer fetch.
        self.prune()
