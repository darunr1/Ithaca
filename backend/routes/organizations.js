import { Router } from 'express';
import { withProjectTransaction } from '../services/transactions.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { httpError } from '../services/workspace.js';
import { requireVerifiedMemberId } from '../auth/identity.js';
import { requireClubMember, requireOfficer } from '../services/authorization.js';

const INVITE_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const pending = (now = new Date().toISOString()) => ({
  status: 'pending', expiresAt: { $gt: now }, revokedAt: { $exists: false }
});
const unavailable = () => httpError(404, 'INVITATION_NOT_FOUND', 'Invitation unavailable.');
const alreadyMember = () => httpError(409, 'ALREADY_MEMBER', 'This student is already a member.');

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const visibilityInput = z.object({ recruiterDiscovery: z.boolean(), courtRankings: z.boolean() }).strict();
const createClubInput = z.object({
  name: z.string().trim().min(3).max(100),
  description: z.string().trim().max(500).default('')
}).strict();
const createRoleInput = z.object({
  title: z.string().trim().min(3).max(100),
  description: z.string().trim().min(10).max(800),
  skills: z.array(z.string().trim().min(2).max(60)).max(12).default([])
}).strict();

const clubChanged = () => httpError(409, 'CLUB_CHANGED', 'Club permissions changed. Refresh and retry.');
async function managementAccess(req, db, clubId, session) {
  const access = await requireClubMember(req, db, clubId, session);
  if (!access.club.officerIds.includes(access.actor.id))
    throw httpError(403, 'OFFICER_REQUIRED', 'Only club officers may manage membership.');
  return access;
}

export function organizationRoutes({ db, send }) {
  const router = Router();
  const memberFor = req => db.collection('members').findOne({ id: requireVerifiedMemberId(req) });
  const officer = (req, clubId) => requireOfficer(req, db, clubId);
  router.post('/', async (req, res) => {
    const input = createClubInput.parse(req.body);
    const actor = await memberFor(req);
    if (!actor || !actor.universityId || !actor.universityName) throw httpError(403, 'ACADEMIC_PROFILE_REQUIRED', 'Complete your academic profile first.');
    // User-created clubs are explicitly unverified. Do not imply endorsement by a university.
    const university = {
      id: actor.universityId, name: actor.universityName, timezone: 'UTC',
      semesterStart: new Date().toISOString().slice(0, 7) + '-01',
      registeredByMember: actor.id, verified: false
    };
    await db.collection('universities').updateOne(
      { id: university.id }, { $setOnInsert: university }, { upsert: true }
    );
    const now = new Date().toISOString();
    const club = {
      id: `club-${randomUUID()}`, name: input.name, project: input.description,
      universityId: university.id, officerIds: [actor.id], ownerId: actor.id,
      visibility: { recruiterDiscovery: false, courtRankings: false },
      verified: false, category: 'Student organization', createdAt: now
    };
    await db.collection('clubs').insertOne(club);
    await Promise.all([
      db.collection('members').updateOne({ id: actor.id }, { $addToSet: { clubIds: club.id } }),
      db.collection('userProfiles').updateOne({ internalMemberId: actor.id }, { $addToSet: { clubIds: club.id } })
    ]);
    res.status(201);
    send(res, { club, isOfficer: true });
  });

  router.get('/:clubId/visibility', async (req, res) => {
    const { club } = await requireClubMember(req, db, id.parse(req.params.clubId));
    send(res, {
      recruiterDiscovery: club.visibility?.recruiterDiscovery === true,
      courtRankings: club.visibility?.courtRankings === true
    });
  });

  router.put('/:clubId/visibility', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    const { club, actor } = await requireClubMember(req, db, clubId);
    const owner = club.ownerId === actor.id;
    if (!owner && !club.officerIds?.includes(actor.id))
      throw httpError(403, 'OFFICER_REQUIRED', 'Only club officers or the owner may change visibility.');
    const visibility = visibilityInput.parse(req.body);
    const result = await db.collection('clubs').updateOne(
      { id: clubId, universityId: actor.universityId, ...(owner ? { ownerId: actor.id } : { officerIds: actor.id }) },
      { $set: { visibility } }
    );
    if (result.matchedCount === 0) throw httpError(409, 'CLUB_CHANGED', 'Club permissions changed. Refresh and retry.');
    send(res, visibility);
  });

  router.get('/invitations', async (req, res) => {
    const actor = await memberFor(req);
    if (!actor) throw unavailable();
    send(res, await db.collection('clubInvitations').find(
      { invitedMemberId: actor.id, universityId: actor.universityId, ...pending() },
      { projection: { _id: 0 } }
    ).sort({ createdAt: -1 }).limit(30).toArray());
  });

  router.post('/invitations/:inviteId/respond', async (req, res) => {
    const inviteId = id.parse(req.params.inviteId);
    const { action } = z.object({ action: z.enum(['accept', 'decline']) }).strict().parse(req.body);
    const memberId = requireVerifiedMemberId(req);
    const response = await withProjectTransaction(db, async session => {
      const invitations = db.collection('clubInvitations');
      const key = { id: inviteId, invitedMemberId: memberId };
      const invite = await invitations.findOne(key, { session });
      if (!invite || invite.revokedAt) throw unavailable();
      const actor = await db.collection('members').findOne({ id: memberId }, { session });
      const club = await db.collection('clubs').findOne({ id: invite.clubId, universityId: invite.universityId }, { session });
      if (!actor || !club || actor.universityId !== club.universityId ||
          (actor.supabaseUserId && actor.supabaseUserId !== memberId)) throw unavailable();
      const joined = actor.clubIds?.includes(club.id);
      if (action === 'accept' && invite.status === 'accepted' && joined)
        return { status: 'accepted', clubId: club.id };
      if (invite.status !== 'pending') throw unavailable();
      if (action === 'accept') {
        if (joined) throw alreadyMember();
        const inviter = await db.collection('members').findOne({
          id: invite.invitedBy, universityId: club.universityId, clubIds: club.id
        }, { session });
        if (!inviter || !club.officerIds.includes(inviter.id)) throw unavailable();
      }
      const status = action === 'accept' ? 'accepted' : 'declined';
      const now = new Date().toISOString();
      const claimed = await invitations.updateOne(
        { ...key, ...pending(now) }, { $set: { status, respondedAt: now } }, { session }
      );
      if (!claimed.modifiedCount) throw httpError(410, 'INVITATION_EXPIRED', 'Request a new invitation.');
      if (action === 'accept') {
        const added = await db.collection('members').updateOne(
          { id: memberId, universityId: club.universityId, clubIds: { $ne: club.id } },
          { $addToSet: { clubIds: club.id } }, { session }
        );
        if (!added.modifiedCount) throw alreadyMember();
        await db.collection('userProfiles').updateOne(
          { internalMemberId: memberId }, { $addToSet: { clubIds: club.id } }, { session }
        );
      }
      return { status, clubId: club.id };
    });
    send(res, response);
  });

  router.get('/:clubId/invitations', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    const { club } = await officer(req, clubId);
    const invites = await db.collection('clubInvitations').find(
      { clubId, universityId: club.universityId, ...pending() }, { projection: { _id: 0 } }
    ).sort({ createdAt: -1 }).limit(30).toArray();
    const invitations = await Promise.all(invites.map(async ({ id, invitedMemberId, createdAt, expiresAt, status }) => {
      const target = await db.collection('members').findOne({ id: invitedMemberId, universityId: club.universityId });
      return { id, invitedMemberId, name: target?.name || 'Student', createdAt, expiresAt, status };
    }));
    send(res, { invitations });
  });

  router.post('/:clubId/invitations', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    const { memberId } = z.object({ memberId: id }).strict().parse(req.body);
    const result = await withProjectTransaction(db, async session => {
      const { club, actor } = await requireClubMember(req, db, clubId, session);
      if (!club.officerIds.includes(actor.id)) throw httpError(403, 'OFFICER_REQUIRED', 'Only officers can invite members.');
      if (memberId === actor.id) throw httpError(400, 'INVITE_SELF', 'You are already a club officer.');
      const target = await db.collection('members').findOne({ id: memberId, universityId: club.universityId }, { session });
      if (!target) throw httpError(404, 'MEMBER_NOT_FOUND', 'No eligible student at your university.');
      if (target.clubIds?.includes(clubId)) throw alreadyMember();
      const key = { clubId, invitedMemberId: memberId, universityId: club.universityId };
      const existing = await db.collection('clubInvitations').findOne({ ...key, ...pending() }, { session });
      if (existing && club.officerIds.includes(existing.invitedBy)) {
        const inviter = await db.collection('members').findOne({
          id: existing.invitedBy, universityId: club.universityId, clubIds: clubId
        }, { session });
        if (inviter) return { invitation: { ...existing, _id: undefined } };
      }
      const now = Date.now();
      const invitation = {
        ...key, id: `invite-${randomUUID()}`, clubName: club.name, invitedBy: actor.id, status: 'pending',
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + INVITE_LIFETIME).toISOString()
      };
      // Concurrent senders contend on one record, then retry against the winning invitation.
      await db.collection('clubs').updateOne({ id: clubId }, { $set: { invitationRevision: invitation.id } }, { session });
      await db.collection('clubInvitations').insertOne({ ...invitation }, { session });
      return { invitation, created: true };
    });
    if (result.created) res.status(201);
    send(res, { invitation: result.invitation });
  });

  router.get('/:clubId/roster-stats', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    await requireClubMember(req, db, clubId);
    const [club, members, contributions, attendance] = await Promise.all([
      db.collection('clubs').findOne({ id: clubId }),
      db.collection('members').find({ clubIds: clubId }).toArray(),
      db.collection('contributions').find({ clubId, status: 'approved' }).toArray(),
      db.collection('attendance').find({ clubId }).toArray()
    ]);
    if (!club) throw httpError(404, 'NOT_FOUND', 'Club unavailable.');
    const rows = members.map(member => {
      const approved = contributions.filter(c => c.memberId === member.id);
      const visits = attendance.filter(a => a.memberId === member.id);
      return {
        id: member.id, name: member.name, major: member.major, year: member.year,
        officer: club.officerIds.includes(member.id),
        contributions: approved.length, sessions: visits.length,
        contributionPoints: approved.reduce((sum, c) => sum + c.points, 0),
        attendancePoints: visits.reduce((sum, a) => sum + a.points, 0),
        points: [...approved, ...visits].reduce((sum, e) => sum + e.points, 0),
        skills: [...new Set(approved.flatMap(c => c.skills || []))],
      };
    }).sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
    send(res, { club: { id: club.id, name: club.name }, members: rows, caveat: 'Activity totals reflect approved records and attendance, not engineering ability.' });
  });

  router.delete('/:clubId/members/:memberId', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    const memberId = id.parse(req.params.memberId);
    await withProjectTransaction(db, async session => {
      const { actor, club } = await managementAccess(req, db, clubId, session);
      const target = { id: memberId, clubIds: clubId, universityId: club.universityId };
      if (!await db.collection('members').findOne(target, { session }))
        throw httpError(404, 'NOT_FOUND', 'Club member unavailable.');
      if (memberId === club.ownerId || memberId === actor.id)
        throw httpError(409, 'TRANSFER_REQUIRED', 'Transfer leadership before leaving or removing the owner.');
      if (club.officerIds.includes(memberId) && actor.id !== club.ownerId)
        throw httpError(403, 'OWNER_REQUIRED', 'Only the owner may remove another officer.');

      // Write the club even for ordinary removals so concurrent appointments must retry.
      const changed = await db.collection('clubs').updateOne(
        { id: clubId, universityId: club.universityId, ownerId: { $ne: memberId } },
        { $pull: { officerIds: memberId }, $set: { membershipRevision: randomUUID() } }, { session }
      );
      if (!changed.modifiedCount) throw clubChanged();
      const pull = { $pull: { clubIds: clubId } };
      const removed = await db.collection('members').updateOne(target, pull, { session });
      if (!removed.modifiedCount) throw clubChanged();
      await db.collection('userProfiles').updateOne({ internalMemberId: memberId }, pull, { session });
      await db.collection('clubProjects').updateMany({ clubId, leadIds: memberId }, { $pull: { leadIds: memberId } }, { session });
      await db.collection('successionRoles').updateMany({ clubId, 'nominations.memberId': memberId },
        { $pull: { nominations: { memberId } } }, { session });
      const revokedAt = new Date().toISOString();
      for (const field of ['invitedMemberId', 'invitedBy']) {
        await db.collection('clubInvitations').updateMany({ clubId, [field]: memberId, status: 'pending' },
          { $set: { status: 'declined', revokedAt } }, { session });
      }
    });
    send(res, { clubId, removedMemberId: memberId });
  });

  router.get('/:clubId/succession', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    const { club } = await officer(req, clubId);
    const [roles, members, contributions] = await Promise.all([
      db.collection('successionRoles').find({ clubId }, { projection: { _id: 0 } }).sort({ createdAt: -1 }).toArray(),
      db.collection('members').find({ clubIds: clubId }).toArray(),
      db.collection('contributions').find({ clubId, status: 'approved' }).toArray()
    ]);
    const candidates = members.map(m => {
      const records = contributions.filter(c => c.memberId === m.id);
      return {
        memberId: m.id, name: m.name, major: m.major, officer: club.officerIds.includes(m.id),
        contributions: records.length, points: records.reduce((sum, c) => sum + c.points, 0),
        evidencedSkills: [...new Set(records.flatMap(c => c.skills || []))],
      };
    });
    send(res, {
      club: { id: club.id, name: club.name }, roles: roles.map(role => ({
        ...role,
        candidates: candidates.map(c => ({
          ...c, matchingSkills: role.skills.filter(skill => c.evidencedSkills.some(s => s.toLowerCase() === skill.toLowerCase()))
        })).sort((a, b) => b.matchingSkills.length - a.matchingSkills.length || b.contributions - a.contributions || a.name.localeCompare(b.name))
      })),
      caveat: 'Evidence-based skill matching is not a leadership or ability prediction. An officer must review each nomination; no role or permission is assigned automatically.'
    });
  });
  router.post('/:clubId/succession', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    const { actor } = await officer(req, clubId);
    const input = createRoleInput.parse(req.body);
    const role = {
      id: `role-${randomUUID()}`, clubId, ...input,
      nominations: [], createdBy: actor.id, createdAt: new Date().toISOString()
    };
    await db.collection('successionRoles').insertOne(role);
    res.status(201); send(res, { role });
  });
  router.get('/succession-offers', async (req, res) => {
    const roles = await db.collection('successionRoles').find({ 'nominations.memberId': req.memberId }).toArray();
    const actor = await memberFor(req);
    send(res, roles.filter(role => actor?.clubIds?.includes(role.clubId)).flatMap(role =>
      (role.nominations || []).filter(n => n.memberId === req.memberId && n.status === 'proposed')
        .map(n => ({ roleId: role.id, clubId: role.clubId, title: role.title,
          description: role.description, nominatedAt: n.createdAt }))
    ));
  });
  router.post('/:clubId/succession/:roleId/nominate', async (req, res) => {
    const clubId = id.parse(req.params.clubId);
    const roleId = id.parse(req.params.roleId);
    const { actor, club } = await officer(req, clubId);
    const { memberId } = z.object({ memberId: id }).strict().parse(req.body);
    const candidate = await db.collection('members').findOne({ id: memberId, clubIds: clubId });
    const role = await db.collection('successionRoles').findOne({ id: roleId, clubId });
    if (!candidate || !role || candidate.universityId !== club.universityId)
      throw httpError(404, 'NOT_FOUND', 'Role or candidate is unavailable.');
    if (role.nominations?.some(n => n.memberId === memberId)) throw httpError(409, 'ALREADY_NOMINATED', 'Candidate already nominated.');
    const nomination = { memberId, nominatedBy: actor.id, createdAt: new Date().toISOString(), status: 'proposed' };
    const result = await db.collection('successionRoles').updateOne(
      { id: roleId, clubId, 'nominations.memberId': { $ne: memberId } },
      { $push: { nominations: nomination } }
    );
    if (!result.modifiedCount) throw httpError(409, 'ALREADY_NOMINATED', 'This candidate has already been nominated.');
    send(res, { nomination, caveat: 'Nomination proposed; no officer privileges have been granted.' });
  });
  router.post('/:clubId/succession/:roleId/respond', async (req, res) => {
    const clubId = id.parse(req.params.clubId), roleId = id.parse(req.params.roleId);
    const { action } = z.object({ action: z.enum(['accept', 'decline']) }).strict().parse(req.body);
    const { actor } = await requireClubMember(req, db, clubId);
    const result = await db.collection('successionRoles').updateOne(
      { id: roleId, clubId, nominations: { $elemMatch: { memberId: actor.id, status: 'proposed' } } },
      { $set: { 'nominations.$.status': action === 'accept' ? 'accepted' : 'declined',
        'nominations.$.respondedAt': new Date().toISOString() } }
    );
    if (!result.modifiedCount) throw httpError(404, 'NOMINATION_NOT_FOUND', 'No pending nomination found for your account.');
    send(res, { status: action === 'accept' ? 'accepted' : 'declined' });
  });
  router.post('/:clubId/succession/:roleId/appoint', async (req, res) => {
    const clubId = id.parse(req.params.clubId), roleId = id.parse(req.params.roleId);
    const input = z.object({ memberId: id, outgoingOfficerId: id.optional() }).strict().parse(req.body);
    const { memberId, outgoingOfficerId: outgoing } = input;
    await withProjectTransaction(db, async session => {
      const { actor, club } = await managementAccess(req, db, clubId, session);
      const candidate = await db.collection('members').findOne({
        id: memberId, clubIds: clubId, universityId: club.universityId
      }, { session });
      const role = await db.collection('successionRoles').findOne({ id: roleId, clubId }, { session });
      if (!candidate || !role) throw httpError(404, 'NOT_FOUND', 'Role or candidate not available.');
      if (outgoing && !club.officerIds.includes(outgoing))
        throw httpError(400, 'OUTGOING_OFFICER_INVALID', 'Choose a current officer.');
      if (outgoing === memberId) throw httpError(400, 'SAME_OFFICER', 'Choose a different outgoing officer.');
      if (outgoing && actor.id !== outgoing && actor.id !== club.ownerId)
        throw httpError(403, 'OWNER_CONSENT_REQUIRED', 'Only the owner or the outgoing officer can authorize replacement.');
      const transfer = Boolean(outgoing && outgoing === club.ownerId);
      if (!transfer && club.officerIds.includes(memberId))
        throw httpError(409, 'ALREADY_OFFICER', 'The candidate is already an officer.');
      const claimed = await db.collection('successionRoles').updateOne(
        { id: roleId, clubId, nominations: { $elemMatch: { memberId, status: 'accepted' } } },
        { $set: { 'nominations.$.status': 'appointed', 'nominations.$.appointedAt': new Date().toISOString(),
          'nominations.$.appointedBy': actor.id } }, { session }
      );
      if (!claimed.modifiedCount) throw httpError(409, 'ACCEPTANCE_REQUIRED', 'A current, accepted nomination is required.');
      const officerIds = [...new Set([...club.officerIds.filter(value => value !== outgoing), memberId])];
      const changed = await db.collection('clubs').updateOne(
        { id: clubId, universityId: club.universityId, officerIds: actor.id },
        { $set: { officerIds, ...(transfer ? { ownerId: memberId } : {}) } }, { session }
      );
      if (!changed.modifiedCount) throw clubChanged();
    });
    send(res, { appointedMemberId: memberId, outgoingOfficerId: outgoing || null });
  });
  return router;
}
