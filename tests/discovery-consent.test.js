import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace } from '../backend/services/workspace.js';
import { createRepository } from '../backend/repositories/records.js';
import { fixtures } from '../demo-data/fixtures.js';
import { filteredContributorsPipeline, universityContributorsPipeline, universityTotalsPipeline } from '../database/aggregations.js';

test('private defaults and mixed memberships protect recruiter filters, detail, evidence and ranks', async () => {
  const member = { id: 'm', universityId: 'u', clubIds: ['a', 'b'], skills: ['secret'], name: 'Pat' };
  const clubs = [{ id: 'a', universityId: 'u', name: 'Alpha' }, { id: 'b', universityId: 'u', name: 'Secret' }];
  const rows = { clubs, members: [member], universities: [{ id: 'u', name: 'School' }] };
  const workspace = createWorkspace({
    list: async name => rows[name],
    one: async (name, id) => rows[name].find(r => r.id === id),
    history: async () => clubs.map(c => ({ clubId: c.id, universityId: 'u', status: 'approved',
      skills: [c.name], source: { excerpt: 'secret' }, approvedBy: 'secret' })),
    rankings: async () => [{ memberId: 'hidden', points: 90, rank: 1 }, { memberId: 'm', points: 60, rank: 2 }]
  });
  assert.deepEqual(await workspace.discovery(), []);
  member.visibleToCompanies = true;
  assert.deepEqual(await workspace.discovery({ memberId: 'm' }), []);
  assert.deepEqual((await workspace.courtRankings('a')).rows, []);
  clubs[0].visibility = { recruiterDiscovery: true, courtRankings: true };
  assert.deepEqual((await workspace.courtRankings('a')).rows, []);
  const [profile] = await workspace.discovery({ memberId: 'm' });
  assert.deepEqual(profile.member.clubIds, ['a']);
  assert.deepEqual(profile.member.skills, ['Alpha']);
  assert.doesNotMatch(JSON.stringify(profile), /secret|approvedBy|source/i);
  for (const filter of [{ club: 'Secret' }, { clubId: 'b' }, { skill: 'Secret' }])
    assert.deepEqual(await workspace.discovery(filter), []);
  member.visibleToCompanies = false;
  member.courtOptIn = true;
  assert.deepEqual(await workspace.discovery(), []);
  assert.deepEqual((await workspace.courtRankings('a')).rows, [{ memberId: 'm', points: 60, rank: 1 }]);
  member.clubIds = [];
  assert.deepEqual((await workspace.courtRankings('a')).rows, []);
});

test('Court excludes private activity before ranking and computing university totals', async t => {
  const workspace = createWorkspace(createRepository(null));
  const club = fixtures.clubs[0], member = fixtures.members[0];
  const visibility = club.visibility, consent = member.courtOptIn;
  t.after(() => { club.visibility = visibility; member.courtOptIn = consent; });
  const count = async () => (await workspace.universityTotals()).find(u => u.universityId === club.universityId).contributions;
  const initial = await count();
  delete member.courtOptIn;
  assert.ok(await count() < initial);
  assert.ok(!(await workspace.leaderboard()).rows.some(row => row.memberId === member.id));
  member.courtOptIn = true;
  delete club.visibility;
  assert.ok(await count() < initial);
  assert.ok(!(await workspace.universityLeaderboard(club.universityId)).rows.some(row => row.clubIds.includes(club.id)));
  for (const pipeline of [filteredContributorsPipeline(), universityContributorsPipeline('u'), universityTotalsPipeline()]) {
    const beforeGroup = JSON.stringify(pipeline.slice(0, pipeline.findIndex(stage => stage.$group)));
    for (const key of ['member.courtOptIn', 'club.visibility.courtRankings', 'member.clubIds'])
      assert.ok(beforeGroup.includes(key));
  }
});
