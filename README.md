# FiveMesh SDK for FiveM

FiveMesh SDK is a small FiveM resource that bridges your server scripts to the
FiveMesh Management API. API keys stay server-side, while client screenshot
helpers use a tiny RPC bridge when you need to capture and upload a player image.

The SDK targets the first FiveMesh API release:

- CDN object listing
- Single and bulk upload
- Single and bulk delete
- CDN file purge
- Presigned upload URL creation and upload
- Optional screenshot upload through `screenshot-basic`
- Local memory and batched Cloud Logs with automatic player identifier enrichment
- Server-only Logs queries with signed-cursor pagination
- Opt-in FiveM, `baseevents`, `ox_inventory`, and txAdmin logging

## Installation

Build the resource, then place this folder in your FiveM `resources` directory.
The examples below assume the resource folder is named `fivemesh-sdk`; if you
keep a different folder name, use that name in `ensure` and `exports[...]`.

```powershell
pnpm install
pnpm build
```

Configuration lives in two places:

- **`server.cfg`** holds credential convars and server-level directives. API
  keys never go in a file inside the resource.
- **`config.json`** in the resource folder holds ordinary SDK settings. Copy
  `config.example.json` to `config.json` and edit it. The example lists every
  common setting at its default value, with all four Logs integrations off.
  Turn on the ones you want under `logs.integrations`. Release archives
  never ship `config.json`, so updating the resource keeps your settings.

Upgrading from 0.1.x with `FIVEMESH_LOGS_*` convars: a setting in
`config.json` wins over its convar, and the `logs.integrations` block replaces
every automatic logging switch. Move your values into `config.json` before you
copy the example, or your convar settings stop applying.

In `server.cfg`:

```cfg
set FIVEMESH_API_KEY "fm_server_..."

ensure screenshot-basic # only required for takeImage/takeServerImage
ensure ox_inventory     # only required for automatic ox_inventory logs
ensure fivemesh-sdk
```

Set the key before `ensure fivemesh-sdk` if you use Cloud Logs or CDN.
For keyless Logs, see [Run locally](#run-locally). See
[Configuration](#configuration) for every `config.json` option.

Generate a Server API Key on the Server page. It permits CDN uploads and Logs
ingestion and queries. CDN listing, deletion and purge require a Developer API
Key with the corresponding permissions. Existing service-specific key ConVars
remain available for custom integrations.

You can also define optional API key profiles for stricter path and permission
separation:

```cfg
set FIVEMESH_API_KEY_PHONE "fm_live_..."
set FIVEMESH_API_KEY_MUGSHOTS "fm_live_..."
```

Profile names are case-sensitive. The SDK resolves `keyProfile = "MUGSHOTS"`
to `FIVEMESH_API_KEY_MUGSHOTS` exactly.

## Server Exports

Lua callers can read the returned value directly. Failed exports return
`success = false` with an `error` payload instead of throwing through the FiveM
runtime bridge. JavaScript callers can use `await` for both synchronous and
asynchronous exports.

### Upload a file

```lua
local result = exports["fivemesh-sdk"]:uploadFile(fileBytes, {
  filename = "inventory.png",
  path = "images/inventory",
  metadata = {
    source = "inventory"
  }
})

if not result.success then
  print(("FiveMesh upload failed: %s"):format(result.error.message))
  return
end

print(result.object.publicUrl)
```

Data URLs from `canvas.toDataURL()` and raw binary strings from `atob()` are
handled automatically. For a bare base64 string, set `dataEncoding = "base64"`:

```lua
local result = exports["fivemesh-sdk"]:uploadFile(base64Data, {
  filename = "mugshot.png",
  contentType = "image/png",
  dataEncoding = "base64"
})
```

JavaScript:

```js
const result = await exports["fivemesh-sdk"].uploadFile(buffer, {
  filename: "inventory.png",
  path: "images/inventory",
  metadata: { source: "inventory" },
});

console.log(result.object.publicUrl);
```

### Upload an image data URL

```lua
local result = exports["fivemesh-sdk"]:uploadImage(dataUrl, {
  player = "42"
}, {
  keyProfile = "MUGSHOTS",
  filename = "player.webp",
  path = "screenshots"
})

if not result.success then
  print(("FiveMesh image upload failed: %s"):format(result.error.message))
  return
end

print(result.object.publicUrl)
```

### Capture a player screenshot

Requires `screenshot-basic`.

```lua
local result = exports["fivemesh-sdk"]:takeServerImage(source, {
  reason = "support-ticket"
}, {
  path = "screenshots/support",
  filename = "ticket.webp"
}, 15000)

if not result.success then
  print(("FiveMesh screenshot failed: %s"):format(result.error.message))
  return
end

print(result.object.publicUrl)
```

### List objects

```lua
local result = exports["fivemesh-sdk"]:listObjects({
  path = "screenshots",
  limit = 50
})

if not result.success then
  print(("FiveMesh list failed: %s"):format(result.error.message))
  return
end

for _, object in ipairs(result.objects) do
  print(object.key, object.publicUrl)
end
```

### Delete objects

```lua
local deleteResult = exports["fivemesh-sdk"]:deleteObject("screenshots/old.webp")

if not deleteResult.success then
  print(("FiveMesh delete failed: %s"):format(deleteResult.error.message))
end

local result = exports["fivemesh-sdk"]:bulkDelete({
  "screenshots/a.webp",
  "screenshots/b.webp"
})

if not result.success then
  print(("FiveMesh bulk delete failed: %s"):format(result.error.message))
end
```

### Purge CDN files

```lua
local result = exports["fivemesh-sdk"]:purgeObjects({
  "screenshots/a.webp",
  "screenshots/b.webp"
})

if not result.success then
  print(("FiveMesh purge failed: %s"):format(result.error.message))
  return
end

print(result.purged)
```

### Presigned uploads

```lua
local token = exports["fivemesh-sdk"]:createPresignedUrl({
  keyProfile = "PHONE",
  path = "uploads",
  maxFiles = 1,
  expiresIn = 3600,
  allowedMimeTypes = { "image/png", "image/jpeg" }
})

if not token.success then
  print(("FiveMesh upload URL failed: %s"):format(token.error.message))
  return
end

print(token.uploadUrl)
```

An upload URL cannot replace an existing file by default; the upload fails with
`CONFLICT`. Set `randomizeName = true` to store every upload under a new name,
or `allowOverwrite = true` to update a file in place. Pass a `filename` to
`uploadWithPresignedUrl`, because the SDK otherwise names every file `file`.

## Logs

Logs run server-side. The SDK builds and validates each event before delivering
it to the destinations selected by `logs.mode`.

| Mode | Writes | Default query source |
| ---- | ------ | -------------------- |
| `disabled` | None | None |
| `local` | Server memory | Local |
| `cloud` | FiveMesh Cloud | Cloud |
| `hybrid` | Server memory, optional SQLite and FiveMesh Cloud | Hybrid |

Omitting `mode` keeps Cloud behavior and legacy ConVars. Cloud defaults to
50 events per batch and a five-second flush interval. Retryable Cloud writes
reuse the batch ID and events. Local events become visible immediately, even
when the Cloud queue is full or Cloud delivery fails. Hybrid queries use
local storage for the recent hour and Cloud for older history. Omit
`source` to use the configured mode or pass `source = "local"` or
`source = "cloud"` to diagnose one source in hybrid mode. The SDK returns
the recent segment first. Consumers can fetch its signed continuation to
fill the current page when `hybrid.historical` is `"pending"`. See
[the query contract](PHASE3-QUERY-CONTRACT.md).

Cloud Logs is included with Starter, Growth and Pro. Each plan has a monthly
Log Events allowance; events accepted by FiveMesh Cloud beyond it are billed as
overage. In `hybrid` mode every event is also sent to Cloud and counts toward
that allowance. Events kept only in `local` mode, Memory or SQLite never reach
FiveMesh and are not counted. Cloud searches respect your plan's retention
(7, 30 or 90 days) and span at most seven days per request.

### Run locally

Save this as `fivemesh-sdk/config.json`. Enable additional integrations as needed.

```json
{
  "offline": true,
  "logs": {
    "mode": "local",
    "integrations": { "fivem": true }
  }
}
```

Local mode requires no FiveMesh account or API key and skips the startup
release and identity checks. Set `offline` to block outbound SDK requests,
including explicit CDN uploads. Leave `offline` off to use separately
configured CDN features alongside local Logs.

For hybrid writes, use `{ "logs": { "mode": "hybrid" } }` and configure the
Cloud write key in `server.cfg`. Add a read-capable key to query Cloud history.
Use `logHybrid(level, message, options)` when a synchronous server bridge
needs to enforce hybrid mode. It submits one envelope to the existing SDK
writer. Keep `logLocal` for local-only bridges.
Use `{ "logs": { "mode": "disabled" } }` to disable Logs and its integrations.

Local storage applies the event count, serialized byte and age limits together.
It evicts the oldest occurrence first and can reject a late event when the
store is full. Retention uses occurrence time. Local receipt time is recorded
separately. Resource and server restarts clear the memory buffer; SQLite keeps
the history. The byte limit
counts serialized event payloads. Heap usage also includes objects, indexes,
runtime overhead and query work, so it can exceed the serialized byte limit.

### SQLite storage (required for `local` and `hybrid`)

`local` and `hybrid` mode store events in SQLite through the separate
`fivemesh-logs-storage` resource. Install the storage release that matches
this SDK version and start it before the SDK:

```cfg
add_unsafe_worker_permission fivemesh-logs-storage
ensure fivemesh-logs-storage
ensure fivemesh-sdk
```

There is no switch to turn it on: storage is always used in these modes. If
the resource is missing or down, the SDK warns in the console shortly after
startup, keeps the newest events in its memory buffer, and the Viewer shows an
error until storage is back.

SQLite keeps 24 hours of events in `local` mode and 1 hour in `hybrid` mode
(the `logs.hybridRecentMinutes` window), where Cloud serves older history.
Set `logs.persistence.retentionMinutes` (up to 10,080, 7 days) to change it.
Longer retention uses more disk and CPU on busy servers.
The storage resource's README covers every `logs.persistence` limit and the
versioned SDK export contract. Grant `fivemesh.logs.query` to server
resources that need SQLite history, for example
`add_ace resource.fivemesh-logs fivemesh.logs.query allow`. The Viewer uses
`queryLogs` with `source = "local"`. Cloud remains a separately selected
source.

### Send a log

When `playerId` or `targetPlayerId` is provided, the SDK automatically reads the
player's FiveM identifiers and adds them to the matching identifier map.

```lua
local result = exports["fivemesh-sdk"]:log("warn", "Player transferred a high-value item", {
  eventType = "inventory.transfer",
  playerId = source,
  targetPlayerId = targetSource,
  data = {
    item = "diamond",
    count = 5
  }
})

if not result.success then
  print(("FiveMesh log failed: %s"):format(result.error.message))
end
```

JavaScript:

```js
const result = await exports["fivemesh-sdk"].info("Player opened a support ticket", {
  eventType: "support.ticket_opened",
  playerId: source,
  data: { ticketId: "ticket_123" },
});
```

Available exports are `log`, `debug`, `info`, `warn`, `error`, `fatal`, and
`flushLogs`. `log` takes `(level, message, options)`; the level helpers take
`(message, options)`.

Local and hybrid writes report per-destination admission in `destinations`.
A local duplicate keeps the first retained event body. `pendingEvents` and
`flushLogs` continue to report the Cloud transport queue and acknowledgements.
In local mode the store has nothing to flush and those counters are zero.

Supported options:

| Option                    | Description                                                   |
| ------------------------- | ------------------------------------------------------------- |
| `eventType`               | Lowercase searchable event type. Defaults to `log`.           |
| `playerId`                | Transient FiveM server handle; identifiers are added.         |
| `targetPlayerId`          | Target FiveM handle; target identifiers are added.            |
| `data`                    | JSON-serializable structured event data.                      |
| `resource`                | Resource name. Defaults to the resource calling the export.   |
| `traceId`                 | Optional application trace or correlation ID.                 |
| `environment`             | Optional override for the configured environment.             |
| `occurredAt`              | RFC 3339 event time. Defaults to the current time.             |
| `eventId`                 | Stable custom event ID; generated automatically when omitted. |
| `playerIdentifiers`       | Optional identifiers merged over native player identifiers.   |
| `targetPlayerIdentifiers` | Optional identifiers merged over native target identifiers.   |

Native identifier prefixes are removed because the map key already identifies
the provider. For example, `discord:123` becomes `{ discord = "123" }`.
Identifiers include `license`, `license2`, `fivem`, `discord`, `steam`, `xbl`,
`live`, and `ip` when FiveM supplies them.

### Automatic logging

Turn integrations on in `config.json`. Anything not listed is off.

```json
{
  "logs": {
    "integrations": {
      "fivem": true,
      "baseevents": true,
      "txadmin": true,
      "ox_inventory": true
    }
  }
}
```

| Integration    | Logs                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| `fivem`        | Player connecting, joined, and disconnected                              |
| `baseevents`   | Player died and killed (client-reported)                                 |
| `txadmin`      | txAdmin lifecycle, announcement, moderation, whitelist, and admin events |
| `ox_inventory` | Successful purchases, crafting, transfers, and item use (2.47 or newer)  |

Death and kill notifications originate from FiveM's client-reported
`baseevents` resource. The SDK labels them with
`data.event_trust = "client_reported"` and limits them to one event per player
every five seconds. Treat them as useful operational context, not as
authoritative anti-cheat evidence.

For older `ox_inventory` releases, the SDK falls back to logging observed hook
attempts because post-action hooks are unavailable. Same-inventory slot
rearrangements are skipped to avoid noisy, low-value events.

[txAdmin server events](https://github.com/citizenfx/txAdmin/blob/master/docs/events.md)
are delivered while the game server is online and should be treated as
best-effort operational records. Live Console command arguments are redacted
automatically, and txAdmin hardware identifiers are never copied into Logs.
Player identifiers supplied by moderation and whitelist events are stored in
the same protected identifier fields as SDK-enriched player identifiers.

To omit sensitive identifiers collected by the SDK, set
`"excludedIdentifiers": ["ip", "discord"]` under `logs`. Filter identifiers
and sensitive fields supplied by your own resource before calling the SDK.

The SDK detects `ox_inventory` when it starts, so either resource order works.
Keeping `ox_inventory` before `fivemesh-sdk` in `server.cfg` makes startup logs
easier to read.

### Framework integrations

Framework resources submit structured events through the SDK's server exports.
Submit each event once through `log` to use the configured mode.
`logLocal` and `logHybrid` are available when the caller requires a specific
mode. The SDK validates events and owns Memory, optional SQLite persistence,
and Cloud transport.

The planned open-source ESX Legacy integration follows this boundary:

`ESX / ESX Resources → fivemesh-esx → fivemesh-sdk`

`fivemesh-esx` will observe supported framework and resource events, normalize
event names and structured metadata, apply configurable categories, filters,
and privacy rules, and deduplicate events before submitting each one to the
SDK. ESX lifecycle handling, version compatibility, and adapters for optional
resources belong in the bridge. A separate compatibility and event coverage
review will determine which actions are available through stable public events
and which need explicit instrumentation.

If you used the draft built-in integration, remove the entire
`logs.integrations.esx` entry (including any `enabled` and `money` fields)
before upgrading. The SDK rejects unknown keys in `config.json`. Saved events
remain queryable through the existing Logs contracts, subject to retention.

### Troubleshooting

- **Check the first startup lines.** The SDK says whether it loaded
  `config.json`, lists every legacy ConVar it still reads or ignores, and
  prints which integrations are on.
- **The SDK refuses to start:** `config.json` is invalid. The error names the
  exact option, for example `logs.integrations.fivme is not a known option`.
- **"Automatic log ... was skipped":** event validation failed or no
  configured destination admitted it. Repeats are summarized every 30 seconds.

### Query logs

`queryLogs` is a server export. It uses the mode's default source unless
you pass `source`. Keep API keys server-side and validate and authorize
queries submitted through a client event.

```lua
local result = exports["fivemesh-sdk"]:queryLogs({
  lookbackMinutes = 360,
  level = "error",
  playerId = source,
  limit = 100
})

if not result.success then
  print(("FiveMesh query failed: %s"):format(result.error.message))
  return
end

for _, event in ipairs(result.events) do
  print(event.occurred_at, event.event_type, event.message)
end

if result.pagination.hasMore then
  local nextPage = exports["fivemesh-sdk"]:queryLogs({
    from = result.range.from,
    to = result.range.to,
    level = "error",
    playerId = source,
    cursor = result.pagination.nextCursor,
    limit = 100
  })
end
```

Cloud queries use the configured server ID or the API key's server binding.
They default to six hours. Local queries default to five minutes. Supported
filters include `level`, `eventType`, `resource`, case-insensitive literal
`message`, and exact `identifier` with `owner`, `key`, and `value`.
`playerId` matches either role. Local queries also accept an exact
`targetPlayerId`, which is applied in addition to the other filters.

Local list results are full by default. Pass `projection = "summary"` to omit
structured data and identifiers. Call the async `getLocalLogsEventAsync(eventId)`
export for full records across Memory and SQLite. The synchronous
`getLocalLogsEvent(eventId)` export continues to serve Memory. Local events have
`received_at` and a null Cloud ingestion
timestamp. The local `server_id` is null unless set in `config.json`.

Pass the same filters, range, page size and projection when following a local
cursor. `local.pageCursor` reopens the current page using the same Memory and
SQLite admission watermarks. SDK restart, database replacement or a 15-minute
expiry invalidate the cursor. A restart of the SQLite resource can continue
using the same database. Retention and capacity eviction can shorten a page.
`local.search` reports scan or time limits and `nextCursor` continues the
scan. `local.coverage` describes known gaps and `local.persistence` reports
SQLite availability and the page's Memory, SQLite and deduplicated counts.
When SQLite fails on a merged continuation, retry `local.pageCursor` to keep
the same boundary. A fresh request that falls back to Memory can page through
Memory. Start a new search to include SQLite again.

`getLogsCapabilities()` returns the configured sources, local generation,
retention cutoff, resident rows and serialized bytes, evictions, rejected
admissions, and recent query timing. Cancellation is available through
`cancelLocalLogsQuery(requestToken)` for local calls made with a
`requestToken` from the same server resource.

### Describe the API key

`whoami` is a server export that reports what the configured key may do: its
organization, the server it is bound to (or `nil` for a global key) and its
permissions. The SDK checks configured general keys at startup outside
local or offline mode. It reports rejected keys and global keys without a
configured server ID to the server console.

```lua
local identity = exports["fivemesh-sdk"]:whoami()

if identity.success and identity.server then
  print(("Bound to %s (%s)"):format(identity.server.name or "server", identity.server.id))
end
```

## Client Exports

Client exports never use the API key directly. They call back to the server
resource and the server uploads to FiveMesh.

Because any connected client can call these server events, the server ignores a
client-supplied `keyProfile` (always using the default key), accepts one upload
per player at a time with a one-second cooldown, and rejects image data larger
than 10 MB. Use the server exports when a flow needs a key profile.

```lua
local result = exports["fivemesh-sdk"]:takeImage({
  reason = "profile"
}, {
  path = "screenshots/profile",
  filename = "profile.webp"
})

if not result.success then
  print(("FiveMesh screenshot failed: %s"):format(result.error.message))
  return
end

print(result.object.publicUrl)
```

## Configuration

### config.json

All options are optional. Unknown options, wrong types, and API keys make the
SDK refuse to start with an error naming the problem, so a typo never silently
disables a feature. Changes apply when the resource restarts.

| Option                     | Default                      | Description                                                        |
| -------------------------- | ---------------------------- | ------------------------------------------------------------------ |
| `apiUrl`                   | `https://api.fivemesh.io/v1` | API base URL.                                                      |
| `serverId`                 | none                         | Connected cfx.re server ID. Required only for a global key; a server-specific key resolves it automatically. |
| `debug`                    | `false`                      | Prints the API base URL and version check result on boot.          |
| `versionCheck`             | `true`                       | Checks GitHub once on start except in local Logs mode or offline mode. |
| `offline`                  | `false`                      | Blocks SDK network requests and disables the version check. Valid with local or disabled Logs. |
| `logs.mode`                | `cloud`                      | `disabled`, `local`, `cloud`, or `hybrid`. With `offline` enabled, the default is `disabled`. |
| `logs.hybridRecentMinutes` | `60`                         | Recent interval for Hybrid searches, between 5 and 1440 minutes. |
| `logs.apiUrl`              | `https://logs.fivemesh.io`   | Logs ingestion base URL.                                           |
| `logs.environment`         | `production`                 | Environment attached to SDK-generated logs.                       |
| `logs.batchSize`           | `50`                         | Events sent per batch, from 1 to 50.                               |
| `logs.flushIntervalMs`     | `5000`                       | Flush interval in milliseconds, from 1000 to 60000.                |
| `logs.excludedIdentifiers` | `[]`                         | Native identifier types to omit, such as `["ip"]`.                 |
| `logs.integrations`        | all off                      | Automatic integrations; see [Automatic logging](#automatic-logging). |

The version check sends one unauthenticated request to the public GitHub
releases API. It sends no server, player, or key data, and a failure never
affects startup.

### Memory buffer limits

The memory store is a short buffer in front of SQLite: it answers the newest
events instantly and keeps them while the storage resource restarts. Set these
options under `logs.local`. Treat the defaults as initial rollout
values and size them for your server's traffic and available headroom.

| Setting | Default | Accepted range |
| ------- | ------- | -------------- |
| `maxEvents` | 25,000 | 1–50,000 |
| `maxSerializedBytes` | 32 MiB | 16 KiB–64 MiB in bytes |
| `maxAgeMinutes` | 60 | 1–10,080 |
| `defaultQueryMinutes` | 5 | 1–10,080, capped at the configured maximum age |
| `maxPageSize` | 100 | 1–100 |
| `maxReaders` | 5 | 1–5 |
| `maxScanEvents` | 25,000 | 1–50,000 |
| `querySliceMs` | 1 ms | 1–2 ms |
| `queryTimeoutMs` | 2,000 ms | 50–5,000 ms |

The existing per-event ceiling is 16 KiB. Searches yield to FXServer between
work slices. Time limits include scheduler waits.

### Credentials (server.cfg)

| ConVar                            | Default              | Description                                                              |
| --------------------------------- | -------------------- | ------------------------------------------------------------------------ |
| `FIVEMESH_API_KEY`                | none                 | Server API Key (`fm_server_...`) for normal setup; Developer keys also work. |
| `FIVEMESH_LOGS_API_KEY`           | `FIVEMESH_API_KEY`   | Optional dedicated key with `logs:write`.                               |
| `FIVEMESH_LOGS_QUERY_API_KEY`     | Logs/general API key | Optional dedicated Developer key with `logs:read` for `queryLogs`.      |
| `FIVEMESH_API_KEY_<PROFILE_NAME>` | none                 | Optional case-sensitive key profile used by SDK calls with `keyProfile`. |

`FIVEMESH_CDN_API_KEY` and `FIVEMESH_SERVICE_API_KEY` are accepted as fallback
key names for early adopters, but `FIVEMESH_API_KEY` is preferred.

### Legacy ConVars

These still work but are deprecated and will be removed in a future version;
the SDK prints a notice for each one it finds. A value in `config.json` always
wins, and when `config.json` has `logs.integrations`, every integration ConVar
is ignored.

| Legacy ConVar                                         | Replacement in `config.json`     |
| ----------------------------------------------------- | -------------------------------- |
| `FIVEMESH_API_URL`, `FIVEMESH_API_BASE_URL`           | `apiUrl`                         |
| `FIVEMESH_SERVER_ID`, `FIVEMESH_LOGS_SERVER_ID`       | `serverId`                       |
| `FIVEMESH_SDK_DEBUG`                                  | `debug`                          |
| `FIVEMESH_LOGS_API_URL`                               | `logs.apiUrl`                    |
| `FIVEMESH_LOGS_ENVIRONMENT`                           | `logs.environment`               |
| `FIVEMESH_LOGS_BATCH_SIZE`                            | `logs.batchSize`                 |
| `FIVEMESH_LOGS_FLUSH_INTERVAL`                        | `logs.flushIntervalMs`           |
| `FIVEMESH_LOGS_EXCLUDED_IDENTIFIERS`                  | `logs.excludedIdentifiers`       |
| `FIVEMESH_LOGS_AUTOMATIC`, `ENABLE_AUTOMATIC_LOGGING` | `fivem`, `baseevents`, `txadmin`, `ox_inventory` under `logs.integrations` |
| `FIVEMESH_LOGS_BASEEVENTS`                            | `logs.integrations.baseevents`   |
| `FIVEMESH_LOGS_OX_INVENTORY`                          | `logs.integrations.ox_inventory` |
| `FIVEMESH_LOGS_TXADMIN`                               | `logs.integrations.txadmin`      |

## License

MIT License

Copyright (c) 2026 FiveMesh
