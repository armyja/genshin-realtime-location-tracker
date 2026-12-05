# Point Filters and Mark Undo History

Status: design backlog; not implemented yet.

## Choosing which points to show

Entry: overlay **Settings → Point visibility**.

- Provide **Collection priorities** and **Show all** presets, with per-type checkboxes. Collection priorities keeps chests, oculi, Seelies, challenges, and similar collectible targets, while hiding ordinary interactions such as “Sit” by default.
- Show concrete types under each category. In the SQLite data, V3 “Sit” is categorized as “Viewpoints”; different regions use different `item_id` values, and names may have leading spaces. Filter using normalized concrete types rather than hiding the entire category.
- Apply the filter on the server before slicing the nearby-point list so the target card, radar, paging, and counts all use the same result. If the locked target is filtered out, unlock it and select the nearest visible point.
- Filtering changes visibility only; it does not change completion records. Hiding one individual point is deferred to a later version.

## Undoing an accidental completion

Entry 1: after a successful mark, briefly show **Completed: point name — Undo** in the overlay; keep it available for about 8 seconds. The undo action is bound to the operation ID just written. It must still affect the original point if the player moves, changes targets, or refreshes the list.

Entry 2: **Settings → Mark history**. Show the latest 20 operations by default, newest first, with a load-more option. Each entry shows its time, point name, map or region, previous state, and new state, and can be undone individually. History must not depend on current location, nearby radius, or point filters. Clearly label operations that have been undone or superseded.

### Server contract

- Store durable mark-operation records in SQLite. Commit each valid mark write and its history entry in the same transaction, then return an operation ID. Record the map, point, source, timestamp, official and V3 records involved, and each side’s before and after states. Keep `my_mark` as the current-state source and use `/api/marks/since` to distribute changes.
- Undo takes an operation ID, restores each side to its original state (including “in progress,” unmarked, or a record that did not previously exist), writes an undo record referencing the original operation, and uses the existing sync channel. Repeating the same undo request must apply it only once.
- Before undoing, check whether any involved record has a later write. If either side has changed, show “This point has newer updates; review the latest record” instead of overwriting progress from another device or browser. Compare each record’s version; comparing only its current value is insufficient.
- History starts when the feature ships. The existing database can reliably provide only the current state left by past operations.
- Start with single-operation undo; consider batch operations later.
