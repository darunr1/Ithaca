import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBow } from '../frontend/recruiting/bow.js';

test('Bow lets nominated officers respond and only the owner transfer ownership', async t => {
  let actor = 'officer';
  const club = { id: 'team', name: 'Team', ownerId: 'owner', officerIds: ['owner', 'officer'] };
  const role = {
    id: 'role', title: 'President', skills: [], description: 'Lead the team',
    candidates: club.officerIds.map(memberId => ({ memberId, name: memberId, officer: true,
      matchingSkills: [], contributions: 0, points: 0 })),
    nominations: [{ memberId: 'officer', status: 'proposed' }]
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const data = {
      '/api/auth/config': { mode: 'demo' }, '/api/clubs': [club],
      '/api/auth/me': { profile: { internalMemberId: actor } },
      '/api/organizations/team/succession': { roles: [role] }
    };
    assert.ok(Object.hasOwn(data, url), url);
    return Response.json({ data: data[url] });
  });
  const offer = await renderBow();
  assert.match(offer, /data-offer-role="role" data-offer-club="team"/);
  assert.match(offer, /data-offer-action="accept"/);
  assert.match(offer, /data-offer-action="decline"/);
  actor = 'owner';
  assert.doesNotMatch(await renderBow(), /data-offer-action/);
  role.nominations[0].status = 'accepted';
  const approval = await renderBow();
  assert.match(approval, /value="owner" data-transfer-owner>Transfer ownership to officer/);
  assert.doesNotMatch(approval, /Add incoming officer|Replace officer/);
  actor = 'officer';
  assert.doesNotMatch(await renderBow(), /data-bow-appoint|data-transfer-owner/);
});
