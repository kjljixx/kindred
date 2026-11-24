- Build frontend with `npm run build`
- Keep the generated `src/kindred/static/dist/` files after building. The HTTPS
  development site serves these files, so restoring or deleting them leaves the
  running site on an older frontend. Include the built files with frontend changes.

## Google Docs sync architecture

- `frontend/src/app.js` owns the sync coordinator. After the initial pull establishes a
  `{ documentId, revisionId }` target, editor transactions are queued in order as
  `{ transaction, before }`. Only document-changing, local transactions are queued;
  pull/conversion and compatibility-repair transactions are intentionally skipped.
- The coordinator polls the Google revision, pulls remote-only changes, and drains the
  local queue against the current revision. It permits one sync at a time. Failed
  transactions stay queued so a later poll can retry them.
- `frontend/src/gdocsSync.js` is the translation boundary. It converts a ProseMirror
  transaction plus its pre-transaction document (`before`) into Google Docs
  `batchUpdate` requests. Position mapping must use that pre-transaction document:
  Google indexes and ProseMirror node positions are not interchangeable.
- Local edits and pulls are merged, not overwritten. `frontend/src/gdocsRebase.js` keeps a
  journal of every document-changing editor transaction since the last state shared with
  Google (queued edits plus skipped compatibility repairs). A pull that arrives while edits
  are pending diffs `journal[0].before` against the pulled document (space and no-break space
  compare equal), maps the journaled steps over that diff (prosemirror-collab style
  invert/apply/re-apply), rewrites the queue entries onto the pulled document and revision,
  and dispatches the merge as one `skipGoogleDocsSync: "rebase"` transaction. Edits that
  cannot be mapped are dropped with a status message; if the merge cannot run, the pull
  replaces the editor and discards the pending edits with a status message. Pushes still rely
  on `targetRevisionId` (Google transforms them over remote edits); after such a push the
  coordinator pulls (`googleDocsPullRequired`) so the editor sees the remote edit before any
  later queued edit is pushed.
- Structural requests (`insertTable`, row, or column inserts) run in their own phase.
  The code reads the document back after each phase because inserted structures change
  Google indexes before cell text or styling can be applied.
- Tables require special boundary handling. A paragraph separator between tables may
  need to remain for editor compatibility, while Google forbids deleting the final
  segment newline and requires `insertTable` to target an existing paragraph. Preserve
  the final paragraph and use its position; only replace a non-terminal separator.
- Google Docs API calls live in `src/kindred/server.py` under `/api/google-docs/*`;
  the frontend does not call Google directly. Relevant regressions belong in
  `frontend/test/gdocsSync.test.js`, especially for generated request sequences and
  table-boundary positions.

## Math detection

- `frontend/src/mathTextDetector.js` identifies plain-text math and wraps detected ranges in `span.render-latex`.
- Before math tokenization, URLs, email addresses, and supported phone-number formats are protected so their fragments cannot be classified as math. Keep new identifier-like formats in this protected-piece pass rather than adding range-level exclusions.
- Math ranges expand only to whitespace or text-punctuation (`.`, `;`, `:`, `!`, `?`) boundaries; do not include adjacent prose punctuation.
- Add regressions for detection-boundary changes in `frontend/test/mathTextDetector.test.js`.
