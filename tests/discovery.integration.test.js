import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { connectDatabase } from '../database/connection.js';
import { createRepository } from '../backend/repositories/records.js';
import { createWorkspace } from '../backend/services/workspace.js';
import { readRoutes } from '../backend/routes/read.js';

const uri = process.env.PROJECT_TRANSACTION_TEST_URI;
test('replica set: only the member can publish or withdraw their own Court and recruiter data',
  { skip: !uri, timeout: 60000 }, async t => {
    assert.equal(uri, 'mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true');
    const config = { DATA_MODE: 'atlas', AUTH_MODE: 'supabase', MONGODB_URI: uri,
      MONGODB_DB: 'ithaca_consent_' + randomUUID().replaceAll('-', '') };
    const { db, close } = await connectDatabase(config);
    t.after(async () => { try { await db.dropDatabase(); } finally { await close(); } });
    const repository = createRepository(db);
    const workspace = createWorkspace(repository);
    await db.collection('universities').insertOne({ id: 'u', name: 'School' });
    await db.collection('clubs').insertMany(['one', 'two'].map(id => ({ id, name: id, universityId: 'u' })));
    await db.collection('members').insertMany(['alice', 'bob'].map(id => ({
      id, name: id, clubIds: ['one', 'two'], universityId: 'u'
    })));
    await db.collection('contributions').insertMany(['one', 'two'].map(clubId => ({
      clubId, memberId: 'alice', universityId: 'u', status: 'approved', date: '2026-10-01',
      points: 30, skills: [clubId], source: { excerpt: 'private evidence' }
    })));
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.memberId = 'alice';
      req.authProfile = { internalMemberId: 'alice', authProvider: 'supabase', authProviderUserId: 'alice' };
      next();
    });
    app.use(readRoutes({ config, db, repository, workspace, send: (res, data) => res.json(data) }));
    app.use((err, req, res, next) => res.sendStatus(err.name === 'ZodError' ? 400 : err.status || 500));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const call = (path, body) => fetch('http://127.0.0.1:' + server.address().port + path, {
      method: body ? 'PUT' : 'GET', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const check = async count => {
      const lists = [(await workspace.leaderboard()).rows, (await workspace.universityLeaderboard('u')).rows,
        await workspace.universityTotals()];
      for (const rows of lists) assert.deepEqual(rows.map(row => row.contributions), count ? [count] : []);
      const result = await call('/recruiter/profiles/alice');
      assert.equal(result.status, count ? 200 : 404);
      if (count) {
        const profile = await result.json();
        assert.deepEqual(profile.member.clubIds, ['one']);
        assert.doesNotMatch(JSON.stringify(profile), /private evidence|two/);
      }
    };
    const off = { visibleToCompanies: false, courtOptIn: false };
    const on = { visibleToCompanies: true, courtOptIn: true };
    assert.deepEqual(await (await call('/me/discovery')).json(), off);
    assert.equal((await call('/me/discovery', { ...on, memberId: 'bob' })).status, 400);
    assert.deepEqual(await (await call('/me/discovery', on)).json(), on);
    await check(0);
    await db.collection('clubs').updateOne({ id: 'one' },
      { $set: { visibility: { recruiterDiscovery: true, courtRankings: true } } });
    await check(1);
    assert.deepEqual(await (await call('/me/discovery', off)).json(), off);
    await check(0);
  });
