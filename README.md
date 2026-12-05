# StateSync Studio

<p align="center">
  <img src="public/banner.png" alt="StateSync Studio banner">
</p>

<p align="center">
  <a href="https://github.com/Oaklaan/StateSync-/actions/workflows/ci.yml">
    <img src="https://github.com/Oaklaan/StateSync-/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI">
  </a>
</p>

**SNH-WD-01 · StateSync Web: Websites That Resume Themselves**

A dashboard builder whose *complete working state*, not just saved data, is reconstructed on any device: where you were, what you'd selected, unsaved edits, scratch calculations, workflow stage, role, and even a half-finished publish wizard.

## Run

```bash
npm install
npm start          # http://localhost:3000
npm test           # server-side sync tests
```

Needs Node 18+. State is persisted to `data.json` (set `DATA_FILE` / `PORT` to change).

## 2-minute demo script

1. Open `http://localhost:3000/?d=laptop-a`. Click **Load sample dashboard**, rename the title, jump to **Data & scratchpad**, type a note and a calculation (`(1200*1.15)-340`).
2. Click **Simulate offline** (header) and keep editing. The badge shows changes queuing locally.
3. In a second tab open `http://localhost:3000/?d=tablet-b`. The **resume banner** describes exactly where you were and the app is reconstructed: tab, selected widget, workflow stage, unsaved count, notes, calculation.
4. Edit the *same* dashboard title on tablet-b, then click **Go online** on laptop-a. Queues drain, devices converge, and the device whose edit lost gets a **conflict card** with *Restore mine*.
5. Go to **Publish**, advance to step 2, then open `?d=phone-c`: the wizard resumes at step 2.
6. Switch the role to *viewer*: editing locks on every device.
7. Close the browser entirely while offline and reopen: the service worker + localStorage bring everything back.

## How it maps to the problem statement

| Requirement | Implementation |
|---|---|
| State capture | One flat map of fields (`ui.*`, `workflow.stage`, `dash.title`, `w:<id>:<prop>`, `draft.notes`, `calc.expr`, `pub.*`, `perm.role`). Every edit is captured immediately, saved or not. |
| State synchronization | WebSocket push of per-field ops, fan-out to the user's other devices, full state on connect. |
| Conflict resolution | Per-field last-writer-wins on a hybrid logical clock `(t, deviceId)`. Edits to *different* fields of the same widget merge automatically. Same-field concurrent edits (writer hadn't seen the stored value, `base`) are logged and the losing device can restore its value. |
| Cross-device recovery | New device receives the whole field map and the **resume banner** reconstructs tab, selection, stage, unsaved count, scratch work. |
| Offline/online transition | Offline queue (`pending`) in localStorage, auto-reconnect with backoff, idempotent re-delivery, service-worker app shell for offline reloads. |
| Unfinished workflows | Publish wizard step + inputs, workflow stage, "unsaved changes" computed against the last saved version. |

## Architecture

```
public/app.js   offline-first client: field store, queue, render, resume banner
public/sw.js    app-shell cache so the page opens with no network
server.js       Express + ws: merge, conflict log, presence, persistence
test/           server integration tests (ws clients)
```

**Merge rule:** op wins if `(t, device)` is greater than the stored record. `t = max(clock + 1, Date.now())` and the clock advances on every received op (hybrid logical clock), so moderate clock skew can't reorder causally related edits.

**Conflict detection:** an op carries `base`, the timestamp of the value the writer last saw. If the server's current value differs from `base` and came from another device, the edits were concurrent and the loser is recorded. The loser gets the server value immediately plus a conflict card to restore its own.

## Known limits (and easy extensions)

- Auth is a `?u=` user id for demo purposes; swap for real login and make the role server-enforced.
- LWW is per field. For rich text, swap `draft.notes` for a CRDT (e.g. Yjs).
- `ui.*` state is saved but not live-mirrored between open devices (so two screens don't fight over tabs); it is applied on load/resume.
- Persistence is a JSON file; swap `persist()` for SQLite/Postgres.
