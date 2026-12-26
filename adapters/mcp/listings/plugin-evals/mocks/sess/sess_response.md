With a handle and revision: No answer yet: the form is still open and takes an answer until it expires; sess_response reads it later, while Sess keeps it, with the same handle and revision. This server cannot wake you when the answer comes. A second sess_request or sess_ask makes a second exchange and leaves the first open.

{"interaction":{"handle":"sh_EvalMockHandle00000000","revision":1,"state":"waiting"}}

With check_names:

{"names":[{"name":"chemistry-4b","free":true},{"name":"chemistry-4b-friday","free":true}]}

With inbox:

{"inbox":{"id":"tgt_00000000000000000000000002","name":"chemistry-4b","address":"https://sess.example/a/chemistry-4b","title":"What should we go over on Friday?","status":"active","started":2,"createdAt":"2026-12-13T12:00:00.000Z"},"view":"unread","answers":[{"status":"completed","startedAt":"2026-12-13T13:00:00.000Z","completedAt":"2026-12-13T13:01:00.000Z","response":{"eventId":"evt_00000000000000000000000001","session_id":"ses_00000000000000000000000001","actionId":"submit","data":{"topic":"Balancing redox equations"},"verified":true,"actorAssurance":"link_holder","readAt":null}},{"status":"completed","startedAt":"2026-12-13T14:00:00.000Z","completedAt":"2026-12-13T14:02:00.000Z","response":{"eventId":"evt_00000000000000000000000002","session_id":"ses_00000000000000000000000002","actionId":"submit","data":{"topic":"Molar mass","student":"Ana"},"verified":true,"actorAssurance":"link_holder","readAt":null}}],"next_cursor":null}

With list_inboxes:

{"inboxes":[{"id":"tgt_00000000000000000000000002","name":"chemistry-4b","address":"https://sess.example/a/chemistry-4b","title":"What should we go over on Friday?","status":"active","started":2,"createdAt":"2026-12-13T12:00:00.000Z"}],"next_cursor":null}

With recent:

{"recent":[{"handle":"sh_EvalMockHandle00000001","kind":"exchange","created_at":"2026-12-18T09:00:00.000Z","revision":1,"cached_state":"waiting","cached_at":"2026-12-18T09:05:00.000Z"},{"handle":"sh_EvalMockHandle00000002","kind":"group_ask","created_at":"2026-12-12T15:00:00.000Z","revision":1,"cached_state":"open","cached_at":"2026-12-12T15:00:00.000Z"}],"next_cursor":null}
