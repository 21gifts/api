<!-- Changes the database or database access? Put the exact line "⚠️ 🗄️ Attention: database change" in the visible summary below (not inside <details>), or the "Database change notice" check fails. -->

## Summary

<!-- One or two sentences describing the change. -->

## Changes

-
- Events: <!-- For each event this change touches: what the source sends, how the api forwards it, and how the open app gets it within a second. Otherwise: "no event touched". Rule: CONTRIBUTING.md, "Hard rule: every event reaches the user in under one second, event-based". -->

## Test plan

- [ ] `bun run typecheck`
- [ ] `bun run lint`
- [ ] `bun run test:coverage` (100% threshold respected)
- [ ] `bun run build`
- [ ] Manual smoke: `GET /healthz` returns `200 {"status":"ok",...}`

## Notes

<!-- Optional context, alternatives considered, follow-ups. -->
