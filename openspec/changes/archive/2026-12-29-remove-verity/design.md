## Decisions
1. **Reserved field.** An old client that still declares `proof` decodes an answer and reads an empty string, as it did without a prover. Reserving the number and the name stops a later field from being read as a proof.
2. **Batch schema version unchanged.** The envelope stays `cex-broker-action-batch/v1`. The package's response schema was strict before, so a client that validates with an earlier package version refuses the new entries and must upgrade with the broker.
3. **Transport stays.** The platform fetch is still installed on an exchange when it is created, and still refuses redirects. On Node, CCXT otherwise loads its own HTTP client on the first request.
