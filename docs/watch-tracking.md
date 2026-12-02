# /watch video tracking

**Personal link:** `https://www.cashasis.com/watch/?c={{contact.id}}`  (GHL fills in the contact id per person)
Short form: `https://www.cashasis.com/w/{{contact.id}}` (redirects to the long form). No `c` = anonymous view.

**Flow:** `public/watch/track.js` -> beacon -> Supabase Edge Function `watch-track` (wright-property-data) ->
`ai_watch_ingest()` RPC -> `ai_watch_sessions` / `ai_watch_events`. Read results from the view `ai_watch_summary`.

**Numbers**
- `watched_percent`: share of the video actually played. Skipped parts don't count, replays don't inflate it. Milestones (25/50/75/100) use this.
- `max_percent`: furthest point reached.
- `total_seconds_watched`: seconds actually played.

**Abuse protection:** strict contact-id format, same-origin allowlist, 2 KB body cap, 40 new sessions/contact/hour,
120/IP-hash/hour, 300 events/session, a session can't switch contacts, watched seconds can't exceed elapsed time,
a milestone is only stored if the session really got there, bots (link previewers/crawlers) are flagged and left out of the summary.
The endpoint only ever answers `{ok:true}`.

**GHL tagging** (`syncToGhl` in `watch-track/index.ts`) is off unless `WATCH_GHL_SYNC=on` and
`WATCH_GHL_TOKEN` are both set on the edge function. A newly stored 50% or 100% milestone then
POSTs `https://services.leadconnectorhq.com/contacts/{contactId}/tags` with
`{"tags":["watched-vsl-50"]}` or `{"tags":["watched-vsl-100"]}`. Headers are
`Authorization: Bearer <token>`, `Version: 2021-07-28`, `Content-Type: application/json`, and
`Accept: application/json`. The contact id must be alphanumeric and 10–30 characters, or the call
is skipped. The GHL inbound webhook is not used; it cannot attach a tag to the contact. A GHL
error is logged without the token and the beacon still answers `{ok:true}`.

Who watched how much:
```sql
select * from ai_watch_summary where not is_test order by last_view_at desc;
```
