# Invitation lifecycle

New invitations expire seven days after issue (UTC). Both inboxes hide expired
or revoked invitations. Pending legacy invitations without an expiry must be
reissued. Repeated sends reuse a valid pending invitation without extending it.

Only the named student can respond. Acceptance requires a current officer
sponsor at the same university. The invitation claim and membership updates
commit together. Retrying the same acceptance returns the original result
only while membership remains active. A different invitation cannot add a
second membership (409). Declined or revoked invitations cannot restore access.
Refresh validators with `npm run db:setup` and use a transaction-capable database.
