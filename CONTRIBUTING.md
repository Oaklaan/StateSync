# Contributing to StateSync Studio
 
Thanks for helping out. This guide covers setup, how the code is organised, and what we expect from a change. For design background read [architecture.md](ARCHITECTURE.md) first.
 
## Quick start
 
```bash
git clone <your-fork-url>
cd statesync
npm install
npm start            # http://localhost:3000
npm test             # server sync tests
```
 
Requires Node 18 or newer. No build step: the client is plain JS served from `public/`.
 
To act as two devices, open two tabs:
 
- `http://localhost:3000/?d=laptop-a`
- `http://localhost:3000/?d=tablet-b`
 
Use `?u=<name>` to switch to a different user. Use the **Simulate offline** button in the header to test the offline queue.
 
Useful environment variables:
 
| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP/WebSocket port |
| `DATA_FILE` | `./data.json` | Where server state is persisted |
 
Delete `data.json` to reset all state.
 
## Project layout
 
```
server.js            Express + ws: merge engine, conflict log, presence, persistence
public/index.html    Page shell and boot splash
public/style.css     Base theme (index.html adds a design layer on top)
public/app.js        Offline-first client: field store, queue, rendering, resume banner
public/sw.js         Service worker (app shell cache)
test/sync.test.js    Server integration tests
architecture.md      How it works
```
 
## Ground rules for changes
 
These come from the design; breaking them tends to cause subtle sync bugs.
 
1. **All working state goes through `setField(key, value)`.** Never keep user-visible state only in a JS variable or the DOM. If it should survive a refresh or follow the user to another device, it is a field.
2. **Keep fields granular.** One field per independently editable thing (`w:<id>:title`, not a whole widget object). Granularity is what lets concurrent edits merge instead of conflict.
3. **Never mutate `fields` directly** for local edits; you would skip the queue, clock and persistence.
4. **The server never trusts the client's clock ordering blindly.** Merge decisions use `(t, deviceId)`; keep `beats()` identical on client and server.
5. **Ops must be idempotent.** The client may resend after a dropped ack. Don't add server logic that double-applies a retried op.
6. **Rendering is a full re-render.** Anything you add to the UI that holds focus, caret or scroll needs a `data-focus` attribute so the renderer can restore it.
7. **Escape everything you put in HTML.** Use `esc()` for any value that came from state or another device.
8. **Don't add animations inside `#app`.** It re-renders on every keystroke and the animation would replay. Put one-off motion outside `#app` (see the boot splash).
 
## Adding a new kind of state
 
Example: remembering whether a sidebar section is collapsed.
 
1. Pick a key, for example `ui.sidebar.devices`. Use a namespace prefix (`ui.`, `draft.`, `calc.`, `pub.`, `perm.`, `w:`).
2. Write it with `setField('ui.sidebar.devices', true)` in the event handler.
3. Read it with `val('ui.sidebar.devices', false)` in the render code.
4. If it should be restored with the resume banner, add a phrase in `makeBanner()`.
5. Add a server test in `test/sync.test.js` if the key needs special merge behaviour. Plain fields work without server changes.
 
## Adding a new widget type
 
1. Add a button and `addWidget` case in the canvas toolbar and the click handler.
2. Render it in `widgetHTML(id)`.
3. Add its value label in `inspectorHTML()`.
4. Include any new properties in `snapshot()` so unsaved-change detection sees them.
 
## Changing the protocol
 
The WebSocket messages (`hello`, `push`, `ack`, `ops`, `conflicts`, `presence`) are documented in architecture.md section 6. If you change one:
 
- Update both `server.js` and `public/app.js` in the same commit.
- Update the protocol table in architecture.md.
- Add or adjust a test in `test/sync.test.js`.
 
## Testing
 
`npm test` runs `test/sync.test.js`: it starts the server on a random port with a temp data file and drives it with real WebSocket clients.
 
Please add a test when you touch merge, conflict or ack logic. Pattern:
 
```js
const A = client(port, U, 'laptop-a'); await A.opened;
A.push([{ key: 'dash.title', v: 'X', t: 100, base: 0 }]);
await wait(100);
assert.strictEqual(A.last('ack').accepted.length, 1);
```
 
Manual checklist before opening a PR (two tabs, `?d=laptop-a` and `?d=tablet-b`):
 
- [ ] Edit on A appears on B live
- [ ] Simulate offline on A, edit, go online: queue drains, devices converge
- [ ] Same-field edit on both while one is offline: conflict card appears, **Restore mine** works
- [ ] Open a fresh device: resume banner describes the right tab, widget, stage and unsaved count
- [ ] Publish wizard resumes at the same step on another device
- [ ] Typing in inputs keeps focus and caret position
- [ ] Hard refresh while offline still loads the page
 
## Code style
 
- Plain modern JavaScript, no transpiler, no framework. Keep it dependency-light.
- 2-space indent, single quotes, semicolons.
- Prefer small named functions over long handlers; comment *why*, not *what*.
- CSS custom properties live in `:root`; reuse them instead of hard-coding colours.
- Keep the client in `public/app.js` readable top to bottom: identity, state, derived model, networking, resume, rendering, events, boot.
 
## Commits and pull requests
 
- Branch from `main`: `feature/short-name` or `fix/short-name`.
- One logical change per PR. Keep diffs focused.
- Commit messages: short imperative summary (`Fix ack removing newer pending op`), optional body explaining why.
- In the PR description include: what changed, why, how you tested it (test names and the manual checklist items you ran), and screenshots for UI changes.
- All tests must pass.
 
## Reporting bugs
 
Open an issue with:
 
- What you did, what you expected, what happened
- Whether it involved offline mode, two devices, or a reload
- Browser and Node version
- The raw synced state if relevant (sidebar, **Inspect raw synced state**)
 
## Good first contributions
 
- Real login so the server derives the user from a session
- Server-side enforcement of the `viewer` role in `applyOps`
- Capture scroll position and caret as synced state
- A replay timeline built from an op log
- CRDT-based merging for the scratchpad (for example Yjs)
- A shipped client smoke test (jsdom or Playwright)
 
See "Known limitations and extensions" in architecture.md for more.
 
## License
 
By contributing you agree your work is released under the project's MIT license.
 
