# Discovery and Court

Choose personal preferences in **Court → My sharing preferences**. GET and PUT
/api/me/discovery read and replace the authenticated member's two booleans.
Missing flags are private. The member record is authoritative.

| Audience | Member | Club visibility |
| --- | --- | --- |
| Recruiter list, detail and filters | visibleToCompanies | recruiterDiscovery |
| Court club, school and global rankings and totals | courtOptIn | courtRankings |

Both flags must be true and membership must still be current at the same
university. Consent applies to historical approved work as well as future
work. Revocation takes effect on subsequent reads. Recruiter responses omit
emails, raw evidence, reviewer IDs and resume skills. Search suggestions are
static catalogs. Court uses /api/court/clubs/{id}/rankings for its club view.
Home and Kleos retain their separate member-only operational ledger.

Apply the club visibility validators with `npm run db:setup`. Until officers configure club
visibility, live discovery is empty. Only fictional fixtures explicitly opt
into Court for demonstration.
