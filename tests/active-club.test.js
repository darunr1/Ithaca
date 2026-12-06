import test from 'node:test';
import assert from 'node:assert/strict';
import { clubPicker, clubSelection } from '../frontend/shared/active-club.js';
import { renderHome } from '../frontend/core/home.js';
import { renderAthena } from '../frontend/core/athena.js';
import { renderKleos } from '../frontend/core/kleos.js';
import { renderProjects } from '../frontend/core/projects.js';
import { renderBow } from '../frontend/recruiting/bow.js';

const clubs = [{ id: 'a', name: 'First', officerIds: [] }, { id: 'b', name: 'B & Co', officerIds: ['member-iris'] }];

test('selection survives reorder, isolates accounts and drops stale club state', () => {
  const select = clubSelection();
  const b = select(clubs, 'user', 'b');
  b.scope.projects = { filters: { mine: true } };
  assert.match(clubPicker(b), /value="b" selected>B &amp; Co/);
  assert.equal(select([...clubs].reverse(), 'user').scope, b.scope);
  assert.equal(select(clubs, 'other').club.id, 'a');
  assert.notEqual(select(clubs, 'user', 'b').scope, b.scope);
  assert.equal(select(clubs.slice(0, 1), 'user').club.id, 'a');
  assert.equal(clubPicker(select([], 'user')), '');
  assert.equal(select(clubs, 'user', 'forged').club.id, 'a');
});

test('all five live views use the selected club even when the profile lists another first', async t => {
  const calls = [];
  const answers = {
    '/auth/config': { mode: 'demo' },
    '/auth/me': { profile: { internalMemberId: 'member-iris' } },
    '/members/member-iris': { member: { id: 'member-iris', clubIds: ['a', 'b'] } },
    '/clubs/b/rankings?range=all': { rows: [] },
    '/clubs/b/semesters': {},
    '/organizations/b/roster-stats': { members: [] },
    '/organizations/b/projects?offset=0': { projects: [] },
    '/organizations/b/succession': { roles: [] },
    '/organizations/invitations': [], '/organizations/b/invitations': { invitations: [] },
    '/projects/b/athene/documents': { documents: [] }, '/projects/b/athene/insights': { insights: [] }
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const path = url.slice(4);
    calls.push(path);
    return Response.json({ data: answers[path], meta: { authentication: 'supabase' } });
  });
  const context = clubSelection()(clubs, 'member-iris', 'b');
  for (const view of [renderHome, renderProjects, renderKleos, renderAthena, renderBow]) await view(undefined, context);
  assert.deepEqual(new Set(calls), new Set(Object.keys(answers)));
});
