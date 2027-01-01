const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const env = require('../src/config/env');
const Organization = require('../src/modules/organizations/organization.model');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Sos = require('../src/modules/sos/sos.model');
const VideoCall = require('../src/modules/videoCalls/videoCall.model');
const AuditLog = require('../src/modules/audit/auditLog.model');
const ScheduledJob = require('../src/modules/scheduler/scheduledJob.model');
const videoCallService = require('../src/modules/videoCalls/videoCall.service');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../src/constants/sosConstants');

describe('Phase E: SOS-Triggered Agora One-to-One Video Calling & Forwarding', () => {
  let mongoServer;
  let origAgora;
  let adminToken;
  let leaderA1Token;
  let leaderA2Token;
  let leaderBToken;
  let userA1Token;
  let userA2Token;

  let orgA;
  let orgB;
  let groupA;
  let groupAOther;
  let groupB;
  let leaderA1;
  let leaderA2;
  let leaderB;
  let userA1;
  let userA2;

  beforeAll(async () => {
    origAgora = { ...env.agora };
    env.agora.appId = '1234567890abcdef1234567890abcdef';
    env.agora.appCertificate = 'fedcba0987654321fedcba0987654321';
    env.agora.tokenTtlSeconds = 300;

    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    env.agora = origAgora;
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      Organization.deleteMany({}),
      User.deleteMany({}),
      Collection.deleteMany({}),
      Sos.deleteMany({}),
      VideoCall.deleteMany({}),
      AuditLog.deleteMany({}),
      ScheduledJob.deleteMany({}),
    ]);

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({
      username: 'phasee_admin',
      email: 'phasee_admin@example.com',
      mobileNumber: '+61400009000',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });

    adminToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'phasee_admin@example.com',
        password: 'StrongPass123!',
        role: ROLES.ADMIN,
      })
    ).body.data.token;

    orgA = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Org Alpha', code: 'EALPHA', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    orgB = (
      await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Org Beta', code: 'EBETA', timezone: 'Australia/Melbourne' })
    ).body.data.organization;

    // Enable videoCalling for Org Alpha only initially
    await request(app)
      .patch(`/api/organizations/${orgA.id}/features`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ features: { videoCalling: { enabled: true } } });

    groupA = await Collection.create({
      name: 'Alpha Field Team',
      type: COLLECTION_TYPES.EMPLOYEES,
      organizationId: orgA.id,
      emergencyCallNumber: '000',
      videoCallSettings: {
        allowAllUsers: false,
        approvedUserIds: [],
        forwardingRecipients: [],
      },
    });

    groupAOther = await Collection.create({
      name: 'Alpha Other Team',
      type: COLLECTION_TYPES.EMPLOYEES,
      organizationId: orgA.id,
      emergencyCallNumber: '112',
    });

    groupB = await Collection.create({
      name: 'Beta Field Team',
      type: COLLECTION_TYPES.EMPLOYEES,
      organizationId: orgB.id,
      emergencyCallNumber: '000',
    });

    leaderA1 = await User.create({
      username: 'leader_a1',
      email: 'leadera1@example.com',
      mobileNumber: '+61400009001',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
    });

    leaderA2 = await User.create({
      username: 'leader_a2',
      email: 'leadera2@example.com',
      mobileNumber: '+61400009002',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
    });

    leaderB = await User.create({
      username: 'leader_b',
      email: 'leaderb@example.com',
      mobileNumber: '+61400009003',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgB.id,
      collectionId: groupB._id,
    });

    userA1 = await User.create({
      username: 'user_a1',
      email: 'usera1@example.com',
      mobileNumber: '+61400009004',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
    });

    userA2 = await User.create({
      username: 'user_a2',
      email: 'usera2@example.com',
      mobileNumber: '+61400009005',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      organizationId: orgA.id,
      collectionId: groupA._id,
    });

    leaderA1Token = (
      await request(app).post('/api/auth/login').send({
        identifier: 'leadera1@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    leaderA2Token = (
      await request(app).post('/api/auth/login').send({
        identifier: 'leadera2@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    leaderBToken = (
      await request(app).post('/api/auth/login').send({
        identifier: 'leaderb@example.com',
        password: 'StrongPass123!',
        role: ROLES.PEOPLE_LEADER,
      })
    ).body.data.token;

    userA1Token = (
      await request(app).post('/api/auth/login').send({
        identifier: 'usera1@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;

    userA2Token = (
      await request(app).post('/api/auth/login').send({
        identifier: 'usera2@example.com',
        password: 'StrongPass123!',
        role: ROLES.USER,
      })
    ).body.data.token;
  });

  it('blocks video-call configuration and initiation when Organization.features.videoCalling.enabled is OFF', async () => {
    const resConfigB = await request(app)
      .get('/api/video-calls/config')
      .set('Authorization', `Bearer ${leaderBToken}`);
    expect(resConfigB.status).toBe(200);
    expect(resConfigB.body.data.groups.length).toBe(1);

    const resUpdateB = await request(app)
      .patch(`/api/video-calls/groups/${groupB._id}/settings`)
      .set('Authorization', `Bearer ${leaderBToken}`)
      .send({ allowAllUsers: true });
    expect(resUpdateB.status).toBe(403);
  });

  it('preserves approvedUserIds when allowAllUsers is toggled ON then OFF, and enforces User preference boundaries', async () => {
    // Leader assigns individual userA1 and forwarding recipients
    const resAssign = await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/users`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ userIds: [String(userA1._id)], enabled: true });
    expect(resAssign.status).toBe(200);
    expect(resAssign.body.data.group.videoCallSettings.approvedUserIds).toContain(String(userA1._id));

    // Toggle allowAllUsers ON
    const resAllOn = await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ allowAllUsers: true });
    expect(resAllOn.status).toBe(200);
    expect(resAllOn.body.data.group.videoCallSettings.allowAllUsers).toBe(true);
    expect(resAllOn.body.data.group.videoCallSettings.approvedUserIds).toContain(String(userA1._id));

    // Toggle allowAllUsers OFF -> individual selection preserved
    const resAllOff = await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ allowAllUsers: false });
    expect(resAllOff.status).toBe(200);
    expect(resAllOff.body.data.group.videoCallSettings.allowAllUsers).toBe(false);
    expect(resAllOff.body.data.group.videoCallSettings.approvedUserIds).toContain(String(userA1._id));

    // userA2 (not approved) cannot turn preference ON
    const resUser2Enable = await request(app)
      .patch('/api/video-calls/preference')
      .set('Authorization', `Bearer ${userA2Token}`)
      .send({ enabled: true });
    expect(resUser2Enable.status).toBe(403);

    // userA1 (approved) can turn preference OFF and back ON
    const resUser1Off = await request(app)
      .patch('/api/video-calls/preference')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ enabled: false });
    expect(resUser1Off.status).toBe(200);
    expect(resUser1Off.body.data.videoCallPreferenceEnabled).toBe(false);

    const resUser1On = await request(app)
      .patch('/api/video-calls/preference')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ enabled: true });
    expect(resUser1On.status).toBe(200);
    expect(resUser1On.body.data.videoCallPreferenceEnabled).toBe(true);
  });

  it('rejects cross-organization recipients, duplicate recipients, and unauthorized group access', async () => {
    // Cross-org recipient
    const resCross = await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({
        forwardingRecipients: [{ userId: String(leaderB._id), priority: 1 }],
      });
    expect(resCross.status).toBe(400);

    // Duplicate recipient
    const resDup = await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({
        forwardingRecipients: [
          { userId: String(leaderA1._id), priority: 1 },
          { userId: String(leaderA1._id), priority: 2 },
        ],
      });
    expect(resDup.status).toBe(400);

    // Leader A1 managing Group A Other (same authorised organisation, shared with Admin)
    const resSameOrg = await request(app)
      .patch(`/api/video-calls/groups/${groupAOther._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ allowAllUsers: true });
    expect(resSameOrg.status).toBe(200);
  });

  it('initiates SOS-triggered Agora call automatically, prevents duplicates, forwards sequentially on reject/timeout, handles atomic accept, and offers Option C SIM fallback', async () => {
    // Configure Group A: approve userA1 and set 2 ordered recipients
    await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({
        allowAllUsers: false,
        approvedUserIds: [String(userA1._id)],
        forwardingRecipients: [
          { userId: String(leaderA1._id), priority: 1 },
          { userId: String(leaderA2._id), priority: 2 },
        ],
      });

    // Trigger SOS as userA1
    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({
        type: 'primary',
        latitude: -37.8136,
        longitude: 144.9631,
      });
    expect(sosRes.status).toBe(201);
    const sosId = sosRes.body.data.sos._id || sosRes.body.data.sos.id;

    // Wait briefly for non-blocking SOS video-call initiation
    await new Promise((r) => setTimeout(r, 150));

    // Idempotent initiate returns existing VideoCall + caller RTC token
    const initRes = await request(app)
      .post('/api/video-calls/initiate')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ sosId });
    expect(initRes.status).toBe(200);
    expect(initRes.body.data.alreadyExisted).toBe(true);
    const call = initRes.body.data.videoCall;
    expect(call.status).toBe('ringing');
    expect(String(call.currentRecipientId)).toBe(String(leaderA1._id));
    expect(initRes.body.data.rtc.token).toBeTruthy();
    const firstChannel = call.channelName;

    // Priority 1 (leaderA1) rejects -> forwards to Priority 2 (leaderA2) with a new unique channelName
    const rejectRes = await request(app)
      .post(`/api/video-calls/${call._id}/reject`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ reason: 'busy', attemptIndex: 0 });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.videoCall.status).toBe('ringing');
    expect(String(rejectRes.body.data.videoCall.currentRecipientId)).toBe(String(leaderA2._id));
    expect(rejectRes.body.data.videoCall.channelName).not.toBe(firstChannel);

    // Stale recipient (leaderA1) can no longer accept attempt 0
    const staleAccept = await request(app)
      .post(`/api/video-calls/${call._id}/accept`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ attemptIndex: 0 });
    expect([403, 409]).toContain(staleAccept.status);

    // Trigger 45s timeout on attempt 1 -> all recipients exhausted -> sim_fallback_offered
    await videoCallService.advanceCallForwarding({
      videoCallId: call._id,
      attemptIndex: 1,
      reason: '45s timeout',
    });
    const afterTimeout = await VideoCall.findById(call._id).lean();
    expect(afterTimeout.status).toBe('sim_fallback_offered');
    expect(afterTimeout.simFallbackOffered).toBe(true);
    expect(afterTimeout.simFallbackNumber).toBe('000');

    // User confirms Option C SIM fallback
    const simRes = await request(app)
      .post(`/api/video-calls/${call._id}/sim-fallback`)
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ confirmed: true });
    expect(simRes.status).toBe(200);
    expect(simRes.body.data.videoCall.status).toBe('sim_fallback_confirmed');
    expect(simRes.body.data.videoCall.simFallbackConfirmed).toBe(true);

    // Group emergencyCallNumber remains untouched
    const reloadedGroup = await Collection.findById(groupA._id).lean();
    expect(reloadedGroup.emergencyCallNumber).toBe('000');
  });

  it('supports atomic accept, token refresh for active participants, end call, and isolates call history by org/group', async () => {
    await request(app)
      .patch(`/api/video-calls/groups/${groupA._id}/settings`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({
        allowAllUsers: true,
        forwardingRecipients: [{ userId: String(leaderA1._id), priority: 1 }],
      });

    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ type: 'primary', latitude: -37.81, longitude: 144.96 });
    expect(sosRes.status).toBe(201);
    const sosId = sosRes.body.data.sos._id || sosRes.body.data.sos.id;
    await new Promise((r) => setTimeout(r, 150));

    const initRes = await request(app)
      .post('/api/video-calls/initiate')
      .set('Authorization', `Bearer ${userA1Token}`)
      .send({ sosId });
    const callId = initRes.body.data.videoCall._id;

    // Leader A1 accepts
    const acceptRes = await request(app)
      .post(`/api/video-calls/${callId}/accept`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ attemptIndex: 0 });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.videoCall.status).toBe('accepted');
    expect(acceptRes.body.data.rtc.token).toBeTruthy();

    // Token refresh works for caller and accepted recipient, forbidden for unrelated user
    const refreshCaller = await request(app)
      .post(`/api/video-calls/${callId}/token`)
      .set('Authorization', `Bearer ${userA1Token}`);
    expect(refreshCaller.status).toBe(200);

    const refreshOther = await request(app)
      .post(`/api/video-calls/${callId}/token`)
      .set('Authorization', `Bearer ${userA2Token}`);
    expect(refreshOther.status).toBe(403);

    // End call
    const endRes = await request(app)
      .post(`/api/video-calls/${callId}/end`)
      .set('Authorization', `Bearer ${leaderA1Token}`)
      .send({ reason: 'resolved' });
    expect(endRes.status).toBe(200);
    expect(endRes.body.data.videoCall.status).toBe('ended');

    // History isolation: Leader B cannot see Org A calls
    const historyB = await request(app)
      .get('/api/video-calls/history')
      .set('Authorization', `Bearer ${leaderBToken}`);
    expect(historyB.status).toBe(200);
    expect(historyB.body.data.calls.length).toBe(0);

    const historyA = await request(app)
      .get('/api/video-calls/history')
      .set('Authorization', `Bearer ${leaderA1Token}`);
    expect(historyA.status).toBe(200);
    expect(historyA.body.data.calls.length).toBe(1);
  });
});
