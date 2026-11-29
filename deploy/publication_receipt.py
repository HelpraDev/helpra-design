"""Shared receipt validation for the publication protocol and the updater."""
import re

from updater_files import UpdateError

PROJECTS = {"business": "project-example-business", "works": "project-example-workspace"}


def check_receipt(receipt, commit=None, code="candidate_invalid"):
    if (not isinstance(receipt, dict) or not isinstance(receipt.get("catalogs"), dict) or
            not isinstance(receipt.get("guide"), dict)):
        raise UpdateError(code)
    sha = receipt.get("gitCommit", "")
    if (receipt.get("schemaVersion") != 1 or receipt.get("repository") != "example-org/design-assets" or
            receipt.get("branch") != "dev" or not re.fullmatch("[a-f0-9]{40}", sha) or commit and sha != commit or
            not re.fullmatch("sha256:[a-f0-9]{64}", receipt.get("sourceTreeDigest", "")) or
            set(receipt.get("catalogs", {})) != set(PROJECTS) or receipt.get("guide", {}).get("version") != "git:" + sha or
            not re.fullmatch("sha256:[a-f0-9]{64}", receipt.get("guide", {}).get("sha256", ""))):
        raise UpdateError(code)
    for name, project_id in PROJECTS.items():
        item = receipt["catalogs"][name]
        if not isinstance(item, dict) or item.get("projectId") != project_id or item.get("gitCommit") != sha:
            raise UpdateError(code)
        for field in ("contentRevision", "sourceTreeDigest"):
            if not re.fullmatch("sha256:[a-f0-9]{64}", item.get(field, "")):
                raise UpdateError(code)
    return receipt
