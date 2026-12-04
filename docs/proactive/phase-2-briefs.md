## C2 · Authenticated school form admission (S22 upstream)

Set `SCHOOL_FORM_ISSUERS` to the exact school email addresses authorized by the
installation owner. School mail must carry aligned DKIM in Gmail's trusted
authentication result. The existing authenticated owner identity may also
supply an explicit deadline. The extractor uses complete sender-authored
lines and preserves the original date-only payload and evidence sentence.

A correction or withdrawal must name the same form and reply directly to
its current source in the same owner mailbox, issuer and provider thread.
C1 stores the history and closes the previous version atomically with
admission. The current `school-form-deadline` signal carries the original
mail reference and its own source identity. Consumers use only `active`
signals from currently authorized sources. Withdrawal and uncertainty
versions keep the last known date for history and carry no publishable cutoff.

D8 owns reminder timing and delivery. The synthetic replay qualifies only
the supported date-only formats and the cases in its fixture set.

## C2 · Owner-authored gift arrivals

Ordinary direct Gmail admission can store a private gift arrival from the
configured owner. The aligned DKIM sender and addressed assistant mailbox
must be explicit. The supported standalone line is
“I received a gift from <giver@example.test> on 2026-12-07.”
The address must belong to exactly one owner-confirmed People record.
The signal carries the exact line, the arrival day, the separate source time,
and the canonical mail and contact identities.

A current reader rechecks the configured owner, current mailbox, readable
canonical source, sender evidence, and unique confirmed contact. Mail intake
does not turn a delivery, order, forward or quote into an owner confirmation.
The private thank-you producer can use this signal alongside owner-saved People notes.
