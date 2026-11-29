"""Closed, language-independent publication IPC v1 values; no host diagnostics."""
import hashlib
import re

from updater_files import UpdateError
from publication_receipt import PROJECTS, check_receipt

REPOSITORY = "example-org/design-assets"
SLOTS = tuple(f"slot-{index:02}.json" for index in range(16))
MAX_REQUEST_BYTES = 1024
MAX_RESULT_BYTES = 4096
ERROR_CODES = frozenset(("expected_conflict", "ref_conflict", "candidate_invalid", "git_failed", "active_drift",
                         "stop_failed", "stop_timeout", "start_failed", "smoke_failed", "rollback_failed",
                         "interrupted_update", "system_pin_drift", "overlay_collision", "update_failed"))


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def request(value):
    if (not isinstance(value, dict) or set(value) != {"operationId", "repository", "branch", "sourceCommit", "expected"} or
            not matches(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", value["operationId"]) or
            value["repository"] != REPOSITORY or value["branch"] != "dev" or
            not matches(r"[a-f0-9]{40}", value["sourceCommit"]) or not isinstance(value["expected"], dict) or
            set(value["expected"]) != {"sourceCommit", "storeTreeDigest"} or
            not matches(r"[a-f0-9]{40}", value["expected"]["sourceCommit"]) or
            not matches(r"sha256:[a-f0-9]{64}", value["expected"]["storeTreeDigest"])):
        raise UpdateError("ipc_invalid")
    return value


def fingerprint(value):
    value = request(value)
    fields = ("helpra-design-publish-v1", value["operationId"], value["repository"], value["branch"], value["sourceCommit"],
              value["expected"]["sourceCommit"], value["expected"]["storeTreeDigest"])
    return "sha256:" + hashlib.sha256(("\n".join(fields) + "\n").encode("ascii")).hexdigest()


def public_receipt(status, receipt):
    check_receipt(receipt)
    commit = receipt["gitCommit"]
    if status["lastAttempt"] != "ok" or status["storeTreeDigest"] != receipt["sourceTreeDigest"] or any(
            item["observedRevision"] != commit or item["source"]["gitCommit"] != commit for item in status["catalogs"]):
        raise UpdateError("active_drift")
    return {"sourceCommit": commit, "observedRevision": commit, "storeTreeDigest": receipt["sourceTreeDigest"],
            "guide": {field: receipt["guide"][field] for field in ("version", "sha256")},
            "catalogs": {name: {field: receipt["catalogs"][name][field]
                                for field in ("projectId", "contentRevision", "sourceTreeDigest")} for name in PROJECTS}}


def result(value, state, **details):
    return {"operationId": value["operationId"], "sourceCommit": value["sourceCommit"],
            "requestFingerprint": fingerprint(value), "state": state, **details}


def validate_record(value):
    """Validate the complete persisted request/job relationship, including receipt."""
    if not isinstance(value, dict) or set(value) != {"request", "result"}:
        raise UpdateError("ipc_invalid")
    original = request(value["request"])
    job = value["result"]
    if not isinstance(job, dict) or job.get("state") not in ("queued", "running", "succeeded", "failed"):
        raise UpdateError("ipc_invalid")
    keys = {"operationId", "sourceCommit", "requestFingerprint", "state"}
    if job["state"] == "failed":
        keys.add("errorCode")
        if not isinstance(job.get("errorCode"), str) or job["errorCode"] not in ERROR_CODES:
            raise UpdateError("ipc_invalid")
    if job["state"] == "succeeded":
        keys.add("receipt")
        receipt = job.get("receipt")
        if (not isinstance(receipt, dict) or set(receipt) != {"sourceCommit", "observedRevision", "storeTreeDigest", "guide", "catalogs"} or
                receipt["sourceCommit"] != original["sourceCommit"] or receipt["observedRevision"] != original["sourceCommit"] or
                not matches(r"sha256:[a-f0-9]{64}", receipt["storeTreeDigest"]) or
                not isinstance(receipt["guide"], dict) or set(receipt["guide"]) != {"version", "sha256"} or
                receipt["guide"]["version"] != "git:" + original["sourceCommit"] or
                not matches(r"sha256:[a-f0-9]{64}", receipt["guide"]["sha256"]) or
                not isinstance(receipt["catalogs"], dict) or set(receipt["catalogs"]) != set(PROJECTS)):
            raise UpdateError("ipc_invalid")
        for name, project_id in PROJECTS.items():
            catalog = receipt["catalogs"][name]
            if (not isinstance(catalog, dict) or set(catalog) != {"projectId", "contentRevision", "sourceTreeDigest"} or
                    catalog["projectId"] != project_id or any(not matches(r"sha256:[a-f0-9]{64}", catalog[field])
                                                             for field in ("contentRevision", "sourceTreeDigest"))):
                raise UpdateError("ipc_invalid")
    if (set(job) != keys or job.get("operationId") != original["operationId"] or
            job.get("sourceCommit") != original["sourceCommit"] or job.get("requestFingerprint") != fingerprint(original)):
        raise UpdateError("ipc_invalid")
    return value
