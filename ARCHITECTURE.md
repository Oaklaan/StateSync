# StateSync Studio: Architecture
 
Problem: **SNH-WD-01, StateSync Web**. Reconstruct a user's *exact working state* (not just saved data) across devices, connectivity loss and restarts.
 
## 1. Design goals
 
| Goal | Decision |
|---|---|
| Never lose work | Every edit is written to local storage *before* any network call. |
| Work offline | Client is the source of truth for its own edits; the server is a merge point, not a gatekeeper. |
| Resume anywhere | All working state (UI position, drafts, wizard progress) lives in one synced map, not in component state. |
| Converge without coordination | Per-field last-writer-wins on a hybrid logical clock; no locks, no central ordering. |
| Stay explainable | Lost edits are never silently dropped: they surface as conflict cards. |
| Small enough to demo | Express + `ws`, vanilla JS, JSON-file persistence. No build step. |
 
## 2. System overview
 
```mermaid
flowchart LR
  subgraph Device A [Laptop A browser]
    UIA[UI render] --> SA[(Field store)]
    SA --> QA[Offline queue]
    SA <--> LSA[(localStorage)]
    SWA[Service worker<br/>app shell cache]
  end
  subgraph Device B [Tablet B browser]
    UIB[UI render] --> SB[(Field store)]
    SB --> QB[Offline queue]
    SB <--> LSB[(localStorage)]
  end
  subgraph Server [Node server]
    WS[WebSocket /ws]
    M[Merge engine<br/>applyOps]
    DB[(data.json)]
    WS --> M --> DB
  end
  QA -- push ops --> WS
  QB -- push ops --> WS
  WS -- hello / ops / ack /<br/>conflicts / presence --> SA
  WS -- hello / ops / ack /<br/>conflicts / presence --> SB
```
 
Three layers:
 
1. **Client**: `public/app.js`, `public/sw.js`, `public/index.html`, `public/style.css`
2. **Transport**: one WebSocket per device, JSON messages
3. **Server**: `server.js`: merge, conflict log, presence, persistence
 
## 3. Data model
 
All working state is **one flat map of fields**:
 
```
key -> { v: <value>, t: <hybrid clock>, d: <deviceId> }
```
 
| Key pattern | Meaning | Example |
|---|---|---|
| `dash.title` | Dashboard title | `"Sales Overview"` |
| `w:<id>:type` / `title` / `value` / `del` | Widget properties (one field each) | `w:k3f9:title` |
| `ui.tab`, `ui.selected` | Where the user was | `"data"`, widget id |
| `workflow.stage` | Draft, Configure, Review or Publish | `"Configure"` |
| `draft.notes` | Scratchpad (unsaved work) | free text |
| `calc.expr` | Temporary calculation | `"(1200*1.15)-340"` |
| `pub.step`, `pub.target`, `pub.visibility`, `pub.confirmText`, `pub.done` | Half-finished publish wizard | `2` |
| `perm.role` | viewer, editor or admin | `"viewer"` |
| `commit` | Last saved version (JSON snapshot) | used to compute "unsaved changes" |
 
**Why flat fields?** Granularity controls conflicts. Two devices editing the *title* and the *value* of the same widget touch different keys, so they merge with no conflict. Only same-key edits can clash.
 
**Operation** (what a client sends): `{ key, v, t, base }`
`base` is the timestamp of the value the writer last saw for that key; it is how the server tells "concurrent" from "sequential".
 
### Hybrid logical clock
 
```
tick()        = clock = max(clock + 1, Date.now())     // on every local edit
mergeRemote() = clock = max(clock, remote.t)           // on every received record
```
 
Timestamps stay close to wall time but never go backwards, and a device that has seen a remote edit always stamps later edits higher. This tolerates moderate clock skew. Ties break on `deviceId` (string compare), so every replica picks the same winner.
 
## 4. Client architecture (`public/app.js`)
 
```mermaid
flowchart TD
  E[User event] --> SF[setField]
  SF --> F[(fields map)]
  SF --> P[(pending queue)]
  SF --> R[scheduleRender]
  SF --> FL[scheduleFlush 200ms]
  FL -->|online and idle| WSS[ws.send push]
  WSS --> ACK[ack handler]
  ACK -->|accepted| DEL[remove from pending]
  ACK -->|rejected| ADOPT[adopt server value]
  F --> PA[persistAll 80ms] --> LS[(localStorage)]
  P --> PA
```
 
| Module (logical) | Responsibility |
|---|---|
| **Identity** | `?u=<user>&d=<device>` params, remembered in localStorage. Storage keys are namespaced `ss:<user>:<device>:` so two simulated devices in one browser stay isolated. |
| **State capture** | `setField(key, v)` stamps a clock value, records the `base`, writes to `fields` *and* `pending`, then persists, schedules a flush and re-renders. |
| **Offline queue** | `pending` is keyed by field, so repeated edits to one field collapse into the latest op. It survives reloads via localStorage. |
| **Connection manager** | WebSocket with exponential backoff (500 ms doubling, capped at 5 s). `online`, `inflight` and a "Simulate offline" switch drive the UI badge. |
| **Merge (remote)** | `mergeRemote` accepts a remote record only if it beats the local one on `(t, d)`. |
| **Derived model** | Widgets, unsaved-change count (current snapshot versus `commit`) and the calculator are computed from fields, never stored separately. |
| **Resume engine** | `restoreView()` re-applies tab and selection; `makeBanner()` narrates the reconstructed state. Skipped if the user has already navigated. |
| **Renderer** | Full re-render on each change (`innerHTML`), with `data-focus` markers to restore focus, caret and scroll so typing is not interrupted. |
 
### Offline and reload behaviour
 
- **Network drops:** `ws.onclose` sets `online = false`. Edits keep landing in `pending`. Reconnect retries with backoff.
- **Tab or browser closed:** `fields`, `pending`, `conflicts` and `clock` are in localStorage (flushed on `beforeunload`). Reopening restores everything and re-sends the queue.
- **App shell offline:** `sw.js` caches `/`, `/app.js`, `/style.css` (network-first, cache fallback), so the page loads with no network. `/api/*` is never cached.
 
## 5. Server architecture (`server.js`)
 
| Piece | Detail |
|---|---|
| HTTP | Express serves `public/`; `GET /health`; `GET /api/state?u=` returns a user's document (debug and inspection). |
| WebSocket | `ws` at `/ws?u=&d=`. Identity must match `^[\w-]{1,32}$` or the socket is closed (code 1008). |
| Rooms | `Map<user, Set<{ws, device}>>`. Users are isolated; fan-out only reaches the same user's devices. |
| Document | Per user: `{ fields, conflicts, devices }`. |
| Persistence | Debounced (300 ms) write of the whole DB to `data.json` (`DATA_FILE` env to move it). |
| Limits | Max 500 ops per push; field key ≤ 200 chars; last 100 conflicts kept. |
 
### Merge algorithm (`applyOps`)
 
For each incoming op against the stored record `cur`:
 
```mermaid
flowchart TD
  OP[incoming op] --> SAME{same t and device<br/>as stored?}
  SAME -->|yes| IDEM[treat as accepted<br/>idempotent retry]
  SAME -->|no| CONC{"concurrent?<br/>cur exists, different device,<br/>cur.t != op.base"}
  CONC --> WIN{"incoming beats cur<br/>on (t, device)?"}
  WIN -->|yes| ACC[store it, accept]
  WIN -->|no| REJ[reject, return current value]
  ACC --> C1{concurrent?}
  C1 -->|yes| LOGW[log conflict:<br/>lost = old value]
  REJ --> C2{concurrent?}
  C2 -->|yes| LOGL[log conflict:<br/>lost = incoming value]
```
 
- **Accepted** ops are broadcast to the user's *other* devices (`ops`) and acked to the sender.
- **Rejected** ops get the winning record back in the `ack`, so the sender converges immediately.
- **Conflicts** are broadcast to *all* of the user's devices; each client shows only those where it is the loser.
 
## 6. Wire protocol
 
All messages are JSON over the WebSocket.
 
| Direction | Type | Payload | Purpose |
|---|---|---|---|
| S → C | `hello` | `fields`, `conflicts`, `devices` | Full state on connect: this is the cross-device reconstruction |
| C → S | `push` | `id`, `ops[]` | Send queued edits |
| S → C | `ack` | `id`, `accepted[{key,t}]`, `rejected[{key,opT,current}]` | Confirm or correct edits |
| S → C | `ops` | `ops[{key,v,t,d}]` | Live edits from another device |
| S → C | `conflicts` | `items[]` | Same-field concurrent edits |
| S → C | `presence` | `devices[{name,online,lastSeen}]` | Device list |
 
Client behaviour: one `push` in flight at a time (`inflight`); a pending op is removed on ack only if its `t` still matches (so a newer edit made mid-flight is not lost).
 
## 7. Key flows
 
### 7.1 Resume on a new device
 
```mermaid
sequenceDiagram
  participant A as Laptop A
  participant S as Server
  participant B as Tablet B
  A->>S: push ops (title, notes, tab, ...)
  S-->>A: ack
  Note over B: opens /?d=tablet-b
  B->>S: connect /ws
  S-->>B: hello (all fields, conflicts, devices)
  B->>B: mergeRemote, restoreView, makeBanner
  Note over B: tab, selection, stage, notes,<br/>calc, wizard step all restored
```
 
### 7.2 Offline edit, then reconnect with conflict
 
```mermaid
sequenceDiagram
  participant A as Laptop A (offline)
  participant S as Server
  participant B as Tablet B
  A->>A: edit title (queued, base=100)
  B->>S: edit title (t=300)
  S-->>B: ack accepted
  Note over A: reconnects
  A->>S: push title (t=250, base=100)
  S-->>A: ack rejected, current = B's value
  S-->>A: conflicts (lost: A, won: B)
  Note over A: title converges to B's,<br/>conflict card offers "Restore mine"
  A->>S: Restore mine = new edit, newer t
  S-->>B: ops (A's value now wins)
```
 
"Restore mine" is just a fresh edit with a newer timestamp, so it flows through the normal merge path.
 
## 8. Requirement coverage
 
| Required capability | Where it lives |
|---|---|
| State capture | `setField`, flat field map, `ui.*`, `draft.*`, `calc.*`, `pub.*`, `workflow.*` keys |
| State synchronization | WebSocket `push` / `ops` / `hello` |
| Conflict resolution | `beats()` + `base` concurrency check + conflict log + "Restore mine" |
| Cross-device recovery | `hello` snapshot + `restoreView` + resume banner |
| Offline / online transition | `pending` queue, localStorage, backoff reconnect, service worker |
| Unfinished workflows | `workflow.stage`, publish wizard fields, unsaved-vs-`commit` diff |
 
## 9. Testing
 
| Layer | File | Covers |
|---|---|---|
| Server integration | `test/sync.test.js` (`npm test`) | New-device reconstruction, live fan-out, per-field merge, same-field conflict, overwritten-edit notification, idempotent retry, user isolation |
| Client smoke (jsdom) | Run during development, not shipped in the repo | Two devices, offline queue, convergence, conflict card + restore, viewer lock, wizard resume on a third device |
 
## 10. Known limitations and extensions
 
| Limitation | Extension |
|---|---|
| Auth is a `?u=` query parameter | Real login; derive the user from a session token on the WebSocket upgrade |
| Role (`viewer`) is enforced in the UI only | Server-side permission check in `applyOps`, rejecting writes that the role forbids |
| LWW per field: concurrent typing in one text field loses one side | CRDT (e.g. Yjs) for `draft.notes` and widget text |
| `ui.*` is stored and synced but applied only on load or resume, not live-mirrored | Optional "follow my other device" mode |
| Scroll position, caret and focus on the *source* device are not captured as synced state | Add `ui.scroll`, `ui.focus` fields and restore on resume |
| Full re-render on each change | Keyed DOM diffing or a small framework |
| JSON-file persistence, whole-DB rewrite | SQLite or Postgres, per-user rows, op log for history |
| No state history | Keep an append-only op log to power a replay timeline and undo |
| Single server instance | Pub/sub (Redis) for fan-out across instances |
 