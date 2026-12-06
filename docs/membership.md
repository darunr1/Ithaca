# Membership and leadership

A current officer may DELETE /api/organizations/{clubId}/members/{memberId}
for an ordinary member. Only the owner may remove another officer. Nobody
can delete their own membership or remove the owner. The transaction clears
both membership lists, officer and project lead access, nominations and
pending invitations issued to or by that member. Historical work is retained.

To transfer ownership, nominate a club member in Bow and obtain their acceptance.
The owner calls POST /api/organizations/{clubId}/succession/{roleId}/appoint
with the successor's memberId and their own outgoingOfficerId. An existing
officer can succeed the owner. Officers may replace themselves, and only the
owner may replace someone else. Omitting outgoingOfficerId adds an officer
without changing ownership. The outgoing officer remains a regular member.

Current officers respond to their own nomination in Bow's candidate list.
The owner selects the ownership transfer option and confirms the loss of
owner and officer permissions. Accepting a nomination alone changes no roles.
