# Progress storage maintainer notes

The app saves progress in the `learn-pickleball-progress` IndexedDB database. Schema version 1 contains one `progress` object store. Each normal or study namespace has a record with format version 1, a unique ID, reset generation, revision, placement workflow metadata, progress, the accepted LocalStorage source values, and recovery copies.

## Boundaries and invariants

- `app.js` renders progress, displays storage choices and notices, and keeps session-only actions in memory. `content/progress-service.js` applies learning actions synchronously. `content/progress-store.js` owns validation, imports, conflict decisions, and refresh hints. `content/indexeddb-adapter.js` owns database connections and transactions.
- Each action reads the current record, checks its captured preconditions, applies the action, and writes inside one IndexedDB `readwrite` transaction. Report a durable save only after transaction completion. Keep network requests, timers, and UI work outside that transaction.
- Reset changes the generation in place. A new record has a new ID. Placement selection and restart also check placement revision, while diagnostic answers check their workflow token. These checks protect newer progress from stale controls in other tabs.
- BroadcastChannel messages are hints. Re-read on a message, `pageshow`, or visibility return. The repository still checks the latest record during every write. An already-visible tab may show an older snapshot until it receives a hint or refreshes.
- Normal progress and the `baseline`, `discovery`, and `atlas` study conditions use distinct record keys. A reset affects only its active namespace. The legacy `loadProgress`, `saveProgress`, and `clearProgress` helpers in `content/progress.js` are retained for old contracts. Current app writes go through the repository.

## Migration and rollback

When no IndexedDB record exists and both v2 LocalStorage keys are absent, the app initializes a fresh record. If either key exists, the learner chooses a valid plain or coordinated copy, or explicitly starts fresh. The matching coordinated copy is recommended and includes its generation and recovery copies. A readable malformed source remains available in the recovery download. V1 is not imported.

The app retains both `learn-pickleball:v2` and `learn-pickleball:v2:coordinated`, or their study equivalents. The accepted source values are stored with the IndexedDB record. A later change to either source pauses durable actions and offers a recovery choice. Choosing a copy preserves the current IndexedDB progress and readable source values in recovery before replacement. The learner can download recovery data or explicitly remove recovery copies.

IndexedDB and LocalStorage do not share a transaction. The app checks sources before and after a write, but an old write that is overwritten before it is observed can be missed. Ask alpha testers to close or reload older tabs before importing or resolving a conflict. An older build reads LocalStorage and cannot see newer IndexedDB-only work. Before rollback, pause writes and download the available copies. Reconcile them explicitly when returning to the new build.

## Failure and maintenance risks

| Risk | Maintainer action |
| --- | --- |
| Database unavailable, full, aborted, or blocked | Preserve the last committed record. The app can continue in memory, show an unsaved notice, and download available work. Retry confirmed aborts in order and remove only committed actions. A failed reset must leave the saved record intact. |
| Uncertain commit outcome | Hold the affected action and later actions for review and download. Replaying an attempt or practice log without knowing whether it committed can duplicate it. Durable operation receipts are a possible future improvement. |
| Database upgrade | Keep database schema version separate from record format. Close old connections on `versionchange`, show blocked upgrades, and preserve pending work. Test both cooperative and uncooperative older connections before shipping an upgrade. |
| Recovery growth and quota | Recovery copies and retained source values can grow. No automatic cleanup limit is implemented. Offer download and explicit cleanup, and test quota errors before changing retention. |
| Corrupt or future-format records | Preserve the original. Refuse unsafe updates and offer a download. Do not delete the database as routine error recovery. |
| Browser storage and privacy | Site data can be cleared, restricted, temporary in private browsing, or evicted. Records belong to one origin and browser profile. Same-origin scripts can read them. There is no account, server backup, or cross-device sync. |
| Curriculum and format changes | Keep unknown top-level fields, known-lesson extensions, and unknown lessons during ordinary writes. Review compatibility when changing persisted fields or lesson, page, and activity IDs. Route aliases alone do not migrate progress. |

## Validation

Run `npm run check` and `npm run test:ui`. Repository tests use a serialized in-memory adapter to exercise conflict and failure outcomes. The browser suite uses real IndexedDB in Chrome/Chromium and covers multiple tabs, migration, retry, upgrades, and focus. Verify Safari/WebKit, Firefox, a mobile browser, private or blocked storage, and screen-reader behavior separately before release. Validate rollback and mixed versions with disposable profiles and an actual old build before changing the compatibility policy.

The application is alpha and has not been actively used according to the project context. Existing trial or personal progress can still matter, so keep the explicit import and recovery paths until their retirement has been reviewed.

References: [IndexedDB specification](https://www.w3.org/TR/IndexedDB-3/) and [WebKit storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/).
