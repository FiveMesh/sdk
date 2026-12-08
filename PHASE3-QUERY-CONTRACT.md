# FiveMesh Logs Hybrid query contract

## Modes and routing

The operating modes are Cloud, Local and Hybrid. Existing configurations can still turn Logs off with `logs.mode: "disabled"`. Local uses Memory and optional SQLite and performs no Cloud Logs reads or writes. Cloud retains its existing writer and authenticated queries. Hybrid uses independent destinations for writes and defaults to time-routed searches. Explicit Local and Cloud queries in Hybrid remain available for diagnostics.

The SDK captures a UTC cutoff at the start of each Hybrid search. It subtracts `logs.hybridRecentMinutes` from the server clock. The default is 60 minutes and configuration allows 5 to 1440 minutes. Intervals use millisecond occurrence timestamps, as normalized by the SDK and the Cloud writer.

| Backend | Inclusive range sent to the backend |
| --- | --- |
| Memory and optional SQLite | `[max(from, cutoff), to]` if the upper bound reaches the cutoff |
| FiveMesh Cloud | `[from, min(to, cutoff - 1 ms)]` if the lower bound precedes the cutoff |

Empty intervals are skipped. A record exactly at the cutoff belongs to Local, including when several event IDs share that timestamp. Last 15 minutes uses only Local. Last three hours starts in Local and continues into Cloud. One hour yesterday uses only Cloud. Last seven days starts in Local and pages into Cloud when requested.

## Progressive pages

The SDK returns one backend segment per call. The Viewer renders the recent segment first. If Local has more candidates, its existing cursor stays in control. When the last local segment fills the page, the Viewer fetches Cloud when the user selects Next. If that segment has spare slots, the SDK marks `hybrid.historical` as `pending`. The Viewer renders the recent rows, displays the loading state and requests one signed continuation for the remaining slots. That fill stays on the current page. Further Cloud pages use the full page size. Results remain newest first, with descending event ID for equal timestamps.

The automatic fill can bypass the search cooldown once using the exact cursor delivered to the same staff session. ACE and active-reader checks still apply at admission and before reply. Cancel, filter and range changes, reopening and disconnect invalidate the corresponding request. The Viewer discards older replies and keeps already rendered local rows on a historical failure. Retry uses the same historical boundary when available. Identical bounded Cloud requests may share an active fetch when credentials, endpoint and query body match. The upstream fetch is cancelled when its last caller leaves.

Local pages keep the Phase 2 merge and deduplication. Cloud retains its server-scoped filtering and deduplication. On a progressive page, a repeated ID from a historical segment is suppressed in the Viewer. An event with a stable occurrence time belongs to exactly one partition. A reused ID moved across the cutoff or a Cloud version that moves across a live cursor can still repeat on a later page. The SDK keeps no unbounded history of observed IDs.

## Cursor, authorization and retention

The SDK signs the `hybrid2` cursor and expires it after 15 minutes or at SDK restart. It carries the normalized absolute range, frozen cutoff, backend phase, one backend cursor and the remaining slot count for an automatic fill. Its binding covers the filters, sort contract, projection, page size, invoking resource and configured Cloud scope. The cursor carries no credentials or event payloads. Local advances through the existing Phase 2 watermark and SQLite database identity. A failed SQLite continuation stays on its local boundary and exposes a warning.

When a Cloud segment is needed, the existing query credential authorizes that request. Server-scoped credentials may resolve their own server. Developer keys need the configured CFX server. The SDK rejects arbitrary Hybrid credential or server overrides and validates returned scope and bounds. The Cloud API rechecks current `logs:read`, registered source, entitlement and retention on every read, including continuation requests. It may clip or reject the requested interval. Exact target handle remains available through explicit Local. Hybrid summaries expose Cloud detail on demand via a short-lived Viewer server cache bound to the current session and configured SDK query scope.

## Coverage and consistency limits

Hybrid partitions by occurrence time. Local-only records older than the cutoff and Cloud-only records newer than the cutoff may be absent from Hybrid results. Explicit Local or Cloud can inspect its own retained history across the split. Local may report startup, retention, capacity, admission or persistence gaps. It can still return Memory when SQLite is unavailable. The configured window determines routing even when local storage retains less than that window.

Cloud ingestion acknowledgements record acceptance. Basin visibility can lag, and occurrence timestamps can be backdated. The existing Cloud cursor reads live history, with current retention and filter-before-dedup semantics. A newly visible row above an already consumed Cloud key may only appear after refreshing. The frozen routing cutoff and local watermarks provide stable partitioning, while Cloud data retains its existing live-history consistency.
