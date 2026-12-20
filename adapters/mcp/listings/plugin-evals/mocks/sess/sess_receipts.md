With operation list: the workspace's receipts, metadata only. Nothing was changed.

{"operation":"list","state":"ok","note":"Metadata only, never the questions or answers. This is not a complete history: it covers the issued records in this range. Call again with next_cursor for more.","scope":{"label":"issued records in this defined scope/range","complete_history":false,"custody":"archival","filters":{}},"records":[{"event_id":"evt_00000000000000000000000001","session_id":"ses_00000000000000000000000001","custody":"archival","sequence":1,"accepted_at":"2026-12-18T12:00:00.000Z","preserved_at":"2026-12-18T12:00:00.000Z","origin":"acceptance","witness":"witnessed","target_id":null,"exception":null,"content_retained":true}],"next_cursor":null}

With operation status and an event_id: that receipt's state, with no decision. Nothing was changed.

{"operation":"status","state":"ok","note":"The state of this receipt only. It holds no decision.","record":{"event_id":"evt_00000000000000000000000001","status":"available","custody":"archival","restriction":null,"deletion":null}}
