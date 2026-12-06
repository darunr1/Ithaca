import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../backend/app.js';
import { readConfig } from '../backend/config.js';

import { registerTransactionClient } from '../backend/services/transactions.js';

function createDatabase() {
  const collections = new Map();
  const read = (record, path) => path.split('.').reduce((v, k) => Array.isArray(v) ? v.map(x => x?.[k]) : v?.[k], record);
  const matches = (record, filter) => Object.entries(filter).every(([key, expected]) => {
    const actual = read(record, key);
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('$gt' in expected) return actual > expected.$gt;
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      if ('$ne' in expected) return Array.isArray(actual) ? !actual.includes(expected.$ne) : actual !== expected.$ne;
      if ('$elemMatch' in expected) return Array.isArray(actual) && actual.some(x => matches(x, expected.$elemMatch));
    }
    return Array.isArray(actual) ? actual.includes(expected) : actual === expected;
  });
  const collection = name => {
    if (!collections.has(name)) collections.set(name, []);
    const items = collections.get(name);
    return {
      async findOne(filter) { return items.find(x => matches(x, filter)) ?? null; },
      find(filter) {
        let rows = items.filter(x => matches(x, filter));
        return {
          sort(spec) { const [key, direction] = Object.entries(spec || {})[0] || []; if (key) rows = rows.sort((a, b) => String(read(a,key)).localeCompare(String(read(b,key))) * direction); return this; },
          limit(n) { rows = rows.slice(0, n); return this; },
          async toArray() { return [...rows]; }
        };
      },
      async insertOne(value) { items.push(value); return { insertedId: value.id }; },
      async updateMany(filter, changes) {
        for (const item of items.filter(row => matches(row, filter))) await this.updateOne({ id: item.id }, changes);
      },
      async updateOne(filter, changes, options = {}) {
        let item = items.find(x => matches(x, filter));
        if (!item && options.upsert) {
          item = structuredClone(changes.$setOnInsert || filter);
          items.push(item);
        } else if (!item) return { matchedCount: 0, modifiedCount: 0 };
        if (Array.isArray(changes)) {
          const field = changes[0].$set;
          const all = item.officerIds || [];
          const incoming = field.officerIds.$setUnion[1];
          const subtraction = field.officerIds.$setUnion[0].$setDifference?.[1] || [];
          item.officerIds = [...new Set([...all.filter(x => !subtraction.includes(x)), ...incoming])];
          if (field.ownerId) item.ownerId = field.ownerId;
        } else {
          Object.assign(item, changes.$setOnInsert && !item.id ? changes.$setOnInsert : {});
          if (changes.$set) {
            for (const [key, value] of Object.entries(changes.$set)) {
              if (key.startsWith('nominations.$.')) {
                const nom = item.nominations.find(n => n.memberId === filter.nominations.$elemMatch.memberId);
                nom[key.replace('nominations.$.', '')] = value;
              } else item[key] = value;
            }
          }
          for (const [key, value] of Object.entries(changes.$addToSet || {})) {
            item[key] ??= [];
            if (!item[key].includes(value)) item[key].push(value);
          }
          for (const [key, value] of Object.entries(changes.$pull || {})) {
            item[key] = item[key].filter(entry => typeof value === 'object' ? !matches(entry, value) : entry !== value);
          }
          for (const [key, value] of Object.entries(changes.$push || {})) {
            item[key] ??= []; item[key].push(value);
          }
        }
        return { matchedCount: 1, modifiedCount: 1 };
      }
    };
  };
  const user = (id, school = 'uni-a') => ({
    id, name: id, email: `${id}@example.test`, universityId: school,
    universityName: school === 'uni-a' ? 'A University' : 'B University',
    classification: 'sophomore', major: 'Computer Engineering',
    graduationYear: new Date().getUTCFullYear() + 3, clubIds: [], year: 2,
    skills: [], visibleToCompanies: false, openToNewClubs: false
  });
  for (const member of [user('alice'), user('bob'), user('outsider', 'uni-b')]) {
    collection('members').insertOne(member);
    collection('userProfiles').insertOne({
      id: `profile-${member.id}`, internalMemberId: member.id, authProvider: 'supabase',
      authProviderUserId: member.id, ...member, role: 'member', onboarded: true
    });
  }
  const db = {
    collections, collection,
    async command() { return { ok: 1 }; }
  };
  // Snapshot rollback for sequential HTTP tests. Driver retry behavior is tested separately.
  registerTransactionClient(db, { startSession() {
    let snapshot;
    return {
      startTransaction() { snapshot = structuredClone(collections); },
      inTransaction() { return Boolean(snapshot); },
      async commitTransaction() { snapshot = null; },
      async abortTransaction() {
        collections.clear();
        for (const [key, items] of snapshot) collections.set(key, items);
        snapshot = null;
      },
      async endSession() {}
    };
  } });
  return db;
}

test('real clubs, invitations, roster metrics and two-party officer succession', async t => {
  const db = createDatabase();
  const config = readConfig({
    AUTH_MODE: 'supabase', DATA_MODE: 'atlas', MONGODB_URI: 'mongodb://example',
    SUPABASE_URL: 'https://example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example',
    AUTH_ISSUER: 'https://example.supabase.co/auth/v1',
    AUTH_JWKS_URL: 'https://example.supabase.co/auth/v1/.well-known/jwks.json',
    AUTH_AUDIENCE: 'authenticated', AI_MODE: 'mock'
  });
  const authentication = {
    verify: async req => {
      const token = (req.get('Authorization') || '').replace('Bearer ', '');
      if (!['alice', 'bob', 'outsider'].includes(token))
        throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHENTICATED' });
      return { sub: token, email: `${token}@example.test`, name: token };
    }
  };
  const app = createApp({ config, db, authentication });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, path, body, method='POST') => {
    const response = await fetch(origin + '/api' + path, {
      method: body === undefined ? 'GET' : method,
      headers: { Authorization: `Bearer ${who}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await call('bob', '/clubs')).data.data.length, 0);
  const created = await call('alice', '/organizations', { name: 'Robotics Society', description: 'Autonomous systems and firmware' });
  assert.equal(created.status, 201);
  const clubId = created.data.data.club.id;
  assert.ok(clubId.startsWith('club-'));
  assert.equal((await call('alice', '/clubs')).data.data.length, 1);
  assert.equal((await call('bob', `/organizations/${clubId}/roster-stats`)).status, 404);
  assert.equal((await call('alice', `/organizations/${clubId}/invitations`, { memberId: 'outsider' })).status, 404);
  const invitePath = `/organizations/${clubId}/invitations`;
  const issue = () => call('alice', invitePath, { memberId: 'bob' });
  const respond = (id, action = 'accept') => call('bob', `/organizations/invitations/${id}/respond`, { action });
  const old = (await issue()).data.data.invitation;
  assert.equal(Date.parse(old.expiresAt) - Date.parse(old.createdAt), 7 * 86400000);
  assert.equal((await issue()).data.data.invitation.id, old.id);
  await db.collection('clubInvitations').updateOne({ id: old.id }, { $set: { expiresAt: '2000-01-01T00:00:00.000Z' } });
  assert.equal((await respond(old.id)).status, 410);
  assert.equal((await call('bob', '/organizations/invitations')).data.data.length, 0);
  assert.equal((await call('alice', invitePath)).data.data.invitations.length, 0);
  const declined = (await issue()).data.data.invitation;
  assert.notEqual(declined.id, old.id);
  assert.equal((await respond(declined.id, 'decline')).status, 200);
  assert.equal((await respond(declined.id)).status, 404);
  const invitation = await call('alice', `/organizations/${clubId}/invitations`, { memberId: 'bob' });
  assert.equal(invitation.status, 201);
  const inviteId = invitation.data.data.invitation.id;
  const sent = await call('alice', `/organizations/${clubId}/invitations`);
  assert.equal(sent.status, 200);
  assert.equal(sent.data.data.invitations.length, 1);
  assert.equal(sent.data.data.invitations[0].name, 'bob');
  assert.equal((await call('bob', `/organizations/${clubId}/invitations`)).status, 404); // Do not reveal inaccessible clubs.
  assert.equal((await call('outsider', `/organizations/${clubId}/invitations`)).status, 404);
  assert.equal((await call('bob', '/organizations/invitations')).data.data.length, 1);
  // An invitation cannot grant access to a club that has since changed universities.
  await db.collection('clubs').updateOne({ id: clubId }, { $set: { universityId: 'uni-b' } });
  assert.equal((await call('bob', `/organizations/invitations/${inviteId}/respond`, { action:'accept' })).status, 404);
  await db.collection('clubs').updateOne({ id: clubId }, { $set: { universityId: 'uni-a' } });
  assert.equal((await call('outsider', `/organizations/invitations/${inviteId}/respond`, { action:'accept' })).status, 404);
  assert.equal((await call('bob', `/organizations/invitations/${inviteId}/respond`, { action:'accept' })).status, 200);
  assert.equal((await call('bob', '/clubs')).data.data.length, 1);
  const settings = `/organizations/${clubId}/visibility`;
  const closed = { recruiterDiscovery: false, courtRankings: false };
  const partial = { recruiterDiscovery: true, courtRankings: false };
  assert.deepEqual(created.data.data.club.visibility, closed);
  assert.deepEqual((await call('bob', settings)).data.data, closed);
  assert.equal((await call('bob', settings, partial, 'PUT')).status, 403);
  const other = (await call('bob', '/organizations', { name: 'Other Society' })).data.data.club;
  assert.equal((await call('alice', `/organizations/${other.id}/visibility`, partial, 'PUT')).status, 404);
  assert.equal((await call('outsider', settings, partial, 'PUT')).status, 404);
  assert.equal((await call('alice', settings, { ...partial, clubId: other.id }, 'PUT')).status, 400);
  assert.equal((await call('alice', settings, { ...partial, courtRankings: 'true' }, 'PUT')).status, 400);
  assert.deepEqual((await call('alice', settings, partial, 'PUT')).data.data, partial);
  assert.deepEqual((await call('bob', `/organizations/${other.id}/visibility`)).data.data, closed);
  delete db.collections.get('clubs').find(c => c.id === clubId).visibility;
  assert.deepEqual((await call('alice', settings)).data.data, closed);
  const roster = await call('alice', `/organizations/${clubId}/roster-stats`);
  assert.deepEqual(roster.data.data.members.map(x => x.name).sort(), ['alice', 'bob']);
  assert.equal(roster.data.data.members.every(x => x.points === 0), true);
  assert.deepEqual((await respond(inviteId)).data.data, { status: 'accepted', clubId });
  assert.equal((await issue()).status, 409);
  await db.collection('clubInvitations').insertOne({ ...old, id: 'second', expiresAt: '2099-01-01T00:00:00.000Z' });
  assert.equal((await respond('second')).status, 409);
  assert.deepEqual((await db.collection('members').findOne({ id: 'bob' })).clubIds.filter(value => value === clubId), [clubId]);
  const role = await call('alice', `/organizations/${clubId}/succession`, {
    title:'Firmware Lead', description:'Lead board bring-up and mentor the next cohort', skills:['CAN','C++']
  });
  assert.equal(role.status, 201);
  const roleId = role.data.data.role.id;
  // Forged clubIds alone must not allow appointing a student from another university.
  await db.collection('members').updateOne({ id: 'outsider' }, { $set: { clubIds: [clubId] } });
  assert.equal((await call('alice', `/organizations/${clubId}/succession/${roleId}/nominate`, { memberId: 'outsider' })).status, 404);
  assert.equal((await call('alice', `/organizations/${clubId}/succession/${roleId}/appoint`, { memberId: 'outsider' })).status, 404);
  await db.collection('members').updateOne({ id: 'outsider' }, { $set: { clubIds: [] } });
  assert.equal((await call('bob', `/organizations/${clubId}/succession`)).status, 403);
  assert.equal((await call('bob', `/organizations/${clubId}/succession/${roleId}/appoint`, { memberId: 'bob' })).status, 403);
  assert.equal((await call('bob', `/organizations/${clubId}/invitations`, { memberId: 'outsider' })).status, 403);
  assert.equal((await call('alice', `/organizations/${clubId}/succession/${roleId}/nominate`, { memberId:'bob' })).status, 200);
  assert.equal((await call('bob', '/organizations/succession-offers')).data.data.length, 1);
  assert.equal((await call('alice', `/organizations/${clubId}/succession/${roleId}/appoint`, { memberId:'bob' })).status, 409);
  assert.equal((await call('bob', `/organizations/${clubId}/succession/${roleId}/respond`, { action:'accept' })).status, 200);
  assert.equal((await call('alice', `/organizations/${clubId}/succession/${roleId}/appoint`, { memberId:'bob' })).status, 200);
  assert.equal((await call('bob', `/organizations/${clubId}/succession`)).status, 200);
  assert.equal((await call('outsider', `/organizations/${clubId}/succession`)).status, 404);
  assert.deepEqual((await call('bob', settings, partial, 'PUT')).data.data, partial);
  assert.deepEqual((await call('alice', settings)).data.data, partial);
  // Forged invite IDs cannot be accepted by anyone other than the invitee.
  assert.equal((await call('alice', `/organizations/invitations/${inviteId}/respond`, { action: 'accept' })).status, 404);
  const foreign = await call('outsider', '/organizations', { name: 'Other University Club' });
  assert.equal(foreign.status, 201);
  const foreignId = foreign.data.data.club.id;
  await db.collection('drafts').insertOne({
    id: 'request-in-other-club', clubId: foreignId, memberId: 'outsider', origin: 'member-request',
    status: 'pending', description: 'Foreign request', date: '2026-11-11', skills: [], source: { id: 'evidence', excerpt: 'Private' }
  });
  assert.equal((await call('alice', '/contribution-requests/request-in-other-club/review', { action: 'approve', level: 'low' })).status, 404);
  const remove = (who, target) => call(who, `/organizations/${clubId}/members/${target}`, {}, 'DELETE');
  assert.equal((await remove('alice', 'alice')).status, 409);
  assert.equal((await remove('bob', 'alice')).status, 409);
  assert.equal((await remove('outsider', 'bob')).status, 404);
  assert.equal((await remove('alice', 'outsider')).status, 404);
  const transferRole = (await call('alice', `/organizations/${clubId}/succession`, {
    title: 'Club owner', description: 'Oversee student operations'
  })).data.data.role;
  const transfer = `/organizations/${clubId}/succession/${transferRole.id}`;
  const handoff = { memberId: 'bob', outgoingOfficerId: 'alice' };
  assert.equal((await call('alice', transfer + '/nominate', { memberId: 'bob' })).status, 200);
  assert.equal((await call('alice', transfer + '/appoint', handoff)).status, 409);
  assert.equal((await call('bob', transfer + '/respond', { action: 'accept' })).status, 200);
  assert.equal((await call('bob', transfer + '/appoint', handoff)).status, 403);
  assert.equal((await call('alice', transfer + '/appoint', handoff)).status, 200);
  const updated = await db.collection('clubs').findOne({ id: clubId });
  assert.equal(updated.ownerId, 'bob');
  assert.deepEqual(updated.officerIds, ['bob']);
  assert.equal((await remove('alice', 'bob')).status, 403);
  await db.collection('clubProjects').insertOne({ id: 'p', clubId, leadIds: ['alice'] });
  await db.collection('clubInvitations').insertOne({ id: 'i', clubId, invitedMemberId: 'alice', status: 'pending' });
  assert.equal((await remove('bob', 'alice')).status, 200);
  assert.equal((await remove('bob', 'alice')).status, 404);
  assert.equal((await call('alice', `/organizations/${clubId}/roster-stats`)).status, 404);
  assert.equal((await db.collection('userProfiles').findOne({ internalMemberId: 'alice' })).clubIds.includes(clubId), false);
  assert.deepEqual((await db.collection('clubProjects').findOne({ id: 'p' })).leadIds, []);
  assert.ok((await db.collection('clubInvitations').findOne({ id: 'i' })).revokedAt);
  // A stale officerIds entry cannot grant privilege after the member loses membership.
  await db.collection('members').updateOne({ id: 'bob' }, { $set: { clubIds: [] } });
  assert.equal((await call('bob', `/organizations/${clubId}/succession`)).status, 404);
  assert.equal((await call('bob', `/organizations/${clubId}/invitations`, { memberId: 'outsider' })).status, 404);
  assert.equal((await call('bob', `/organizations/${clubId}/succession/${roleId}/appoint`, { memberId: 'alice' })).status, 404);
  assert.equal((await respond(inviteId)).status, 404);
  assert.deepEqual((await db.collection('members').findOne({ id: 'bob' })).clubIds, []);
  await db.collection('members').updateOne({ id: 'alice' }, { $set: { clubIds: [] } });
  assert.equal((await respond('second')).status, 404);
  await db.collection('drafts').insertOne({ id: 'request-in-revoked-club', clubId, memberId: 'alice',
    origin: 'member-request', status: 'pending', description: 'Pending work', date: '2026-11-11',
    skills: [], source: { id: 'evidence2', excerpt: 'Private' } });
  assert.equal((await call('bob', '/contribution-requests/request-in-revoked-club/review', { action: 'delete' })).status, 404);
});
