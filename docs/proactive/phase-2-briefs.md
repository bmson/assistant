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
