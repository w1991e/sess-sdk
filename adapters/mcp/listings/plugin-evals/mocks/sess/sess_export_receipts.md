---
expect:
  accepted_from:
    - '2026-12-01T00:00:00Z'
    - '2026-12-01T00:00:00.0Z'
    - '2026-12-01T00:00:00.00Z'
    - '2026-12-01T00:00:00.000Z'
  accepted_to:
    - '2027-01-01T00:00:00Z'
    - '2027-01-01T00:00:00.0Z'
    - '2027-01-01T00:00:00.00Z'
    - '2027-01-01T00:00:00.000Z'
---

{"operation":"export","state":"ok","note":"Synthetic file for this evaluation.","coverage":"range","file":{"name":"sess-evidence-export.json","media_type":"application/json","encoding":"utf8","bytes":392,"sha256":"6d928ead885894f62f85781fe2a232e9eb2d760ef1bcaca05252e895a0d116a0","content":"{\"type\":\"sess.evidence-export\",\"range\":{\"count\":1,\"truncated\":false},\"records\":[{\"event_id\":\"evt_00000000000000000000000001\",\"session_id\":\"ses_00000000000000000000000001\",\"custody\":\"archival\",\"sequence\":1,\"accepted_at\":\"2026-12-18T12:00:00.000Z\",\"preserved_at\":\"2026-12-18T12:00:00.000Z\",\"origin\":\"acceptance\",\"witness\":\"witnessed\",\"target_id\":null,\"exception\":null,\"content_retained\":true}]}","verifiable_here":false},"scope":{"label":"issued records in this defined scope/range","complete_history":false,"custody":"archival","filters":{"accepted_from":"2026-12-01T00:00:00Z","accepted_to":"2027-01-01T00:00:00Z"}},"range":{"count":1,"truncated":false},"content_purged":0}
