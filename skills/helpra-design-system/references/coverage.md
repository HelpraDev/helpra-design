# Usage coverage

Run `design_find_usages` for the component, variant or token at a known content revision. Follow every pagination cursor before counting known results. Search source relationships across all registered canvases, not only rendered DOM.

Keep these sets separate:

| Set | Evidence |
| --- | --- |
| Found | Indexed definition/variant/token consumers at the reported revision |
| Updated | Consumers invalidated and rebuilt from the changed shared source |
| Visually checked | Actual images or rendered views opened and inspected at that revision |
| Interacted | Controls exercised in the stated scenario, with observed results |
| Unknown | Dynamic relationships, unsupported source mappings, missing files or detached copies |

A detached copy is not a consumer of the shared implementation. Record it and decide whether to migrate it within the authorized change. Do not count a similarly named element as a verified relationship.

A closed canvas can be found and invalidated without having been rendered or seen. Never turn those events into a claim that every view was visually checked. State the denominator and exclusions, for example: “3 known artboards; 3 rebuilt; 2 visually inspected; 1 not inspected; dynamic usage unknown.”

If indexing or rendering uses a different revision, refresh the evidence before using it to support completion. Stale previews retain their own render revision. A hash identifies inputs; only an available immutable snapshot permits reproducing historical content.
