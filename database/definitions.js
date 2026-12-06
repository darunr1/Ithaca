const string = { bsonType: 'string' };
const strings = { bsonType: 'array', items: string };
const boolean = { bsonType: 'bool' };
const schema = (required, properties) => ({ $jsonSchema: { bsonType: 'object', required: ['id', ...required], properties: { id: string, ...properties } } });
const reference = { clubId: string, memberId: string, sessionId: string, date: { bsonType: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, week: string };
export const definitions = {
  clubProjects: schema(['clubId', 'name', 'description', 'status', 'leadIds', 'createdBy', 'createdAt', 'updatedAt'], {
    clubId: string, name: string, description: string, status: { enum: ['active', 'on_hold', 'completed', 'archived'] },
    targetDate: { bsonType: ['string', 'null'] }, leadIds: strings, createdBy: string, createdAt: string, updatedAt: string
  }),
  projectMilestones: schema(['clubId', 'projectId', 'title', 'description', 'status', 'createdBy', 'createdAt'], {
    clubId: string, projectId: string, title: string, description: string, status: { enum: ['planned', 'in_progress', 'done'] },
    dueDate: { bsonType: ['string', 'null'] }, createdBy: string, createdAt: string
  }),
  projectTasks: schema(['clubId', 'projectId', 'title', 'description', 'status', 'createdBy', 'createdAt', 'updatedAt'], {
    clubId: string, projectId: string, title: string, description: string, status: { enum: ['todo', 'in_progress', 'blocked', 'done'] },
    assigneeId: { bsonType: ['string', 'null'] }, milestoneId: { bsonType: ['string', 'null'] },
    dueDate: { bsonType: ['string', 'null'] }, evidenceUrl: { bsonType: ['string', 'null'] },
    createdBy: string, createdAt: string, updatedAt: string,
    version: { bsonType: ['int', 'long'], minimum: 0, maximum: 2147483647 }
  }),
  projectUpdates: schema(['clubId', 'projectId', 'type', 'content', 'authorId', 'createdAt'], {
    clubId: string, projectId: string, type: { enum: ['progress', 'decision', 'blocker', 'meeting'] },
    content: string, authorId: string, createdAt: string
  }),
  projectAuditLogs: schema(['clubId', 'projectId', 'actorId', 'action', 'entityId', 'createdAt'], {
    clubId: string, projectId: string, actorId: string, action: string, entityId: string, createdAt: string
  }),
  universities: schema(['name', 'timezone', 'semesterStart'], { name: string, state: string, timezone: string, semesterStart: string }),
  clubs: schema(['name', 'universityId', 'officerIds'], { name: string, universityId: string, officerIds: strings,
    visibility: { bsonType: 'object', additionalProperties: false,
      required: ['recruiterDiscovery', 'courtRankings'], properties: { recruiterDiscovery: boolean, courtRankings: boolean } }
  }),
  members: schema(['name', 'universityId', 'clubIds', 'visibleToCompanies', 'openToNewClubs'], { name: string, email: string, supabaseUserId: string, universityId: string, major: string, graduationYear: { bsonType: ['int', 'long'] }, universityName: string, classification: { enum: ['freshman', 'sophomore', 'junior', 'senior', 'graduate'] }, year: { bsonType: ['int', 'long'] }, clubIds: strings, visibleToCompanies: boolean, courtOptIn: boolean, openToNewClubs: boolean, skills: strings, createdAt: string, updatedAt: string }),
  userProfiles: schema(['internalMemberId', 'authProvider', 'authProviderUserId', 'name', 'email', 'clubIds', 'role', 'visibleToCompanies', 'openToNewClubs', 'onboarded', 'createdAt', 'updatedAt'], {
    internalMemberId: string, authProvider: { enum: ['supabase'] }, authProviderUserId: string, name: string, email: string,
    universityId: { bsonType: ['string', 'null'] }, universityName: { bsonType: ['string', 'null'] }, classification: { enum: ['freshman', 'sophomore', 'junior', 'senior', 'graduate', null] }, major: { bsonType: ['string', 'null'] }, graduationYear: { bsonType: ['int', 'long', 'null'] },
    resume: { bsonType: ['object', 'null'], properties: { filename: string, contentType: string, size: { bsonType: ['int', 'long'] }, uploadedAt: string } }, clubIds: strings,
    role: { enum: ['member'] }, visibleToCompanies: boolean, openToNewClubs: boolean, onboarded: boolean, createdAt: string, updatedAt: string
  }),
  resumeFiles: schema(['authProviderUserId', 'filename', 'contentType', 'size', 'uploadedAt', 'content'], {
    authProviderUserId: string, filename: string, contentType: string, size: { bsonType: ['int', 'long'] }, uploadedAt: string, content: { bsonType: 'binData' }
  }),
  clubInvitations: schema(['clubId', 'universityId', 'invitedMemberId', 'invitedBy', 'status', 'createdAt'], {
    clubId: string, clubName: string, universityId: string, invitedMemberId: string,
    invitedBy: string, status: { enum: ['pending', 'accepted', 'declined'] },
    createdAt: string, expiresAt: string, revokedAt: string, respondedAt: string
  }),
  successionRoles: schema(['clubId', 'title', 'description', 'skills', 'nominations', 'createdBy', 'createdAt'], {
    clubId: string, title: string, description: string, skills: strings,
    nominations: { bsonType: 'array', items: { bsonType: 'object' } },
    createdBy: string, createdAt: string
  }),
  sessions: schema(['clubId', 'date', 'week', 'title', 'takenBy'], { ...reference, title: string, takenBy: string }),
  attendance: schema(['clubId', 'memberId', 'sessionId', 'date', 'week', 'points', 'recordedBy'], { ...reference, points: { enum: [10] }, recordedBy: string }),
  contributions: { $and: [schema(['clubId', 'memberId', 'date', 'week', 'description', 'skills', 'level', 'points', 'status', 'source', 'approvedBy'], {
    ...reference, description: string, skills: strings, level: { enum: ['low', 'medium', 'high', 'custom'] },
    points: { bsonType: ['int', 'long', 'double'], minimum: 10, maximum: 100, multipleOf: 10 },
    status: { enum: ['approved', 'deleted'] }, approvedBy: string,
    source: { bsonType: 'object', required: ['id', 'excerpt'], properties: { id: string, excerpt: { bsonType: 'string', minLength: 1 } } }
  }), { $expr: { $and: [ { $ne: ['$memberId', '$approvedBy'] }, { $or: [ { $eq: ['$level', 'custom'] }, { $and: [{ $eq: ['$level', 'low'] }, { $eq: ['$points', 30] }] }, { $and: [{ $eq: ['$level', 'medium'] }, { $eq: ['$points', 60] }] }, { $and: [{ $eq: ['$level', 'high'] }, { $eq: ['$points', 90] }] } ] } ] } }] },
  drafts: schema(['clubId', 'memberId', 'description', 'status', 'source'], { ...reference, memberId: { bsonType: ['string', 'null'] }, description: string, status: { enum: ['pending', 'approved', 'rejected'] }, source: { bsonType: 'object' } }),
  auditLogs: schema(['entryId', 'action', 'before', 'after', 'reviewerId', 'createdAt'], { entryId: string, action: { enum: ['approve', 'edit', 'delete', 'attendance'] }, reviewerId: string, createdAt: string }),
  applications: schema(['clubId', 'memberId', 'role', 'consent', 'status'], { ...reference, role: string, consent: boolean, status: { enum: ['pending', 'withdrawn', 'invited', 'accepted'] } }),
  companies: schema(['name', 'approved'], { name: string, approved: boolean }),
  connections: schema(['companyId', 'memberId', 'status', 'createdAt'], { companyId: string, memberId: string, status: { enum: ['requested', 'accepted', 'declined', 'withdrawn'] }, createdAt: string })
};
export const indexes = {
  clubProjects: [{ key: { clubId: 1, updatedAt: -1 } }],
  projectMilestones: [{ key: { clubId: 1, projectId: 1, createdAt: 1 } }],
  projectTasks: [{ key: { clubId: 1, projectId: 1, status: 1 } }, { key: { assigneeId: 1, status: 1 } }],
  projectUpdates: [{ key: { clubId: 1, projectId: 1, createdAt: -1 } }],
  projectAuditLogs: [{ key: { clubId: 1, projectId: 1, createdAt: -1 } }],
  clubs: [{ key: { universityId: 1 } }], members: [{ key: { clubIds: 1 } }, { key: { visibleToCompanies: 1 } }, { key: { supabaseUserId: 1 }, unique: true, sparse: true }],
  userProfiles: [{ key: { authProvider: 1, authProviderUserId: 1 }, unique: true }, { key: { internalMemberId: 1 }, unique: true }, { key: { email: 1 } }],
  resumeFiles: [{ key: { authProviderUserId: 1 }, unique: true }],
  clubInvitations: [{ key: { invitedMemberId: 1, status: 1 } }, { key: { clubId: 1, invitedMemberId: 1, status: 1 } }],
  successionRoles: [{ key: { clubId: 1, createdAt: -1 } }],
  sessions: [{ key: { clubId: 1, date: -1 } }],
  attendance: [{ key: { sessionId: 1, memberId: 1 }, unique: true }, { key: { clubId: 1, week: 1 } }],
  contributions: [{ key: { clubId: 1, date: -1, status: 1 } }, { key: { clubId: 1, week: 1 } }, { key: { universityId: 1, week: 1 } }, { key: { memberId: 1, date: -1 } }],
  drafts: [{ key: { clubId: 1, status: 1 } }], auditLogs: [{ key: { entryId: 1, createdAt: -1 } }],
  applications: [{ key: { clubId: 1, memberId: 1, role: 1 }, unique: true }],
  connections: [{ key: { companyId: 1, memberId: 1 }, unique: true, partialFilterExpression: { status: 'requested' } }]
};
export async function setupCollections(db) {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name));
  for (const [name, validator] of Object.entries(definitions)) {
    if (existing.has(name)) await db.command({ collMod: name, validator, validationLevel: 'strict', validationAction: 'error' });
    else await db.createCollection(name, { validator, validationLevel: 'strict', validationAction: 'error' });
    await db.collection(name).createIndex({ id: 1 }, { unique: true });
    for (const { key, ...options } of indexes[name] || []) await db.collection(name).createIndex(key, options);
  }
}
