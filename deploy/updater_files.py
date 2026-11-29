"""Owned publication files and preservation rules. No application imports."""
import hashlib
import json
import os
import shutil
import stat
from pathlib import Path


class UpdateError(Exception):
    """A fixed public error code; never include subprocess or HTTP details."""


def read_json(filename):
    return json.loads(Path(filename).read_text())


def write_json(filename, value):
    filename = Path(filename)
    filename.parent.mkdir(parents=True, exist_ok=True)
    temporary = filename.with_name(filename.name + ".tmp")
    original = filename.stat() if filename.exists() else None
    with temporary.open("w") as stream:
        os.chmod(temporary, stat.S_IMODE(original.st_mode) if original else 0o600)
        if original:
            os.chown(temporary, original.st_uid, original.st_gid)
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, filename)
    descriptor = os.open(filename.parent, os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def members(root, skip=()):
    root = Path(root)
    result = []
    if root.is_symlink():
        raise UpdateError("unsafe_member")
    if not root.exists():
        return result
    for item in sorted(root.rglob("*")):
        relative = item.relative_to(root).as_posix()
        if any(relative == name or relative.startswith(name + "/") for name in skip):
            continue
        if item.is_symlink():
            raise UpdateError("unsafe_member")
        if item.is_file():
            data = item.read_bytes()
            result.append({"path": relative, "hash": "sha256:" + hashlib.sha256(data).hexdigest(), "size": len(data)})
        elif not item.is_dir():
            raise UpdateError("unsafe_member")
    return sorted(result, key=lambda item: item["path"].encode("utf-16be"))


def digest(items):
    encoded = json.dumps(items, ensure_ascii=False, separators=(",", ":")).encode()
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def source_digest(root):
    return digest(members(root, (".git", ".system", "exports")))


def overlay(root):
    return {prefix: members(Path(root) / prefix) for prefix in (".system", "exports")}


def copy_overlay(source, target):
    before = overlay(source)
    for prefix in before:
        origin, destination = Path(source) / prefix, Path(target) / prefix
        if destination.exists():
            raise UpdateError("overlay_collision")
        if origin.exists():
            shutil.copytree(origin, destination)
    if overlay(target) != before:
        raise UpdateError("overlay_mismatch")


def merge_overlay(source, target):
    """Preserve newly created immutable evidence before rolling source back."""
    inventory = overlay(source)
    overlay(target)  # Reject every existing symlink before writing through any parent.
    for prefix, files in inventory.items():
        for item in files:
            relative = item["path"]
            origin = Path(source) / prefix / relative
            destination = Path(target) / prefix / relative
            if destination.is_symlink():
                raise UpdateError("overlay_collision")
            if destination.exists() and destination.read_bytes() != origin.read_bytes():
                if not (prefix == ".system" and relative.startswith("local/")):
                    raise UpdateError("overlay_collision")
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(origin, destination)


def assert_preserved(before, current):
    available = {prefix: {item["path"]: item for item in items} for prefix, items in overlay(current).items()}
    for prefix, items in before.items():
        for item in items:
            if prefix == ".system" and item["path"].startswith("local/"):
                if item["path"] not in available[prefix]:
                    raise UpdateError("overlay_mismatch")
            elif available[prefix].get(item["path"]) != item:
                raise UpdateError("overlay_mismatch")


def service_inventory(root):
    registry = Path(root) / "registry.json"
    identities = []
    if registry.exists():
        fields = ("workingCopyId", "projectId", "rootPath", "gitRoot", "designSubdir")
        identities = [{field: entry.get(field) for field in fields} for entry in read_json(registry)["entries"]]
        identities.sort(key=lambda entry: entry["workingCopyId"])
    return {"files": members(root, ("registry.json",)), "registry": identities}


def assert_service_preserved(before, root):
    current = service_inventory(root)
    available = {item["path"]: item for item in current["files"]}
    if before["registry"] != current["registry"] or any(available.get(item["path"]) != item for item in before["files"]):
        raise UpdateError("service_evidence_mismatch")
