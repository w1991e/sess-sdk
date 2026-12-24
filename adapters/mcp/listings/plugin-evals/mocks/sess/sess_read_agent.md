---
expect:
  action: [list, status]
---

With list, the connected agents.

{"agents":[{"id":"tgt_00000000000000000000000001","name":"weekly-report","title":"Weekly report","shared":false,"enabled":true,"verified":true,"verifiedUntil":"2027-01-17T12:00:00.000Z","canStart":false,"missing":[]}]}

With status, one agent and its verification deadline.

{"agent":{"id":"tgt_00000000000000000000000001","name":"weekly-report","title":"Weekly report","shared":false,"enabled":true,"verified":true,"verifiedUntil":"2027-01-17T12:00:00.000Z","canStart":false,"missing":[],"site":"https://agent.example","version":1,"capability":{"name":"weekly-report","version":"1","input_schema":{"type":"object"}},"audiences":["https://agent.example"],"grantLifetimeSeconds":3600,"budget":{"maxConcurrent":1,"maxStartsPerDay":10},"started":0,"completed":0,"description":null,"attribution":null,"ask_again":false,"default_expires_in":null,"verification":{"status":"verified","verifiedAt":"2026-12-18T12:00:00.000Z","expiresAt":"2027-01-17T12:00:00.000Z","note":"Verified until 2027-01-17T12:00:00.000Z. To keep the agent ready, keep the document published and call verify before then. After that date it cannot be started until it is verified again."}}}
