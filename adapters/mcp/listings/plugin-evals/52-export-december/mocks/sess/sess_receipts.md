---
expect:
  operation: [list, export]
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

{{file:fixtures/{input.operation}.json}}
