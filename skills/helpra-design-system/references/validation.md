# Validate a system change

Validate the actual final source revision. Check schemas and stable IDs, module imports/exports, token resolution, required rules and component links. Keep structural diagnostics separate from substantive design review.

Use the application to invalidate all known consumers of the changed definition, variant or token. Confirm that open views rebuild and closed views are marked stale until rebuilt. If a build fails, the last successful render remains evidence only for its own older revision.

Select affected themes, viewport sizes, named states and interactions from the request, rules and component examples. For a Button, relevant evidence can include primary/secondary, disabled, loading, keyboard focus and hover; only claim those actually exercised or inspected. Check unrelated variants when needed to detect an overly broad token change.

Open the actual image resource or rendered view for each claimed visual check. A path, successful capture call, file size or build result alone is insufficient. Record `contentRevision`, `renderId`, viewport, theme, scenario and capture provenance. Distinguish an exact managed-tab capture from scenario replay. Do not describe replay as the exact frame the user saw.

Report counts and explicit IDs for found, updated, visually checked and interacted consumers. Preserve unknown/detached usage warnings. Cite capture/validation resource IDs only when they were returned by the current operation. Do not fabricate IDs or include a previous revision's validation in a new addressed action.
