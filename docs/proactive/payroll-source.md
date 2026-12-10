# D7 · Paycheck and charge notices from signed transaction receipts

The morning briefing can save private paycheck and charge notices after the owner enables one read-only transaction source. The installation needs a trusted institution-backed producer, such as a gateway that reads the owner's selected account and signs normalized transaction rows. The app verifies the gateway's signature and binds the receipt to the active owner grant, source, account and transaction identity. It cannot independently check a gateway's claims about the institution. There is no bundled bank connector. Merchant emails, unsigned CSV exports, pay stubs, calendar events and employer promises are outside this contract.

## Owner entry point

The owner entry point is the authenticated API at `/api/mobile/v1/payroll` with the installation's existing owner access token. Configure one source, its Ed25519 public signing key, one account identifier and one payroll originator identifier. Save the opt-in explicitly. The server issues an audience value for this grant. Give the trusted source that value and the selected scope, keeping its private signing key outside the Assistant installation. Until the owner enables the source, imports and briefing eligibility are disabled. Replacing the grant or its review policy changes its audience and starts fresh at the time of the change. Submit subsequent receipts with the new audience. Turning off the grant blocks publication of queued observations.

The request shapes below use the existing owner authentication. Send JSON with `Content-Type: application/json` and the installation's configured bearer credential, or use an authenticated browser session with its exact origin on POST.

- Opt in with `POST {"action":"configure","grant":{"sourceId":"fictional-gateway","accountId":"fictional-account","originatorId":"fictional-payroll","publicKey":"<Ed25519 public PEM>","enabled":true}}`. The response contains `audience` and `enabledAt`.
- To also opt in to charge notices, include `"chargeReview":{"currency":"USD","thresholdMinor":50000}` inside the grant. This example reviews settled purchases greater than USD 500.00. Omitting this optional setting keeps charge notices off. Re-send the current settings without `chargeReview` to withdraw charge consent while retaining payroll authorization. The response includes the saved review policy when enabled.
- Import with `POST {"action":"import","transaction":{"payload":"<encoded JSON>","signature":"<encoded Ed25519 signature>"}}`. Keep the returned opaque record ID.
- Read back with `GET /api/mobile/v1/payroll?id=<record ID>`. A receipt is returned only if its exact owner-visible notice still exists.
- Withdraw with `POST {"action":"disable"}`. Old signatures cannot authorize a re-enabled source.

On the owner side, submit one saved request from the signing source to the same endpoint. The owner or an owner-operated job keeps the installation credential. The signing source receives its scoped audience and keeps its own signing key. For example, with the installation HTTPS origin and owner token set locally:

```sh
curl --fail-with-body --silent --show-error \
  --header "Authorization: Bearer ${ASSISTANT_OWNER_TOKEN}" \
  --json @signed-transaction-request.json \
  "${ASSISTANT_ORIGIN}/api/mobile/v1/payroll"
```

The file contains the `action: import` request shown above. Use the same request again if the response is lost. Keep the returned record ID and use the authenticated GET to check the current source revision and whether the briefing saved a notice. Submit corrected or reversed receipts through the same import.

Submit one signed transaction revision per import. The request carries two unpadded base64url strings, `payload` and `signature`. The payload is the exact UTF-8 JSON bytes the source signs with Ed25519. No JSON canonicalization is performed for signature verification. The decoded JSON uses version 1 and contains `audience`, `sourceId`, `accountId`, `transactionId`, a positive integer `revision`, `originatorId`, `classification` (`payroll`, `purchase`, `transfer`, or `other`), `direction` (`credit` or `debit`), `status` (`pending`, `settled`, or `reversed`), `amountMinor`, `currency`, `observedAt`, and `postedAt`. Timestamps are UTC ISO instants with milliseconds. A settled transaction needs a posted time at or before its observation. Use the same stable transaction ID across pending, settled, corrected and reversed revisions. Use a distinct ID for a replacement deposit even when the amount and date match.

A source can export only qualifying payroll and likely above-threshold purchases from the selected account. Include later corrections and reversals of exported rows even if those revisions no longer qualify. This keeps routine account activity out of the import and leaves the briefing responsible for the final eligibility check.

The importer rejects invalid signatures, mismatched grants and accounts, future observations beyond clock tolerance, missing fields and conflicting content at the same revision. Repeating the same revision is idempotent. An older revision never replaces current evidence. A reversed identity cannot become a newly settled identity. A fresh owner read of the imported record uses its opaque server ID and returns the accepted revision and disposition. It never returns the signing payload or full account identifiers.

## Briefing eligibility

A paycheck requires a current settled credit classified as payroll and tied to the owner-selected originator. A charge requires a current settled debit classified by the source as a purchase, in the configured currency and strictly above the review threshold. A pending authorization, reversal, transfer, fee, refund credit or unclassified debit stays quiet. Charge text explains that the amount exceeds the owner’s threshold. It expresses no judgment about fraud or security.

The posted time must follow opt-in and fall within the preceding seven days at publication. The ordinary briefing saves a private in-app message in the owner’s Notifications chat, with the date and, for a charge, its amount. The saved message is outside model history, conversation search, automatic embeddings and push copy. Publication rechecks the grant and current source revision and commits the notice and its per-record receipts together. A replay of a briefing that saved a transaction notice never saves a second message for that task. Distinct stable transaction IDs remain distinct even if both the date and amount match.

The receipt links the saved task, conversation and message to the exact source revision. An authenticated read verifies that the matching message still exists. An amount correction can suppress an unsent charge. A correction or reversal after delivery changes the current source record and preserves the amount and revision that were displayed originally. Transaction imports never close or reopen email-derived bills. The next successful import prunes records last observed more than 90 days ago. The source retains up to 256 records, and each briefing can save up to ten new transaction notices.

Qualification uses fictional identities, amounts and signing keys only. Passing fixture tests qualifies the import and publication behavior. Real source availability, source authorization and posted transaction fidelity need independent evidence before claiming automatic notices for an owner’s real transactions.
