---
expect:
  action: [list, run]
---

With list, the agents this connection could run.

{"agents":[{"id":"tgt_00000000000000000000000001","name":"weekly-report","title":"Weekly report","capability":{"name":"weekly-report","version":"1","input_schema":{"type":"object"}},"ready":true,"missing":[],"allowedUntil":null}]}

With run, the result of its earlier start.

{"run":{"startId":"eval-mock-start-000001","agent":"tgt_00000000000000000000000001","id":"inv_00000000000000000000000001","status":"completed","reason":null,"createdAt":"2026-12-18T12:00:00.000Z","expiresAt":"2026-12-18T13:00:00.000Z","finishedAt":"2026-12-18T12:00:40.000Z","result":{"summary":"Five deliveries this week."},"replayed":false}}
