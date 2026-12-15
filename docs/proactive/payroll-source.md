# D7 · Paycheck and charge notices from signed transaction receipts

The morning briefing can save private paycheck and charge notices after the owner enables one read-only transaction source. The installation needs a trusted institution-backed producer, such as a gateway that reads the owner's selected account and signs normalized transaction rows. The app verifies the gateway's signature and binds the receipt to the active owner grant, source, account and transaction identity. It cannot independently check a gateway's claims about the institution. The included OFX gateway reads statement exports locally. It makes no bank calls. Merchant emails, unsigned CSV exports, pay stubs, calendar events and employer promises are outside this contract.

## Choose an OFX statement source

Use the bank’s own signed-in export or a read-only bank client to obtain the original OFX 2.x XML response for one USD checking account. Keep the files and Ed25519 key on the owner-operated gateway. The application does not receive the XML, balances, institution credentials, account number, payee name or bank transaction ID. It receives a signed, normalized receipt tied to the selected source, account and transaction by opaque identifiers. The authority comes from the owner’s bank session and the configured gateway signing key. OFX files are editable, and Assistant does not independently authenticate their origin. Only use files obtained directly from the institution. HSBC US documents an OFX download option. Its help does not establish that a given account export contains the required XML and originator fields. [HSBC online banking help](https://www.us.hsbc.com/online-banking/online-banking-faq/)

Select the institution and account using the bank’s `ORG`, `FID`, `BANKID` and `ACCTID`. Select a known payroll originator using both its exact bank-provided `PAYEEID` and `NAME`. Confirm those values against a known posted paycheck in the original statement before opting in. An export that omits either payroll field or uses a generic transaction description cannot establish the payroll match. The gateway supports positive `DIRECTDEP` rows for that originator and, if opted in, negative `POS` rows over the USD threshold. It does not infer from amount, memo text, account suffix, merchant receipts or financial-alert email. The Chase alert guide documents posted-deposit email alerts without establishing the originator and durable transaction linkage needed here. [Chase alert guide](https://www.chase.com/content/dam/chase-ux/documents/commercial-banking/chase-connect/cc_quickguide_quick_deposit_ada.pdf#page=18)

Save a local selection file with the fields below. These are fictional example values.

```json
{
  "institutionOrg": "Harbor Vale Test Bank",
  "institutionId": "4456",
  "bankId": "001001001",
  "accountNumber": "4409-fictional",
  "payrollPayeeId": "FICTEMPLOYER",
  "payrollName": "Harbor Vale Fictional Payroll",
  "usdChargeThresholdMinor": 50000
}
```

Before configuring a grant, check the selection against one to 32 local statements. Include the earlier exports referenced by corrections.

```sh
pnpm --filter @assistant/application exec tsx scripts/ofx-gateway.ts \
  diagnose-selection selection.json earlier.ofx current.ofx
```

The check reads local files only. It uses the importer's institution, account, originator and correction checks without a signing key or installation token. The only output from the gateway is a status.

- `payroll-match` means a positive posted direct deposit in the last seven days still matches both selected originator fields after resolving corrections. This does not verify the file’s origin, an active grant or a saved notice. A deposit before opt-in cannot trigger a new notice.
- `no-current-match` means no such deposit remains. Unrelated deposits, pending rows, purchases and deleted transactions do not count.
- `unsupported-statement` includes a different account, unsupported format, future posting, or incomplete or conflicting correction history. `invalid-selection` and `unreadable-file` identify input errors without printing private values or paths.

Omit `usdChargeThresholdMinor` to keep charge notices off. Keep the gateway’s Ed25519 key private. If you need a new key, create one on the gateway with `openssl genpkey -algorithm ED25519 -out gateway-key.pem` after setting `umask 077`. Use the gateway’s `configure` command to prepare the opt-in request. POST that JSON once using the owner authentication below. Save the returned audience. Set `ASSISTANT_OFX_ORIGIN` and `ASSISTANT_OFX_OWNER_TOKEN` in the owner-operated environment and run the import when a new statement export is available.

```sh
pnpm --filter @assistant/application exec tsx scripts/ofx-gateway.ts \
  configure selection.json gateway-key.pem > grant-request.json
pnpm --filter @assistant/application exec tsx scripts/ofx-gateway.ts \
  import selection.json gateway-key.pem "$AUDIENCE" earlier.ofx current.ofx
```

A retry can reuse the same files. Keep original and correction exports for the 90-day receipt window and pass the complete lineage together. The posted row’s bank-issued `FITID` is stable inside the selected account. The gateway ignores pending `STMTTRNP` rows. A linked `CORRECTFITID` with `REPLACE` revises the original receipt and `DELETE` withdraws it. A linked deletion suppresses a queued notice and updates the source status after a delivered one. The OFX bank statement format supplies no generic linkage from a separate return debit to the original deposit, so an unlinked debit or a missing row alone never marks that deposit returned. Missing lineage, conflicting replacements and responses for another institution or account fail closed. [FDX OFX Banking specification, downloaded transactions](https://financialdataexchange.org/common/Uploaded%20files/OFX%20files/OFX%202.2.pdf#page=225)

To reconnect, explicitly opt in again and switch the gateway to the returned audience. Keep the same institution, account and originator selection for the same source. Old signed requests stay invalid. Earlier postings cannot start a new notice under the fresh grant. The CLI prints only the import disposition, opaque record ID and revision. Read back the current source record and, after the next briefing, its exact saved notice using the authenticated GET below.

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

The importer rejects invalid signatures, mismatched grants and accounts, future observations beyond clock tolerance, missing fields and conflicting content at the same revision. Repeating the same revision is idempotent. An older revision never replaces current evidence. A newer signed correction may revise the posted time while keeping the same transaction identity. A reversed identity cannot become a newly settled identity. A fresh owner read of the imported record uses its opaque server ID and returns the accepted revision and disposition. It never returns the signing payload or full account identifiers.

## Briefing eligibility

A paycheck requires a current settled credit classified as payroll and tied to the owner-selected originator. A charge requires a current settled debit classified by the source as a purchase, in the configured currency and strictly above the review threshold. A pending authorization, reversal, transfer, fee, refund credit or unclassified debit stays quiet. Charge text explains that the amount exceeds the owner’s threshold. It expresses no judgment about fraud or security.

The posted time must follow opt-in and fall within the preceding seven days at publication. The ordinary briefing saves a private in-app message in the owner’s Notifications chat, with the date and, for a charge, its amount. The saved message is outside model history, conversation search, automatic embeddings and push copy. Publication rechecks the grant and current source revision and commits the notice and its per-record receipts together. A replay of a briefing that saved a transaction notice never saves a second message for that task. Distinct stable transaction IDs remain distinct even if both the date and amount match.

The receipt links the saved task, conversation and message to the exact source revision. An authenticated read verifies that the matching message still exists. An amount correction can suppress an unsent charge. A correction or reversal after delivery changes the current source record and preserves the amount and revision that were displayed originally. Transaction imports never close or reopen email-derived bills. The next successful import prunes records last observed more than 90 days ago. The source retains up to 256 records, and each briefing can save up to ten new transaction notices.

Qualification uses fictional identities, amounts and signing keys only. Passing fixture tests qualifies the import and publication behavior. Real source availability, source authorization and posted transaction fidelity need independent evidence before claiming automatic notices for an owner’s real transactions.
