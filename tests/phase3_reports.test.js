const request = require('supertest');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../src/app');
const User = require('../src/modules/users/user.model');
const Collection = require('../src/modules/collections/collection.model');
const Sos = require('../src/modules/sos/sos.model');
const { ROLES } = require('../src/constants/roles');
const { COLLECTION_TYPES, USER_STATUS, SOS_STATUS, SOS_TYPES } = require('../src/constants/sosConstants');
const { buildCsvBuffer } = require('../src/modules/reports/report.service');

describe('Phase 3: Centralized Reporting System', () => {
  let mongoServer;
  let colA;
  let colB;
  let adminToken;
  let leaderToken;
  let userAToken;
  let userA;
  let userB;
  let sosOld;
  let sosMid;
  let sosToday;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Collection.deleteMany({}),
      Sos.deleteMany({}),
    ]);

    colA = await Collection.create({
      name: 'Group A',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000010',
    });
    colB = await Collection.create({
      name: 'Group B',
      type: COLLECTION_TYPES.EMPLOYEES,
      emergencyCallNumber: '+61400000011',
    });

    const passwordHash = await bcrypt.hash('StrongPass123!', 10);

    await User.create({
      username: 'repadmin',
      email: 'repadmin@example.com',
      mobileNumber: '+61400000012',
      passwordHash,
      role: ROLES.ADMIN,
      status: USER_STATUS.ACTIVE,
    });
    await User.create({
      username: 'repleader',
      email: 'repleader@example.com',
      mobileNumber: '+61400000013',
      passwordHash,
      role: ROLES.PEOPLE_LEADER,
      status: USER_STATUS.ACTIVE,
      collectionId: colA._id,
    });
    userA = await User.create({
      username: 'repusera',
      email: 'repusera@example.com',
      mobileNumber: '+61400000014',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: colA._id,
    });
    userB = await User.create({
      username: 'repuserb',
      email: 'repuserb@example.com',
      mobileNumber: '+61400000015',
      passwordHash,
      role: ROLES.USER,
      status: USER_STATUS.ACTIVE,
      collectionId: colB._id,
    });

    const today = new Date();
    const midDate = new Date('2025-06-15T12:00:00.000Z');
    const oldDate = new Date('2025-01-10T12:00:00.000Z');

    sosOld = await Sos.create({
      userId: userA._id,
      collectionId: colA._id,
      status: SOS_STATUS.ACTIVE,
      incidentType: SOS_TYPES.PRIMARY,
      emergencyMessage: 'Old SOS',
      emergencyToken: 'tok-old-1',
      createdAt: oldDate,
    });
    sosMid = await Sos.create({
      userId: userA._id,
      collectionId: colA._id,
      status: SOS_STATUS.ACTIVE,
      incidentType: SOS_TYPES.PRIMARY,
      emergencyMessage: 'Mid SOS',
      emergencyToken: 'tok-mid-1',
      createdAt: midDate,
    });
    sosToday = await Sos.create({
      userId: userB._id,
      collectionId: colB._id,
      status: SOS_STATUS.ACTIVE,
      incidentType: SOS_TYPES.PRIMARY,
      emergencyMessage: 'Today SOS',
      emergencyToken: 'tok-today-1',
      createdAt: today,
    });

    adminToken = (await request(app).post('/api/auth/login').send({
      identifier: 'repadmin@example.com', password: 'StrongPass123!', role: ROLES.ADMIN,
    })).body.data.token;
    leaderToken = (await request(app).post('/api/auth/login').send({
      identifier: 'repleader@example.com', password: 'StrongPass123!', role: ROLES.PEOPLE_LEADER,
    })).body.data.token;
    userAToken = (await request(app).post('/api/auth/login').send({
      identifier: 'repusera@example.com', password: 'StrongPass123!', role: ROLES.USER,
    })).body.data.token;
  });

  test('supports all 5 date filter cases and combined selected IDs', async () => {
    // 1. Empty + Empty => all 3
    const allRes = await request(app)
      .get('/api/reports?category=primary_sos')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(allRes.status).toBe(200);
    expect(allRes.body.data.records).toHaveLength(3);

    // 2. From + Empty => from 2025-06-01 through current date (sosMid + sosToday)
    const fromOnly = await request(app)
      .get('/api/reports?category=primary_sos&fromDate=2025-06-01')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fromOnly.status).toBe(200);
    expect(fromOnly.body.data.records).toHaveLength(2);

    // 3. Empty + To => all history through 2025-02-01 (sosOld)
    const toOnly = await request(app)
      .get('/api/reports?category=primary_sos&toDate=2025-02-01')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(toOnly.status).toBe(200);
    expect(toOnly.body.data.records).toHaveLength(1);
    expect(toOnly.body.data.records[0].id).toBe(String(sosOld._id));

    // 4. From + To inclusive
    const rangeRes = await request(app)
      .get('/api/reports?category=primary_sos&fromDate=2025-01-01&toDate=2025-07-01')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(rangeRes.status).toBe(200);
    expect(rangeRes.body.data.records).toHaveLength(2);

    // 5. Same date + Same date => that date only
    const sameRes = await request(app)
      .get('/api/reports?category=primary_sos&fromDate=2025-06-15&toDate=2025-06-15')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sameRes.status).toBe(200);
    expect(sameRes.body.data.records).toHaveLength(1);
    expect(sameRes.body.data.records[0].id).toBe(String(sosMid._id));

    // Combined selected IDs
    const selectedRes = await request(app)
      .get(`/api/reports?category=primary_sos&ids=${sosOld._id},${sosToday._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(selectedRes.status).toBe(200);
    expect(selectedRes.body.data.records).toHaveLength(2);
  });

  test('enforces RBAC and exports CSV/Excel and PDF', async () => {
    // User only sees own SOS
    const userRes = await request(app)
      .get('/api/reports?category=primary_sos')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(userRes.status).toBe(200);
    expect(userRes.body.data.records).toHaveLength(2);

    // User cannot access users or devices reports
    const userForbidden = await request(app)
      .get('/api/reports?category=users')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(userForbidden.status).toBe(403);

    // People Leader sees organisation-wide primary SOS records (Group A + Group B = 3 records)
    const leaderRes = await request(app)
      .get('/api/reports?category=primary_sos')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(leaderRes.status).toBe(200);
    expect(leaderRes.body.data.records).toHaveLength(3);

    // People Leader cannot access devices report
    const leaderDevices = await request(app)
      .get('/api/reports?category=devices')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(leaderDevices.status).toBe(403);

    // CSV export
    const csvRes = await request(app)
      .get('/api/reports/export?category=primary_sos&format=csv')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');

    // Genuine Excel (.xlsx) export
    const xlsxRes = await request(app)
      .get('/api/reports/export?category=primary_sos&format=excel')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers['content-type']).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

    // PDF export
    const pdfRes = await request(app)
      .get('/api/reports/export?category=primary_sos&format=pdf')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(pdfRes.body.toString('utf8')).toContain('%PDF-1.4');
  });

  test('CSV exports neutralize formula prefixes while preserving ordinary values', () => {
    const csv = buildCsvBuffer({
      records: [{
        equals: '=1+1',
        plus: '+SUM(A1)',
        minus: '-1+2',
        at: '@SUM(A1)',
        whitespace: ' \t=2+2',
        control: '\u0000=3+3',
        ordinary: 'Safe value',
        numeric: -42,
      }],
    }).toString('utf8');

    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'+SUM(A1)");
    expect(csv).toContain("'-1+2");
    expect(csv).toContain("'@SUM(A1)");
    expect(csv).toContain("' \t=2+2");
    expect(csv).toContain("'\u0000=3+3");
    expect(csv).toContain('Safe value');
    expect(csv).toContain('-42');
  });

  test('Supports organizations report category with Super Admin access, filters, exports, and blocks non-admin roles', async () => {
    const orgReportRes = await request(app)
      .get('/api/reports?category=organizations')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(orgReportRes.status).toBe(200);
    expect(orgReportRes.body.data.reportMeta.category).toBe('organizations');
    expect(Array.isArray(orgReportRes.body.data.records)).toBe(true);

    const orgFilteredRes = await request(app)
      .get('/api/reports?category=organizations&fromDate=2020-01-01&toDate=2030-12-31')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(orgFilteredRes.status).toBe(200);

    const orgCsvRes = await request(app)
      .get('/api/reports/export?category=organizations&format=csv')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(orgCsvRes.status).toBe(200);
    expect(orgCsvRes.headers['content-type']).toContain('text/csv');

    const leaderForbidden = await request(app)
      .get('/api/reports?category=organizations')
      .set('Authorization', `Bearer ${leaderToken}`);
    expect(leaderForbidden.status).toBe(403);

    const userForbidden = await request(app)
      .get('/api/reports?category=organizations')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(userForbidden.status).toBe(403);
  });
});

