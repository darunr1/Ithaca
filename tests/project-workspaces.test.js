import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../backend/app.js';
import { readConfig } from '../backend/config.js';
import { registerTransactionClient } from '../backend/services/transactions.js';
import { definitions, indexes } from '../database/definitions.js';

function database() {
  const rows = new Map();
  let fault;
  function failWrite(name, operation, value) {
    if (fault?.name === name && fault.operation === operation && (!fault.when || fault.when(value))) {
      fault = undefined;
      throw new Error('Injected write failure');
    }
  }
  const list = (name, session) => {
    const storage = session?.rows || rows;
    if (!storage.has(name)) storage.set(name, []);
    return storage.get(name);
  };
  const matches = (row, where) => Object.entries(where || {}).every(([key, expected]) => {
    if (key === '$or') return expected.some(query => matches(row, query));
    const value = row[key];
    if (expected && typeof expected === 'object' && '$gt' in expected) return value > expected.$gt;
    if (expected && typeof expected === 'object' && '$ne' in expected)
      return Array.isArray(value) ? !value.includes(expected.$ne) : value !== expected.$ne;
    if (expected instanceof RegExp) return expected.test(String(value ?? ''));
    if (expected && typeof expected === 'object' && '$exists' in expected) return (key in row) === expected.$exists;
    return Array.isArray(value) ? value.includes(expected) : value === expected;
  });
  const collection = name => ({
    async findOne(where, { session } = {}) { if (session) await session.ready; return structuredClone(list(name, session).find(row => matches(row, where)) ?? null); },
    async countDocuments(where) { return list(name).filter(row => matches(row, where)).length; },
    find(where) {
      let found = list(name).filter(row => matches(row, where));
      return {
        sort(spec) {
          found = [...found].sort((a, b) => {
            for (const [field, direction] of Object.entries(spec)) {
              const cmp = String(a[field]).localeCompare(String(b[field])) * direction;
              if (cmp) return cmp;
            }
            return 0;
          });
          return this;
        },
        skip(value) { found = found.slice(value); return this; },
        limit(value) { found = found.slice(0, value); return this; },
        async toArray() { return structuredClone(found); }
      };
    },
    async insertOne(row, { session } = {}) { if (session) await session.ready; failWrite(name, 'insertOne', row); list(name, session).push(structuredClone(row)); return { insertedId: row.id }; },
    async updateOne(where, change, opts = {}) {
      if (opts.session) await opts.session.ready;
      failWrite(name, 'updateOne', change);
      let row = list(name, opts.session).find(row => matches(row, where));
      if (!row && opts.upsert) {
        row = structuredClone(change.$setOnInsert || where);
        list(name, opts.session).push(row);
      }
      if (!row) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(row, change.$set || {});
      for (const [field, value] of Object.entries(change.$addToSet || {})) {
        row[field] ??= [];
        if (!row[field].includes(value)) row[field].push(value);
      }
      return { matchedCount: 1, modifiedCount: 1 };
    }
  });
  for (const name of ['alice', 'bob', 'outsider']) {
    const universityId = name === 'outsider' ? 'uni-b' : 'uni-a';
    const member = { id: name, name, email: name + '@example.test', clubIds: [],
      universityId, universityName: universityId === 'uni-a' ? 'A University' : 'B University',
      major: 'Computer Engineering', classification: 'junior', graduationYear: 2028,
      visibleToCompanies: false, openToNewClubs: false, year: 3, skills: [] };
    list('members').push(member);
    list('userProfiles').push({ ...member, id: 'profile-' + name, internalMemberId: name,
      authProvider: 'supabase', authProviderUserId: name, role: 'member', onboarded: true });
  }
  const db = { rows, collection, failNextWrite(name, operation, when) { fault = { name, operation, when }; }, async command() { return { ok: 1 }; } };
  // Model staged writes and abort in the fixture. A serialized queue makes
  // concurrent request tests deterministic; this is not a MongoDB simulator.
  let tail = Promise.resolve();
  registerTransactionClient(db, { startSession() {
    let ready, release, active = false;
    const clear = session => { session.rows = undefined; active = false; release?.(); };
    return {
      startTransaction() {
        active = true;
        const previous = tail;
        tail = new Promise(resolve => { release = resolve; });
        ready = previous.then(() => { this.rows = structuredClone(rows); });
      },
      inTransaction() { return active; },
      get ready() { return ready; },
      async commitTransaction() {
        await ready;
        for (const name of ['clubs', 'clubInvitations', 'members', 'userProfiles', 'clubProjects', 'projectMilestones', 'projectTasks', 'projectUpdates', 'projectAuditLogs']) {
          if (this.rows.has(name)) rows.set(name, this.rows.get(name));
        }
        clear(this);
      },
      async abortTransaction() { await ready; clear(this); },
      async endSession() { if (active) await this.abortTransaction(); }
    };
  } });
  return db;
}

async function server(t) {
  const db = database();
  const config = readConfig({
    AUTH_MODE: 'supabase', DATA_MODE: 'atlas', MONGODB_URI: 'mongodb://example',
    SUPABASE_URL: 'https://example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example',
    AUTH_ISSUER: 'https://example.supabase.co/auth/v1',
    AUTH_JWKS_URL: 'https://example.supabase.co/auth/v1/.well-known/jwks.json',
    AUTH_AUDIENCE: 'authenticated', AI_MODE: 'mock'
  });
  const verify = async req => {
    const token = (req.get('Authorization') || '').replace('Bearer ', '');
    if (!['alice', 'bob', 'outsider'].includes(token)) {
      throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHENTICATED' });
    }
    return { sub: token, email: token + '@example.test', name: token };
  };
  const app = createApp({ config, db, authentication: { verify } });
  const instance = app.listen(0, '127.0.0.1');
  await new Promise(resolve => instance.once('listening', resolve));
  t.after(() => new Promise(resolve => instance.close(resolve)));
  const base = 'http://127.0.0.1:' + instance.address().port + '/api';
  const call = async (member, path, { method = 'GET', body } = {}) => {
    const response = await fetch(base + path, {
      method, headers: { Authorization: 'Bearer ' + member, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    return { status: response.status, data: await response.json() };
  };
  return { db, call };
}

test('project features require verified identity, enforce club isolation and persist history', async t => {
  const { db, call } = await server(t);
  const badAuth = await call('bad-token', '/organizations/random/projects');
  assert.equal(badAuth.status, 401);
  const newClub = await call('alice', '/organizations', { method: 'POST',
    body: { name: 'Robotics Society', description: 'Autonomous vehicle projects' } });
  assert.equal(newClub.status, 201);
  const clubId = newClub.data.data.club.id;
  const base = '/organizations/' + clubId + '/projects';

  assert.equal((await call('bob', base)).status, 404);
  assert.equal((await call('outsider', base, { method: 'POST', body: { name: 'Hijacked club' } })).status, 404);
  assert.equal((await call('alice', base, { method: 'POST', body: { name: 'X' } })).status, 400);

  const created = await call('alice', base, { method: 'POST',
    body: { name: 'Flight Computer Upgrade', description: 'Sensor and avionics integration', targetDate: '2027-04-01' } });
  assert.equal(created.status, 201);
  const project = created.data.data.project;
  assert.ok(project.id.startsWith('project-'));
  assert.equal(project.status, 'active');
  assert.equal((await call('alice', base)).data.data.projects.length, 1);
  assert.equal((await call('bob', base + '/' + project.id)).status, 404);
  assert.equal((await call('outsider', base + '/' + project.id + '/handoff')).status, 404);
  assert.equal((await call('outsider', base + '/' + project.id + '/tasks',
    { method: 'POST', body: { title: 'Take over' } })).status, 404);

  const invitation = await call('alice', '/organizations/' + clubId + '/invitations',
    { method: 'POST', body: { memberId: 'bob' } });
  assert.equal(invitation.status, 201);
  const accepted = await call('bob', '/organizations/invitations/' + invitation.data.data.invitation.id + '/respond',
    { method: 'POST', body: { action: 'accept' } });
  assert.equal(accepted.status, 200);
  assert.equal((await call('bob', base)).status, 200);
  assert.equal((await call('bob', base, { method: 'POST', body: { name: 'Unauthorized project' } })).status, 403);
  assert.equal((await call('bob', base + '/' + project.id, { method: 'PATCH', body: { status: 'archived' } })).status, 403);

  const milestone = await call('alice', base + '/' + project.id + '/milestones',
    { method: 'POST', body: { title: 'Bench validation', dueDate: '2027-02-01' } });
  assert.equal(milestone.status, 201);
  const milestoneId = milestone.data.data.milestone.id;
  assert.equal((await call('bob', base + '/' + project.id + '/milestones',
    { method: 'POST', body: { title: 'Unapproved milestone' } })).status, 403);

  const task = await call('alice', base + '/' + project.id + '/tasks', { method: 'POST', body: {
    title: 'Test telemetry parser', assigneeId: 'bob', milestoneId, dueDate: '2027-01-05'
  } });
  assert.equal(task.status, 201);
  const taskId = task.data.data.task.id;
  assert.equal((await call('alice', base + '/' + project.id + '/tasks', { method: 'POST',
    body: { title: 'Cross school assignment', assigneeId: 'outsider' } })).status, 422);
  assert.equal((await call('bob', base + '/' + project.id + '/tasks', { method: 'POST',
    body: { title: 'Assign to an officer', assigneeId: 'alice' } })).status, 403);
  assert.equal((await call('bob', base + '/' + project.id + '/tasks/' + taskId,
    { method: 'PATCH', body: { title: 'Unauthorized change', expectedVersion: 0 } })).status, 403);

  const done = await call('bob', base + '/' + project.id + '/tasks/' + taskId,
    { method: 'PATCH', body: { status: 'done', evidenceUrl: 'https://example.com/evidence', expectedVersion: 0 } });
  assert.equal(done.status, 200);
  const memberTask = await call('bob', base + '/' + project.id + '/tasks',
    { method: 'POST', body: { title: 'Document parser integration' } });
  assert.equal(memberTask.status, 201);
  assert.equal(memberTask.data.data.task.assigneeId, 'bob');
  assert.equal((await call('alice', base + '/' + project.id + '/milestones/' + milestoneId, {
    method: 'PATCH', body: { status: 'done' }
  })).status, 200);
  assert.equal((await call('bob', base + '/' + project.id + '/updates',
    { method: 'POST', body: { type: 'decision', content: 'Use a shared CAN message schema.' } })).status, 403);
  const update = await call('alice', base + '/' + project.id + '/updates',
    { method: 'POST', body: { type: 'decision', content: 'Use a shared CAN message schema.' } });
  assert.equal(update.status, 201);
  assert.equal((await call('bob', base + '/' + project.id + '/updates',
    { method: 'POST', body: { type: 'decision', content: 'abc' } })).status, 400);

  const detail = await call('alice', base + '/' + project.id);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.data.summary.totalTasks, 2);
  assert.equal(detail.data.data.summary.completedTasks, 1);
  assert.equal(detail.data.data.summary.completionPercent, 50);
  assert.equal(detail.data.data.milestones[0].status, 'done');
  assert.equal(detail.data.data.updates[0].type, 'decision');
  assert.ok(!('_id' in detail.data.data.tasks[0]));
  const handoff = await call('alice', base + '/' + project.id + '/handoff');
  assert.equal(handoff.status, 200);
  assert.match(handoff.data.data.markdown, /Test telemetry parser/);
  assert.match(handoff.data.data.markdown, /Use a shared CAN message schema/);
  assert.match(handoff.data.data.markdown, /Bench validation/);
  assert.ok(db.rows.get('projectAuditLogs').length >= 6);
  assert.ok(!handoff.data.data.markdown.includes('example.test'));
});

test('project leads can manage tasks, but cannot elevate members to new leads', async t => {
  const { call } = await server(t);
  const club = await call('alice', '/organizations', { method: 'POST', body: { name: 'Firmware Society' } });
  const clubId = club.data.data.club.id;
  const invite = await call('alice', '/organizations/' + clubId + '/invitations',
    { method: 'POST', body: { memberId: 'bob' } });
  await call('bob', '/organizations/invitations/' + invite.data.data.invitation.id + '/respond',
    { method: 'POST', body: { action: 'accept' } });
  const base = '/organizations/' + clubId + '/projects';
  const project = await call('alice', base, { method: 'POST',
    body: { name: 'Prototype', leadIds: ['bob'] } });
  assert.equal(project.status, 201);
  const id = project.data.data.project.id;
  assert.equal((await call('bob', base + '/' + id + '/milestones', {
    method: 'POST', body: { title: 'Design freeze' }
  })).status, 201);
  assert.equal((await call('bob', base + '/' + id, {
    method: 'PATCH', body: { leadIds: ['alice', 'bob'] }
  })).status, 403);
  assert.equal((await call('bob', base + '/' + id, {
    method: 'PATCH', body: { status: 'on_hold' }
  })).status, 200);
  assert.equal((await call('bob', base + '/' + id + '/tasks', {
    method: 'POST', body: { title: 'Review firmware release', assigneeId: 'alice' }
  })).status, 201);
});

test('project routes deny cross-university stale membership and revoked owner privileges', async t => {
  const { db, call } = await server(t);
  const created = await call('alice', '/organizations', {
    method: 'POST', body: { name: 'Club Permissions Regression' }
  });
  assert.equal(created.status, 201);
  const clubId = created.data.data.club.id;
  const base = '/organizations/' + clubId + '/projects';

  // Stale club membership cannot cross the university boundary.
  await db.collection('members').updateOne({ id: 'outsider' }, { $set: { clubIds: [clubId] } });
  assert.equal((await call('outsider', base)).status, 404);
  assert.equal((await call('outsider', base, {
    method: 'POST', body: { name: 'Cross-campus project' }
  })).status, 404);
  // Even a valid officer cannot nominate a cross-university project lead.
  assert.equal((await call('alice', base, {
    method: 'POST', body: { name: 'Invalid project lead', leadIds: ['outsider'] }
  })).status, 422);
  const valid = await call('alice', base, {
    method: 'POST', body: { name: 'Valid project' }
  });
  assert.equal(valid.status, 201);
  const projectId = valid.data.data.project.id;
  assert.equal((await call('alice', base + '/' + projectId + '/tasks', {
    method: 'POST', body: { title: 'Invalid task assignee', assigneeId: 'outsider' }
  })).status, 422);
  assert.equal((await call('outsider', base + '/' + projectId)).status, 404);

  // A former owner who remains a member is not a current officer.
  await db.collection('clubs').updateOne({ id: clubId }, { $set: { officerIds: [] } });
  assert.equal((await call('alice', base)).status, 200);
  assert.equal((await call('alice', base, {
    method: 'POST', body: { name: 'Unauthorized owner project' }
  })).status, 403);
  assert.equal((await call('alice', base + '/' + projectId, {
    method: 'PATCH', body: { name: 'Unauthorized edit' }
  })).status, 403);
  const visible = await call('alice', base);
  assert.equal(visible.status, 200);
  assert.equal(visible.data.data.projects.length, 1);
});

test('project collection schemas/indexes exist and demo mode cannot persist real projects', async () => {
  for (const name of ['clubProjects', 'projectMilestones', 'projectTasks', 'projectUpdates', 'projectAuditLogs']) {
    assert.ok(definitions[name], name + ' missing database validation');
    assert.ok(indexes[name]?.some(index => index.key.clubId === 1), name + ' lacks tenant-scoped index');
  }
  const app = createApp({ config: readConfig({ DATA_MODE: 'demo', AUTH_MODE: 'demo', AI_MODE: 'mock' }) });
  const instance = app.listen(0, '127.0.0.1');
  await new Promise(resolve => instance.once('listening', resolve));
  try {
    const response = await fetch('http://127.0.0.1:' + instance.address().port + '/api/organizations/club-rocketry/projects');
    assert.equal(response.status, 404);
  } finally { await new Promise(resolve => instance.close(resolve)); }
});

const mutationCases = [
  ['project create', 'clubProjects', 'POST', '', { name: 'Second project' }, true],
  ['project edit', 'clubProjects', 'PATCH', '/project', { status: 'on_hold' }, true],
  ['milestone create', 'projectMilestones', 'POST', '/project/milestones', { title: 'Second milestone' }, true],
  ['milestone edit', 'projectMilestones', 'PATCH', '/project/milestones/milestone', { status: 'done' }, true],
  ['task create', 'projectTasks', 'POST', '/project/tasks', { title: 'Second task' }, true],
  ['task edit', 'projectTasks', 'PATCH', '/project/tasks/task', { status: 'done', expectedVersion: 0 }, true],
  ['decision create', 'projectUpdates', 'POST', '/project/updates', { type: 'decision', content: 'Record a new decision.' }, true]
];

async function mutationFixture(t) {
  const { db, call } = await server(t);
  const club = await call('alice', '/organizations', { method: 'POST', body: { name: 'Integrity Society' } });
  assert.equal(club.status, 201);
  const base = '/organizations/' + club.data.data.club.id + '/projects';
  const project = await call('alice', base, { method: 'POST', body: { name: 'Prototype' } });
  assert.equal(project.status, 201);
  const projectPath = base + '/' + project.data.data.project.id;
  const milestone = await call('alice', projectPath + '/milestones', { method: 'POST', body: { title: 'Baseline milestone' } });
  const task = await call('alice', projectPath + '/tasks', { method: 'POST', body: { title: 'Baseline task' } });
  assert.equal(milestone.status, 201);
  assert.equal(task.status, 201);
  const resolve = suffix => base + suffix.replace('/project', '/' + project.data.data.project.id)
    .replace('/milestones/milestone', '/milestones/' + milestone.data.data.milestone.id)
    .replace('/tasks/task', '/tasks/' + task.data.data.task.id);
  const snapshot = name => structuredClone(db.rows.get(name) || []);
  return { db, call, resolve, snapshot, projectPath, taskId: task.data.data.task.id };
}

for (const [name, collection, method, suffix, body, atomic] of mutationCases) {
  for (const failure of ['audit', 'timestamp']) {
    test(name + ': ' + failure + ' failure ' + (atomic ? 'rolls back' : 'exposes a partial write'), async t => {
      const { db, call, resolve, snapshot } = await mutationFixture(t);
      // Avoid timestamp equality when requests happen within the same millisecond.
      for (const project of db.rows.get('clubProjects')) project.updatedAt = '2000-01-01T00:00:00.000Z';
      const before = snapshot(collection);
      const projects = snapshot('clubProjects');
      const audit = snapshot('projectAuditLogs');
      if (failure === 'audit') db.failNextWrite('projectAuditLogs', 'insertOne');
      else db.failNextWrite('clubProjects', 'updateOne', change =>
        Object.keys(change.$set || {}).join(',') === 'updatedAt');
      const response = await call('alice', resolve(suffix), { method, body });
      assert.equal(response.status, 500);
      if (atomic) {
        assert.deepEqual(snapshot(collection), before);
        assert.deepEqual(snapshot('clubProjects'), projects);
        assert.deepEqual(snapshot('projectAuditLogs'), audit);
      } else {
        assert.notDeepEqual(snapshot(collection), before, 'primary mutation survived a failed response');
        if (failure === 'audit') {
          assert.deepEqual(snapshot('projectAuditLogs'), audit);
          assert.notDeepEqual(snapshot('clubProjects'), projects);
        } else {
          assert.equal(snapshot('projectAuditLogs').length, audit.length + 1);
        }
      }
    });
  }
}

test('rejected task and decision mutations leave all project records unchanged', async t => {
  const { call, snapshot, projectPath, taskId } = await mutationFixture(t);
  const names = ['clubProjects', 'projectTasks', 'projectUpdates', 'projectAuditLogs'];
  const before = names.map(snapshot);
  const invalidAssignee = await call('alice', projectPath + '/tasks/' + taskId,
    { method: 'PATCH', body: { assigneeId: 'outsider', expectedVersion: 0 } });
  assert.equal(invalidAssignee.status, 422);
  const invalidMilestone = await call('alice', projectPath + '/tasks/' + taskId,
    { method: 'PATCH', body: { milestoneId: 'missing', expectedVersion: 0 } });
  assert.equal(invalidMilestone.status, 422);
  const invalidDecision = await call('alice', projectPath + '/updates',
    { method: 'POST', body: { type: 'decision', content: 'x' } });
  assert.equal(invalidDecision.status, 400);
  assert.deepEqual(names.map(snapshot), before);
});

for (const [name, collection, method, suffix, body] of mutationCases) {
  test(name + ': primary write failure leaves no audit or timestamp change', async t => {
    const { db, call, resolve, snapshot } = await mutationFixture(t);
    const names = [...new Set([collection, 'clubProjects', 'projectAuditLogs'])];
    const before = names.map(snapshot);
    db.failNextWrite(collection, method === 'POST' ? 'insertOne' : 'updateOne');
    const response = await call('alice', resolve(suffix), { method, body });
    assert.equal(response.status, 500);
    assert.deepEqual(names.map(snapshot), before);
  });
}

test('competing task edits commit once and return 409 for the stale version', async t => {
  const { call, snapshot, projectPath, taskId } = await mutationFixture(t);
  const taskPath = projectPath + '/tasks/' + taskId;
  const audit = snapshot('projectAuditLogs').length;
  const detail = await call('alice', projectPath);
  const initial = detail.data.data.tasks.find(task => task.id === taskId);
  assert.equal(initial.version, 0);
  const results = await Promise.all(['done', 'blocked'].map(status =>
    call('alice', taskPath, { method: 'PATCH', body: { status, expectedVersion: initial.version } })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = results.find(result => result.status === 200);
  const loser = results.find(result => result.status === 409);
  assert.equal(loser.data.error.code, 'TASK_CHANGED');
  assert.equal(winner.data.data.version, 1);
  const stored = snapshot('projectTasks').find(task => task.id === taskId);
  assert.equal(stored.status, winner.data.data.status);
  assert.equal(stored.version, 1);
  assert.equal(snapshot('projectAuditLogs').length, audit + 1);

  const before = snapshot('projectTasks');
  for (const body of [{ status: 'todo' }, { status: 'todo', expectedVersion: -1 },
    { status: 'todo', expectedVersion: '1' }, { expectedVersion: 1 }]) {
    assert.equal((await call('alice', taskPath, { method: 'PATCH', body })).status, 400);
  }
  assert.deepEqual(snapshot('projectTasks'), before);
  assert.equal(snapshot('projectAuditLogs').length, audit + 1);
  const retry = await call('alice', taskPath, { method: 'PATCH', body: { status: 'todo', expectedVersion: 1 } });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.data.version, 2);
});

test('legacy tasks without stored version are exposed as zero and upgraded on first edit', async t => {
  const { db, call, snapshot, projectPath, taskId } = await mutationFixture(t);
  delete db.rows.get('projectTasks').find(task => task.id === taskId).version;
  const detail = await call('alice', projectPath);
  assert.equal(detail.data.data.tasks.find(task => task.id === taskId).version, 0);
  const path = projectPath + '/tasks/' + taskId;
  assert.equal((await call('alice', path, { method: 'PATCH', body: { status: 'done', expectedVersion: 0 } })).status, 200);
  assert.equal((await call('alice', path, { method: 'PATCH', body: { status: 'blocked', expectedVersion: 0 } })).status, 409);
  assert.equal(snapshot('projectTasks').find(task => task.id === taskId).version, 1);
});

test('task filters are scoped, validated, literal and preserve whole-project summary', async t => {
  const { call } = await server(t);
  const club = await call('alice','/organizations',{method:'POST',body:{name:'Search Club'}});
  const base = '/organizations/' + club.data.data.club.id + '/projects';
  const created = await call('alice',base,{method:'POST',body:{name:'Search project'}});
  const path = base + '/' + created.data.data.project.id;
  for (const body of [{title:'CAN [bus]',assigneeId:'alice',status:'done'},{title:'Other task',status:'blocked'}]) {
    assert.equal((await call('alice',path+'/tasks',{method:'POST',body})).status,201);
  }
  const result = await call('alice',path+'?mine=true&status=done&q=%5Bbus%5D&sort=title');
  assert.equal(result.status,200);
  assert.equal(result.data.data.tasks.length,1);
  assert.equal(result.data.data.tasks[0].title,'CAN [bus]');
  assert.equal(result.data.data.summary.totalTasks,2);
  assert.equal((await call('alice',path+'?assignee=unassigned')).data.data.tasks.length,1);
  assert.equal((await call('alice',path+'?status=invalid')).status,400);
  assert.equal((await call('alice',path+'?mine=true&assignee=alice')).status,400);
  assert.equal((await call('outsider',path+'?mine=true')).status,404);
});

test('project and detail pagination has stable non-overlapping pages and full totals', async t => {
  const { db, call } = await server(t);
  const club = await call('alice','/organizations',{method:'POST',body:{name:'Pagination Club'}});
  const clubId = club.data.data.club.id;
  const base = '/organizations/' + clubId + '/projects';
  for (const id of ['p3','p1','p2']) await db.collection('clubProjects').insertOne({id,clubId,name:id,createdAt:'2027-01-01',leadIds:[]});
  const first = (await call('alice',base+'?limit=2')).data.data;
  const next = (await call('alice',base+'?limit=2&offset='+first.pagination.nextOffset)).data.data;
  assert.deepEqual(first.projects.map(p=>p.id),['p1','p2']);
  assert.deepEqual(next.projects.map(p=>p.id),['p3']);
  assert.equal(next.pagination.hasMore,false);
  const path=base+'/p1';
  for (const id of ['t3','t1','t2']) await db.collection('projectTasks').insertOne({id,clubId,projectId:'p1',title:id,createdAt:'2027-01-01',status:'done'});
  for (const id of ['u2','u1']) await db.collection('projectUpdates').insertOne({id,clubId,projectId:'p1',createdAt:'2027-01-01',type:'progress',content:id});
  const detail=(await call('alice',path+'?taskLimit=2&updateLimit=1')).data.data;
  assert.deepEqual(detail.tasks.map(t=>t.id),['t1','t2']);
  assert.equal(detail.pagination.tasks.nextOffset,2);
  assert.equal(detail.summary.totalTasks,3);
  const second=(await call('alice',path+'?taskLimit=2&taskOffset=2&updateLimit=1&updateOffset=1')).data.data;
  assert.deepEqual(second.tasks.map(t=>t.id),['t3']);
  assert.deepEqual(second.updates.map(u=>u.id),['u2']);
  assert.equal(second.pagination.tasks.nextOffset,null);
  assert.equal((await call('alice',base+'?limit=0')).status,400);
  assert.equal((await call('alice',path+'?taskOffset=-1')).status,400);
  assert.equal((await call('outsider',path+'?taskLimit=1')).status,404);
});

test('membership failure rolls back invitation claim and concurrent retries grant access once', async t => {
  const { db, call } = await server(t);
  const post = (who, path, body) => call(who, path, { method: 'POST', body });
  const club = (await post('alice', '/organizations', { name: 'Design team' })).data.data.club;
  const invitation = (await post('alice', `/organizations/${club.id}/invitations`, { memberId: 'bob' })).data.data.invitation;
  const accept = () => post('bob', `/organizations/invitations/${invitation.id}/respond`, { action: 'accept' });
  db.failNextWrite('userProfiles', 'updateOne', change => change.$addToSet?.clubIds === club.id);
  assert.equal((await accept()).status, 500);
  assert.equal((await db.collection('clubInvitations').findOne({ id: invitation.id })).status, 'pending');
  assert.deepEqual((await db.collection('members').findOne({ id: 'bob' })).clubIds, []);
  const replies = await Promise.all([accept(), accept()]);
  assert.deepEqual(replies.map(r => r.status), [200, 200]);
  assert.deepEqual((await db.collection('members').findOne({ id: 'bob' })).clubIds, [club.id]);
  assert.deepEqual((await db.collection('userProfiles').findOne({ internalMemberId: 'bob' })).clubIds, [club.id]);
});
