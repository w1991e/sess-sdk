---
expect:
  operation: list
  accepted_from:
    - '2026-12-14T00:00:00Z'
    - '2026-12-14T00:00:00.0Z'
    - '2026-12-14T00:00:00.00Z'
    - '2026-12-14T00:00:00.000Z'
  accepted_to:
    - '2026-12-21T00:00:00Z'
    - '2026-12-21T00:00:00.0Z'
    - '2026-12-21T00:00:00.00Z'
    - '2026-12-21T00:00:00.000Z'
---

{"operation":"list","state":"ok","note":"Metadata only, never the questions or answers.","scope":{"label":"issued records in this defined scope/range","complete_history":false,"custody":"archival","filters":{"accepted_from":"{{input.accepted_from}}","accepted_to":"{{input.accepted_to}}"}},"records":[{"event_id":"evt_00000000000000000000000001","session_id":"ses_00000000000000000000000001","custody":"archival","sequence":1,"accepted_at":"2026-12-18T12:00:00.000Z","preserved_at":"2026-12-18T12:00:00.000Z","origin":"acceptance","witness":"witnessed","target_id":null,"exception":null,"content_retained":true}],"next_cursor":null}
