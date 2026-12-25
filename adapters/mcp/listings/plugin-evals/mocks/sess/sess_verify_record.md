---
expect:
  content: '{"type":"sess.archival-envelope","version":1}'
---

{"verification":{"kind":"archival_envelope","outcome":"invalid","reason":"malformed","genuine_at_signing":"not_checked","eligible_now":"not_checked","content":"not_checked","rounds":"not_checked","answers":[],"issuer":"https://issuer.example","checked_at":"2026-12-19T12:00:00.000Z","sent":"nothing","summary":"Not verified: something that was checked failed. This receipt record is not in the form Sess issues, so nothing was forwarded to the verifier.","boundary":"A receipt shows what Sess accepted from someone holding the link. It does not show who answered, or that anything was done afterwards."}}
