"""Find static DOM candidates across a local Helpra Design catalog (requires beautifulsoup4)."""

import argparse
import hashlib
import json
from pathlib import Path
from functools import lru_cache

from bs4 import BeautifulSoup
import soupsieve


def find_elements(root, selector, text):
    root = root.resolve(strict=True)
    match = soupsieve.compile(selector)
    needle = " ".join(text.split()).casefold()

    def project_file(relative):
        path = (root / relative).resolve(strict=True)
        parts = Path(relative).parts
        if Path(relative).is_absolute() or not path.is_relative_to(root) or any(
            part.startswith(".") for part in (*parts, *path.relative_to(root).parts)
        ):
            raise ValueError(f"Invalid project reference: {relative}")
        return path

    def descriptor(relative):
        return json.loads(project_file(relative).read_bytes())

    @lru_cache(maxsize=128)
    def search(relative):
        source = project_file(relative).read_bytes()
        document = BeautifulSoup(source.decode("utf-8"), "html.parser")
        hits = []
        for element in match.select(document):
            label = element.get_text(" ", strip=True)
            accessible_label = element.get("aria-label", "")
            if needle and not any(
                needle in " ".join(value.split()).casefold() for value in (label, accessible_label)
            ):
                continue
            hits.append({key: value for key, value in {
                "tag": element.name, "text": label[:180], "ariaLabel": accessible_label,
                "nodeId": element.get("data-design-id"),
            }.items() if value})
        return hits, "sha256:" + hashlib.sha256(source).hexdigest()

    manifest = descriptor("design.manifest.json")
    result = {"projectId": manifest["projectId"], "htmlArtboards": 0, "otherEntrypoints": [], "matches": []}
    for canvas_path in manifest["canvases"]:
        canvas = descriptor(canvas_path)
        for page_path in canvas["pagePaths"]:
            page = descriptor(page_path)
            for board_path in page["artboardPaths"]:
                board = descriptor(board_path)
                entry = board["entrypoint"]
                if entry["kind"] != "html":
                    result["otherEntrypoints"].append(board["id"])
                    continue
                result["htmlArtboards"] += 1
                elements, digest = search(entry["path"])
                if elements:
                    result["matches"].append({
                        "canvasId": canvas["id"], "pageId": page["id"], "artboardId": board["id"],
                        "name": board["name"], "theme": board["theme"], "path": entry["path"],
                        "hash": digest, "elements": elements,
                    })
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("selector", help="CSS selector for the candidate elements")
    parser.add_argument("--text", default="", help="Match element text or aria-label, ignoring case")
    args = parser.parse_args()
    print(json.dumps(find_elements(args.project, args.selector, args.text), ensure_ascii=False, indent=2))
