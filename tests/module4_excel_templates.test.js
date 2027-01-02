const request = require('supertest');
const ExcelJS = require('exceljs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../src/app');
const Organization = require('../src/modules/organizations/organization.model');
const Collection = require('../src/modules/collections/collection.model');
const User = require('../src/modules/users/user.model');
const Invitation = require('../src/modules/invitations/invitation.model');
const emailProvider = require('../src/services/email/email.provider');
const { hashPassword, comparePassword } = require('../src/utils/password');
const { generateToken } = require('../src/utils/jwt');

jest.setTimeout(60000);

describe('Module 4: Professional Excel Import/Export Templates & Password/Invitation Workflow', () => {
  let mongoServer;
  let orgA;
  let groupA;
  let adminToken;
  let leaderToken;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  beforeEach(async () => {
    const cols = await mongoose.connection.db.collections();
    for (const c of cols) {
      // eslint-disable-next-line no-await-in-loop
      await c.deleteMany({});
    }
    jest.restoreAllMocks();
    jest.spyOn(emailProvider, 'send').mockResolvedValue({ status: 'sent', providerMessageId: 'msg-mod4' });

    orgA = await Organization.create({ name: 'Org Alpha', code: 'ALPHA', status: 'active' });
    groupA = await Collection.create({
      type: 'workers',
      name: 'Alpha Field',
      organizationId: orgA._id,
      emergencyCallNumber: '000',
    });

    const passwordHash = await hashPassword('AdminPass123!');
    const admin = await User.create({
      username: 'mod4admin',
      email: 'mod4admin@dotsos.test',
      mobileNumber: '0400600001',
      passwordHash,
      role: 'admin',
      status: 'active',
    });
    const leader = await User.create({
      username: 'mod4leader',
      email: 'mod4leader@dotsos.test',
      mobileNumber: '0400600002',
      passwordHash,
      role: 'people leader',
      organizationId: orgA._id,
      collectionId: groupA._id,
      groupMemberships: [{ collectionId: groupA._id, role: 'people leader' }],
      status: 'active',
    });

    adminToken = generateToken({ sub: admin._id.toString(), role: admin.role });
    leaderToken = generateToken({ sub: leader._id.toString(), role: leader.role });
  });

  it('generates a multi-sheet .xlsx unified template with frozen headers, autoFilter, dropdowns, and accepts round-trip import', async () => {
    const tplRes = await request(app)
      .get('/api/excel/templates/unified')
      .set('Authorization', `Bearer ${adminToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(tplRes.status).toBe(200);
    expect(tplRes.headers['content-type']).toContain('spreadsheetml.sheet');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(tplRes.body);
    const sheetNames = wb.worksheets.map((s) => s.name);
    expect(sheetNames).toEqual(['unified', 'Instructions', 'Organizations_Groups', 'Welfare']);

    const mainSheet = wb.getWorksheet('unified');
    expect(mainSheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(mainSheet.autoFilter).toBeTruthy();

    // Add a new group + password-created user + invitation-created user to the downloaded template
    const headers = mainSheet.getRow(1).values.slice(1).map((h) => String(h || '').trim());
    const addByHeader = (obj) => {
      mainSheet.addRow(headers.map((h) => (Object.prototype.hasOwnProperty.call(obj, h) ? obj[h] : '')));
    };
    addByHeader({
      recordType: 'group',
      organizationCode: 'ALPHA',
      groupName: 'New Rescue Unit',
      groupType: 'workers',
      emergencyCallNumber: '000',
      isWelfareCheckGroup: 'true',
      welfareReminderTime: '09:00',
      welfareTimezone: 'Australia/Melbourne',
    });
    addByHeader({
      recordType: 'user',
      organizationCode: 'ALPHA',
      groupName: 'New Rescue Unit',
      fullName: 'Pwd User',
      username: 'pwd.user',
      email: 'pwd.user@dotsos.test',
      mobileNumber: '+61400600010',
      suburb: 'Geelong',
      role: 'user',
      status: 'active',
      password: 'SecureInitPass123!',
    });
    addByHeader({
      recordType: 'user',
      organizationCode: 'ALPHA',
      groupName: 'Alpha Field',
      fullName: 'Invite User',
      username: 'invite.user',
      email: 'invite.user@dotsos.test',
      mobileNumber: '+61400600011',
      suburb: 'Torquay',
      role: 'user',
      status: 'active',
      password: '',
    });

    const uploadBuf = Buffer.from(await wb.xlsx.writeBuffer());
    const commitRes = await request(app)
      .post('/api/excel/import/unified/commit')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', uploadBuf, {
        filename: 'unified-import.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });

    expect(commitRes.status).toBe(200);
    expect(commitRes.body.data.createdCount).toBe(3);
    expect(commitRes.body.data.failedCount).toBe(0);
    // Plaintext password must never be echoed back
    const serialized = JSON.stringify(commitRes.body.data);
    expect(serialized).not.toContain('SecureInitPass123!');

    const createdGroup = await Collection.findOne({ organizationId: orgA._id, name: 'New Rescue Unit' });
    expect(createdGroup).toBeTruthy();

    const pwdUser = await User.findOne({ email: 'pwd.user@dotsos.test' }).select('+passwordHash');
    expect(pwdUser).toBeTruthy();
    expect(pwdUser.suburb).toBe('Geelong');
    expect(String(pwdUser.collectionId)).toBe(String(createdGroup._id));
    expect(await comparePassword('SecureInitPass123!', pwdUser.passwordHash)).toBe(true);

    const inviteRecord = await Invitation.findOne({ email: 'invite.user@dotsos.test', status: 'pending' });
    expect(inviteRecord).toBeTruthy();

    // Export must never include password hashes or plaintext passwords
    const exportRes = await request(app)
      .get(`/api/excel/export/users?organizationId=${orgA._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(exportRes.status).toBe(200);
    const exportWb = new ExcelJS.Workbook();
    await exportWb.xlsx.load(exportRes.body);
    const exportSheet = exportWb.getWorksheet('users');
    const pwdColIdx = exportSheet.getRow(1).values.indexOf('password');
    exportSheet.eachRow((row, idx) => {
      if (idx > 1 && pwdColIdx > 0) {
        expect(row.getCell(pwdColIdx).value || '').toBe('');
      }
    });
  });

  it('blocks People Leaders from setting initial passwords directly in Excel import', async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('users');
    sheet.columns = [
      { header: 'email', key: 'email' },
      { header: 'fullName', key: 'fullName' },
      { header: 'mobileNumber', key: 'mobileNumber' },
      { header: 'organizationCode', key: 'organizationCode' },
      { header: 'groupNames', key: 'groupNames' },
      { header: 'password', key: 'password' },
    ];
    sheet.addRow({
      email: 'leader.pwd@dotsos.test',
      fullName: 'Leader Attempt',
      mobileNumber: '+61400600020',
      organizationCode: 'ALPHA',
      groupNames: 'Alpha Field',
      password: 'Password123!',
    });

    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const res = await request(app)
      .post('/api/excel/import/users/preview')
      .set('Authorization', `Bearer ${leaderToken}`)
      .attach('file', buf, {
        filename: 'leader-pwd.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });

    expect(res.status).toBe(200);
    expect(res.body.data.failedCount).toBe(1);
    expect(res.body.data.rows[0].errors.join(' ')).toContain('Only Super Admin');
  });
});
