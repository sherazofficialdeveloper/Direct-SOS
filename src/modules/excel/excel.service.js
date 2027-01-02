const mongoose = require('mongoose');
const Organization = require('../organizations/organization.model');
const { ORGANIZATION_STATUS } = require('../organizations/organization.model');
const Collection = require('../collections/collection.model');
const User = require('../users/user.model');
const Invitation = require('../invitations/invitation.model');
const { INVITATION_STATUS } = require('../invitations/invitation.model');
const invitationService = require('../invitations/invitation.service');
const auditService = require('../audit/audit.service');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const { COLLECTION_TYPES, USER_STATUS } = require('../../constants/sosConstants');
const { hashPassword } = require('../../utils/password');
const { resolveTenantScope, buildOrganizationFilter } = require('../../utils/tenantScope');
const { buildWorkbookBuffer, readXlsxRows } = require('./excel.util');

const EXCEL_ENTITIES = Object.freeze({
  UNIFIED: 'unified',
  ORGANIZATIONS: 'organizations',
  GROUPS: 'groups',
  PEOPLE_LEADERS: 'people_leaders',
  USERS: 'users',
});

const ENTITY_SCHEMAS = Object.freeze({
  [EXCEL_ENTITIES.ORGANIZATIONS]: {
    requiredHeaders: ['name', 'code'],
    columns: [
      { header: 'name', key: 'name', width: 28 },
      { header: 'code', key: 'code', width: 18 },
      { header: 'status', key: 'status', width: 14 },
      { header: 'timezone', key: 'timezone', width: 24 },
      { header: 'contactEmail', key: 'contactEmail', width: 28 },
      { header: 'contactPhone', key: 'contactPhone', width: 18 },
      { header: 'address', key: 'address', width: 32 },
    ],
    sampleRow: {
      name: 'Acme Safety Org',
      code: 'ACME',
      status: 'active',
      timezone: 'Australia/Melbourne',
      contactEmail: 'safety@acme.example',
      contactPhone: '+61400000000',
      address: '100 Collins St, Melbourne',
    },
  },
  [EXCEL_ENTITIES.GROUPS]: {
    requiredHeaders: ['name', 'type', 'emergencyCallNumber'],
    columns: [
      { header: 'name', key: 'name', width: 24 },
      { header: 'type', key: 'type', width: 16 },
      { header: 'emergencyCallNumber', key: 'emergencyCallNumber', width: 22 },
      { header: 'organizationCode', key: 'organizationCode', width: 20 },
      { header: 'isWelfareCheckGroup', key: 'isWelfareCheckGroup', width: 20 },
      { header: 'welfareReminderTime', key: 'welfareReminderTime', width: 20 },
      { header: 'welfareTimezone', key: 'welfareTimezone', width: 24 },
    ],
    sampleRow: {
      name: 'Melbourne Field Team',
      type: 'workers',
      emergencyCallNumber: '000',
      organizationCode: 'ACME',
      isWelfareCheckGroup: 'true',
      welfareReminderTime: '09:00',
      welfareTimezone: 'Australia/Melbourne',
    },
  },
  [EXCEL_ENTITIES.PEOPLE_LEADERS]: {
    requiredHeaders: ['email', 'fullName', 'mobileNumber'],
    columns: [
      { header: 'email', key: 'email', width: 30 },
      { header: 'fullName', key: 'fullName', width: 24 },
      { header: 'mobileNumber', key: 'mobileNumber', width: 18 },
      { header: 'suburb', key: 'suburb', width: 20 },
      { header: 'status', key: 'status', width: 14 },
      { header: 'organizationCode', key: 'organizationCode', width: 20 },
      { header: 'groupNames', key: 'groupNames', width: 30 },
      { header: 'password', key: 'password', width: 20 },
      { header: 'invitationStatus', key: 'invitationStatus', width: 18 },
    ],
    sampleRow: {
      email: '[SAMPLE]leader@acme.example',
      fullName: '[SAMPLE] Alex Leader',
      mobileNumber: '+61400111222',
      suburb: 'Geelong',
      status: 'active',
      organizationCode: 'SAMPLE_ACME',
      groupNames: 'Melbourne Field Team',
      password: '',
      invitationStatus: 'pending',
    },
  },
  [EXCEL_ENTITIES.USERS]: {
    requiredHeaders: ['email', 'fullName', 'mobileNumber'],
    columns: [
      { header: 'email', key: 'email', width: 30 },
      { header: 'fullName', key: 'fullName', width: 24 },
      { header: 'mobileNumber', key: 'mobileNumber', width: 18 },
      { header: 'suburb', key: 'suburb', width: 20 },
      { header: 'status', key: 'status', width: 14 },
      { header: 'organizationCode', key: 'organizationCode', width: 20 },
      { header: 'groupNames', key: 'groupNames', width: 30 },
      { header: 'password', key: 'password', width: 20 },
      { header: 'invitationStatus', key: 'invitationStatus', width: 18 },
    ],
    sampleRow: {
      email: '[SAMPLE]worker@acme.example',
      fullName: '[SAMPLE] Sam Worker',
      mobileNumber: '+61400333444',
      suburb: 'Geelong',
      status: 'active',
      organizationCode: 'SAMPLE_ACME',
      groupNames: 'Melbourne Field Team',
      password: '',
      invitationStatus: 'pending',
    },
  },
  [EXCEL_ENTITIES.UNIFIED]: {
    requiredHeaders: ['recordType'],
    columns: [
      { header: 'recordType', key: 'recordType', width: 16 },
      { header: 'organizationCode', key: 'organizationCode', width: 18 },
      { header: 'groupName', key: 'groupName', width: 24 },
      { header: 'groupType', key: 'groupType', width: 14 },
      { header: 'emergencyCallNumber', key: 'emergencyCallNumber', width: 20 },
      { header: 'fullName', key: 'fullName', width: 24 },
      { header: 'username', key: 'username', width: 20 },
      { header: 'email', key: 'email', width: 28 },
      { header: 'mobileNumber', key: 'mobileNumber', width: 18 },
      { header: 'suburb', key: 'suburb', width: 20 },
      { header: 'role', key: 'role', width: 16 },
      { header: 'status', key: 'status', width: 14 },
      { header: 'password', key: 'password', width: 20 },
      { header: 'isWelfareCheckGroup', key: 'isWelfareCheckGroup', width: 20 },
      { header: 'welfareReminderTime', key: 'welfareReminderTime', width: 20 },
      { header: 'welfareTimezone', key: 'welfareTimezone', width: 24 },
      { header: 'invitationStatus', key: 'invitationStatus', width: 18 },
    ],
    sampleRow: {
      recordType: 'user',
      organizationCode: 'SAMPLE_ACME',
      groupName: 'Melbourne Field Team',
      groupType: 'workers',
      emergencyCallNumber: '000',
      fullName: '[SAMPLE] Jordan User',
      username: 'sample.jordan.user',
      email: 'sample.user@acme.example',
      mobileNumber: '+61400333444',
      suburb: 'Geelong',
      role: 'user',
      status: 'active',
      password: '',
      isWelfareCheckGroup: 'false',
      welfareReminderTime: '',
      welfareTimezone: 'Australia/Melbourne',
      invitationStatus: 'pending',
    },
  },
});

function assertValidEntity(entity) {
  if (!Object.values(EXCEL_ENTITIES).includes(entity)) {
    throw ApiError.badRequest(`Unsupported Excel entity "${entity}"`);
  }
}

function getLeaderPermittedGroupIds(reqUser) {
  const ids = new Set();
  if (reqUser.collectionId) {
    ids.add(String(reqUser.collectionId._id || reqUser.collectionId));
  }
  if (Array.isArray(reqUser.groupMemberships)) {
    for (const m of reqUser.groupMemberships) {
      const cid = m?.collectionId?._id || m?.collectionId;
      if (cid) ids.add(String(cid));
    }
  }
  return Array.from(ids);
}

function assertExportPermission(entity, reqUser) {
  assertValidEntity(entity);
  if (reqUser.role === ROLES.ADMIN) return;
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (![EXCEL_ENTITIES.UNIFIED, EXCEL_ENTITIES.GROUPS, EXCEL_ENTITIES.USERS].includes(entity)) {
      throw ApiError.forbidden('People Leaders can only export Groups or Users within their authorized scope');
    }
    return;
  }
  throw ApiError.forbidden('Administrative Excel exports are restricted to Super Admin and People Leaders');
}

function assertImportPermission(entity, reqUser) {
  assertValidEntity(entity);
  if (reqUser.role === ROLES.ADMIN) return;
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    if (![EXCEL_ENTITIES.UNIFIED, EXCEL_ENTITIES.USERS].includes(entity)) {
      throw ApiError.forbidden('People Leaders can only import Users within their authorized organization and groups');
    }
    return;
  }
  throw ApiError.forbidden('Excel import is restricted to Super Admin and People Leaders');
}

function isValidIanaTimeZone(tz) {
  if (!tz) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: String(tz).trim() });
    return true;
  } catch {
    return false;
  }
}

async function generateTemplateBuffer(entity, reqUser) {
  assertValidEntity(entity);
  if (![ROLES.ADMIN, ROLES.PEOPLE_LEADER].includes(reqUser.role)) {
    throw ApiError.forbidden('Templates are restricted to Super Admin and People Leaders');
  }
  const schema = ENTITY_SCHEMAS[entity];
  const scopeOrgId = reqUser.role === ROLES.PEOPLE_LEADER ? reqUser.organizationId : null;
  const scopedOrgs = await Organization.find(
    scopeOrgId
      ? { _id: scopeOrgId }
      : { name: { $not: /^enforix$/i }, code: { $not: /^enforix$/i } }
  ).select('_id name code status timezone').sort({ name: 1 }).lean();
  const orgIds = scopedOrgs.map((o) => o._id);
  const orgCodeById = new Map(scopedOrgs.map((o) => [String(o._id), o.code]));
  const scopedGroups = orgIds.length
    ? await Collection.find({ organizationId: { $in: orgIds }, pendingDeletion: { $ne: true }, isDeleted: { $ne: true } })
        .select('name type organizationId emergencyCallNumber isWelfareCheckGroup welfareSchedule')
        .sort({ name: 1 })
        .lean()
    : [];

  const groupNamesList = Array.from(new Set(scopedGroups.map((g) => String(g.name || '').trim()).filter(Boolean)));
  const groupDropdownFormula = groupNamesList.length > 0 && groupNamesList.join(',').length <= 240
    ? `"${groupNamesList.join(',')}"`
    : null;

  const instructionsColumns = [
    { header: 'Step', key: 'step', width: 10 },
    { header: 'Field / Topic', key: 'topic', width: 28 },
    { header: 'Required / Optional', key: 'requirement', width: 20 },
    { header: 'Instructions & Format', key: 'instructions', width: 95 },
  ];
  const instructionsRows = [
    { step: '1', topic: 'Import Order', requirement: 'Required', instructions: 'In Unified imports, place group rows before people_leader and user rows so users can be linked to their groups in one workbook.' },
    { step: '2', topic: 'Remove Sample Rows', requirement: 'Required', instructions: 'Delete or replace all [SAMPLE] / SAMPLE_ACME / .example rows before importing. Sample rows are automatically skipped.' },
    { step: '3', topic: 'Required User Fields', requirement: 'Required', instructions: 'email, fullName, mobileNumber, and organizationCode (unless scoped) are required for user and people_leader rows.' },
    { step: '4', topic: 'Password vs Invitation', requirement: 'Optional', instructions: 'Super Admin may provide an initial password (>= 8 chars), which is immediately hashed with bcrypt. Leave password blank to send a secure 72h activation invitation email. Plaintext passwords are never stored or exported.' },
    { step: '5', topic: 'Suburb & Group Assignment', requirement: 'Optional', instructions: 'Use suburb for location context and groupName / groupNames (comma-separated for multiple groups) matching Organizations_Groups.' },
    { step: '6', topic: 'Mobile Numbers', requirement: 'Required', instructions: 'Use international format starting with + and country code, e.g. +61400111222.' },
    { step: '7', topic: 'Welfare Configuration', requirement: 'Optional', instructions: 'For groups, set isWelfareCheckGroup (true/false), welfareReminderTime (HH:mm), and welfareTimezone (IANA e.g. Australia/Melbourne).' },
  ];

  const orgGroupColumns = [
    { header: 'organizationName', key: 'organizationName', width: 28 },
    { header: 'organizationCode', key: 'organizationCode', width: 20 },
    { header: 'organizationStatus', key: 'organizationStatus', width: 18 },
    { header: 'groupName', key: 'groupName', width: 26 },
    { header: 'groupType', key: 'groupType', width: 16 },
    { header: 'emergencyCallNumber', key: 'emergencyCallNumber', width: 20 },
    { header: 'isWelfareCheckGroup', key: 'isWelfareCheckGroup', width: 20 },
  ];
  const orgGroupRows = scopedGroups.length > 0
    ? scopedGroups.map((g) => {
        const org = scopedOrgs.find((o) => String(o._id) === String(g.organizationId));
        return {
          organizationName: org?.name || '',
          organizationCode: orgCodeById.get(String(g.organizationId)) || '',
          organizationStatus: org?.status || 'active',
          groupName: g.name,
          groupType: g.type,
          emergencyCallNumber: g.emergencyCallNumber || '',
          isWelfareCheckGroup: g.isWelfareCheckGroup ? 'true' : 'false',
        };
      })
    : scopedOrgs.map((o) => ({
        organizationName: o.name,
        organizationCode: o.code,
        organizationStatus: o.status || 'active',
        groupName: '',
        groupType: '',
        emergencyCallNumber: '',
        isWelfareCheckGroup: '',
      }));

  const welfareColumns = [
    { header: 'scheduleType', key: 'scheduleType', width: 22 },
    { header: 'description', key: 'description', width: 52 },
    { header: 'exampleStart', key: 'exampleStart', width: 16 },
    { header: 'exampleEnd', key: 'exampleEnd', width: 16 },
    { header: 'exampleIntervalMin', key: 'exampleIntervalMin', width: 20 },
  ];
  const welfareRows = [
    { scheduleType: 'overnight', description: 'Overnight shift monitoring between start and end times', exampleStart: '18:00', exampleEnd: '06:00', exampleIntervalMin: '60' },
    { scheduleType: 'weekend', description: 'Weekend monitoring window', exampleStart: '08:00', exampleEnd: '18:00', exampleIntervalMin: '60' },
    { scheduleType: 'before8', description: 'Check-in / welfare cutoff at or before 20:00', exampleStart: '08:00', exampleEnd: '17:00', exampleIntervalMin: '30' },
    { scheduleType: 'weekdays_daytime', description: 'Monday–Friday daytime working hours', exampleStart: '09:00', exampleEnd: '17:00', exampleIntervalMin: '60' },
    { scheduleType: 'weekdays_afterhours', description: 'Monday–Friday after-hours lone worker window', exampleStart: '17:00', exampleEnd: '23:00', exampleIntervalMin: '45' },
    { scheduleType: 'weekends_24h', description: 'Continuous 24-hour weekend coverage', exampleStart: '00:00', exampleEnd: '23:59', exampleIntervalMin: '60' },
  ];

  const baseValidations = [
    { colKey: 'recordType', formulae: ['"organization,group,people_leader,user"'] },
    { colKey: 'groupType', formulae: ['"workers,family,personal,employees,other"'] },
    { colKey: 'role', formulae: ['"user,people leader"'] },
    { colKey: 'status', formulae: ['"active,inactive"'] },
    { colKey: 'isWelfareCheckGroup', formulae: ['"true,false"'] },
    ...(groupDropdownFormula ? [{ colKey: 'groupName', formulae: [groupDropdownFormula] }, { colKey: 'groupNames', formulae: [groupDropdownFormula] }] : []),
  ];

  if (entity === EXCEL_ENTITIES.UNIFIED) {
    const sampleRows = [
      {
        recordType: 'organization',
        organizationCode: 'SAMPLE_ACME',
        groupName: '[SAMPLE] Acme Safety Services',
        groupType: '',
        emergencyCallNumber: '',
        fullName: '',
        username: '',
        email: 'safety@acme.example',
        mobileNumber: '+61400000000',
        suburb: '',
        role: '',
        status: 'active',
        password: '',
        isWelfareCheckGroup: '',
        welfareReminderTime: '',
        welfareTimezone: 'Australia/Melbourne',
        invitationStatus: '',
      },
      {
        recordType: 'group',
        organizationCode: 'SAMPLE_ACME',
        groupName: '[SAMPLE] Melbourne Field Team',
        groupType: 'workers',
        emergencyCallNumber: '000',
        fullName: '',
        username: '',
        email: '',
        mobileNumber: '',
        suburb: '',
        role: '',
        status: 'active',
        password: '',
        isWelfareCheckGroup: 'true',
        welfareReminderTime: '09:00',
        welfareTimezone: 'Australia/Melbourne',
        invitationStatus: '',
      },
      {
        recordType: 'people_leader',
        organizationCode: 'SAMPLE_ACME',
        groupName: '[SAMPLE] Melbourne Field Team',
        groupType: '',
        emergencyCallNumber: '',
        fullName: '[SAMPLE] Alex Leader',
        username: 'sample.alex.leader',
        email: 'sample.leader@acme.example',
        mobileNumber: '+61400111222',
        suburb: 'Geelong',
        role: 'people leader',
        status: 'active',
        password: '',
        isWelfareCheckGroup: '',
        welfareReminderTime: '',
        welfareTimezone: '',
        invitationStatus: 'pending',
      },
      {
        recordType: 'user',
        organizationCode: 'SAMPLE_ACME',
        groupName: '[SAMPLE] Melbourne Field Team',
        groupType: '',
        emergencyCallNumber: '',
        fullName: '[SAMPLE] Jordan User',
        username: 'sample.jordan.user',
        email: 'sample.user@acme.example',
        mobileNumber: '+61400333444',
        suburb: 'Geelong',
        role: 'user',
        status: 'active',
        password: '',
        isWelfareCheckGroup: '',
        welfareReminderTime: '',
        welfareTimezone: '',
        invitationStatus: 'pending',
      },
    ];

    return buildWorkbookBuffer([
      {
        name: entity,
        columns: schema.columns,
        rows: sampleRows,
        validations: baseValidations,
      },
      {
        name: 'Instructions',
        columns: instructionsColumns,
        rows: instructionsRows,
        wrapText: true,
      },
      {
        name: 'Organizations_Groups',
        columns: orgGroupColumns,
        rows: orgGroupRows,
      },
      {
        name: 'Welfare',
        columns: welfareColumns,
        rows: welfareRows,
      },
    ]);
  }

  return buildWorkbookBuffer([
    {
      name: entity,
      columns: schema.columns,
      rows: [schema.sampleRow],
      validations: baseValidations,
    },
    {
      name: 'Instructions',
      columns: instructionsColumns,
      rows: instructionsRows,
      wrapText: true,
    },
    {
      name: 'Organizations_Groups',
      columns: orgGroupColumns,
      rows: orgGroupRows,
    },
  ]);
}

async function exportEntityWorkbook(entity, query = {}, reqUser) {
  assertExportPermission(entity, reqUser);
  const scope = resolveTenantScope(reqUser, query.organizationId);
  const orgFilter = buildOrganizationFilter(scope);

  if (entity === EXCEL_ENTITIES.ORGANIZATIONS) {
    const filter = scope ? { _id: scope } : {};
    const orgs = await Organization.find(filter).sort({ name: 1 }).lean();
    return buildWorkbookBuffer([
      {
        name: 'organizations',
        columns: ENTITY_SCHEMAS.organizations.columns,
        rows: orgs.map((org) => ({
          name: org.name,
          code: org.code,
          status: org.status,
          timezone: org.timezone || '',
          contactEmail: org.contactEmail || '',
          contactPhone: org.contactPhone || '',
          address: org.address || '',
        })),
      },
    ]);
  }

  const orgDocs = await Organization.find(scope ? { _id: scope } : { name: { $not: /^enforix$/i }, code: { $not: /^enforix$/i } }).lean();
  const orgCodeMap = new Map(orgDocs.map((o) => [String(o._id), o.code]));

  if (entity === EXCEL_ENTITIES.UNIFIED) {
    const groupFilter = { ...orgFilter, pendingDeletion: { $ne: true } };
    if (reqUser.role === ROLES.PEOPLE_LEADER) {
      groupFilter._id = { $in: getLeaderPermittedGroupIds(reqUser) };
    }
    const groups = await Collection.find(groupFilter).sort({ name: 1 }).lean();

    const userFilter = {
      ...orgFilter,
      role: { $in: [ROLES.USER, ROLES.PEOPLE_LEADER] },
      deletedAt: null,
      pendingDeletion: { $ne: true },
    };
    if (reqUser.role === ROLES.PEOPLE_LEADER) {
      const permitted = getLeaderPermittedGroupIds(reqUser);
      userFilter.role = ROLES.USER;
      userFilter.$or = [
        { collectionId: { $in: permitted } },
        { 'groupMemberships.collectionId': { $in: permitted } },
      ];
    }
    const users = await User.find(userFilter)
      .select('username email mobileNumber suburb organizationId collectionId groupMemberships role status')
      .populate('collectionId', 'name')
      .populate('groupMemberships.collectionId', 'name')
      .sort({ createdAt: -1 })
      .lean();

    const unifiedRows = [
      ...groups.map((g) => ({
        recordType: 'group',
        organizationCode: orgCodeMap.get(String(g.organizationId)) || '',
        groupName: g.name,
        groupType: g.type,
        emergencyCallNumber: g.emergencyCallNumber || '',
        fullName: '',
        username: '',
        email: '',
        mobileNumber: '',
        suburb: '',
        role: '',
        status: 'active',
        password: '',
        isWelfareCheckGroup: g.isWelfareCheckGroup ? 'true' : 'false',
        welfareReminderTime: g.welfareSchedule?.reminderTime || '',
        welfareTimezone: g.welfareSchedule?.timezone || '',
        invitationStatus: '',
      })),
      ...users.map((u) => {
        const names = new Set();
        if (u.collectionId?.name) names.add(u.collectionId.name);
        if (Array.isArray(u.groupMemberships)) {
          for (const m of u.groupMemberships) {
            if (m?.collectionId?.name) names.add(m.collectionId.name);
          }
        }
        return {
          recordType: u.role === ROLES.PEOPLE_LEADER ? 'people_leader' : 'user',
          organizationCode: orgCodeMap.get(String(u.organizationId)) || '',
          groupName: Array.from(names).join(', '),
          groupType: '',
          emergencyCallNumber: '',
          fullName: u.username || '',
          username: u.username || '',
          email: u.email || '',
          mobileNumber: u.mobileNumber || '',
          suburb: u.suburb || '',
          role: u.role,
          status: u.status || 'active',
          password: '',
          isWelfareCheckGroup: '',
          welfareReminderTime: '',
          welfareTimezone: '',
          invitationStatus: u.status === 'active' ? 'accepted' : 'pending',
        };
      }),
    ];

    return buildWorkbookBuffer([
      {
        name: 'unified',
        columns: ENTITY_SCHEMAS.unified.columns,
        rows: unifiedRows,
      },
    ]);
  }

  if (entity === EXCEL_ENTITIES.GROUPS) {
    const filter = { ...orgFilter, pendingDeletion: { $ne: true } };
    if (reqUser.role === ROLES.PEOPLE_LEADER) {
      const permitted = getLeaderPermittedGroupIds(reqUser);
      filter._id = { $in: permitted };
    }
    const groups = await Collection.find(filter).sort({ name: 1 }).lean();
    return buildWorkbookBuffer([
      {
        name: 'groups',
        columns: ENTITY_SCHEMAS.groups.columns,
        rows: groups.map((g) => ({
          name: g.name,
          type: g.type,
          emergencyCallNumber: g.emergencyCallNumber,
          organizationCode: orgCodeMap.get(String(g.organizationId)) || '',
          isWelfareCheckGroup: g.isWelfareCheckGroup ? 'true' : 'false',
          welfareReminderTime: g.welfareSchedule?.reminderTime || '',
          welfareTimezone: g.welfareSchedule?.timezone || '',
        })),
      },
    ]);
  }

  const targetRole = entity === EXCEL_ENTITIES.PEOPLE_LEADERS ? ROLES.PEOPLE_LEADER : ROLES.USER;
  const userFilter = {
    ...orgFilter,
    role: targetRole,
    deletedAt: null,
    pendingDeletion: { $ne: true },
  };
  if (reqUser.role === ROLES.PEOPLE_LEADER) {
    const permitted = getLeaderPermittedGroupIds(reqUser);
    userFilter.$or = [
      { collectionId: { $in: permitted } },
      { 'groupMemberships.collectionId': { $in: permitted } },
    ];
  }

  const users = await User.find(userFilter)
    .select('username email mobileNumber suburb organizationId collectionId groupMemberships role status')
    .populate('collectionId', 'name')
    .populate('groupMemberships.collectionId', 'name')
    .sort({ username: 1 })
    .lean();

  return buildWorkbookBuffer([
    {
      name: entity,
      columns: ENTITY_SCHEMAS[entity].columns,
      rows: users.map((u) => {
        const names = new Set();
        if (u.collectionId?.name) names.add(u.collectionId.name);
        if (Array.isArray(u.groupMemberships)) {
          for (const m of u.groupMemberships) {
            if (m?.collectionId?.name) names.add(m.collectionId.name);
          }
        }
        return {
          email: u.email || '',
          fullName: u.username || '',
          mobileNumber: u.mobileNumber || '',
          suburb: u.suburb || '',
          status: u.status || 'active',
          organizationCode: orgCodeMap.get(String(u.organizationId)) || '',
          groupNames: Array.from(names).join(', '),
          password: '',
          invitationStatus: u.status === 'active' ? 'accepted' : 'pending',
        };
      }),
    },
  ]);
}

async function evaluateImportRows(entity, fileBuffer, reqUser, options = {}) {
  assertImportPermission(entity, reqUser);
  const schema = ENTITY_SCHEMAS[entity];
  const { headers, rows } = await readXlsxRows(fileBuffer);

  const missingHeaders = schema.requiredHeaders.filter((reqCol) => !headers.includes(reqCol));
  if (missingHeaders.length > 0) {
    throw ApiError.badRequest(`Missing required Excel columns: ${missingHeaders.join(', ')}`);
  }

  if (rows.length === 0) {
    throw ApiError.badRequest('Excel workbook contains no data rows');
  }

  const orgs = await Organization.find({}).lean();
  const orgByCode = new Map(orgs.map((o) => [String(o.code || '').toUpperCase(), o]));
  const orgById = new Map(orgs.map((o) => [String(o._id), o]));

  const defaultOrg = options.organizationId
    ? orgById.get(String(options.organizationId))
    : reqUser.organizationId
      ? orgById.get(String(reqUser.organizationId))
      : null;

  const collections = await Collection.find({ pendingDeletion: { $ne: true } }).lean();
  const permittedLeaderGroupIds = reqUser.role === ROLES.PEOPLE_LEADER
    ? getLeaderPermittedGroupIds(reqUser)
    : null;

  const seenKeys = new Set();
  const pendingGroupsInFile = new Set();
  const evaluated = [];

  for (const { rowNumber, data } of rows) {
    const isSampleRow = Object.values(data || {}).some((val) => {
      const str = String(val || '');
      return /\[SAMPLE\]|^SAMPLE_/i.test(str) || /\.example$/i.test(str.trim());
    });
    if (isSampleRow) {
      evaluated.push({
        rowNumber,
        data,
        status: 'skipped',
        errors: ['Sample template row skipped automatically'],
        payload: null,
      });
      continue;
    }

    const errors = [];
    let resolvedPayload = null;
    let status = 'valid';

    if (entity === EXCEL_ENTITIES.UNIFIED) {
      const recordTypeRaw = String(data.recordType || '').trim().toLowerCase().replace(/\s+/g, '_');
      const orgCode = String(data.organizationCode || '').trim().toUpperCase();
      let targetOrg = orgCode ? orgByCode.get(orgCode) : defaultOrg;
      if (defaultOrg && orgCode && orgCode !== String(defaultOrg.code).toUpperCase()) {
        errors.push('Selected organization scope does not allow importing records into another organization');
      } else if (defaultOrg && !orgCode) {
        targetOrg = defaultOrg;
      }

      if (recordTypeRaw === 'organization') {
        if (targetOrg) {
          errors.push(`Organization "${targetOrg.name}" already exists`);
          status = 'skipped';
        } else {
          errors.push('Create new organizations manually first before importing records');
        }
        resolvedPayload = { recordType: 'organization' };
      } else if (recordTypeRaw === 'group') {
        if (reqUser.role === ROLES.PEOPLE_LEADER) {
          errors.push('People Leaders cannot import Groups');
        }
        const name = String(data.groupName || data.name || '').trim();
        const type = String(data.groupType || 'workers').trim();
        const emergencyCallNumber = String(data.emergencyCallNumber || '').trim();
        if (!name) errors.push('groupName is required');
        if (!Object.values(COLLECTION_TYPES).includes(type)) {
          errors.push(`groupType must be one of: ${Object.values(COLLECTION_TYPES).join(', ')}`);
        }
        if (!emergencyCallNumber) errors.push('emergencyCallNumber is required');
        if (!targetOrg) errors.push('Target organization not found (provide valid organizationCode)');

        const dedupeKey = targetOrg ? `group:${targetOrg._id}:${name.toLowerCase()}` : `group:${name.toLowerCase()}`;
        if (seenKeys.has(dedupeKey)) {
          errors.push(`Duplicate group "${name}" in uploaded file`);
          status = 'skipped';
        } else if (
          targetOrg
          && collections.some((c) => String(c.organizationId) === String(targetOrg._id) && c.name.toLowerCase() === name.toLowerCase())
        ) {
          errors.push(`Group "${name}" already exists in ${targetOrg.name}`);
          status = 'skipped';
        }
        seenKeys.add(dedupeKey);
        if (targetOrg && name && errors.length === 0) {
          pendingGroupsInFile.add(`${targetOrg._id}:${name.toLowerCase()}`);
        }
        resolvedPayload = {
          recordType: 'group',
          name,
          type,
          emergencyCallNumber,
          organizationId: targetOrg ? String(targetOrg._id) : null,
          isWelfareCheckGroup: String(data.isWelfareCheckGroup || '').toLowerCase() === 'true',
          welfareSchedule: {
            enabled: Boolean(data.welfareReminderTime),
            reminderTime: data.welfareReminderTime || '',
            timezone: data.welfareTimezone || targetOrg?.timezone || 'Australia/Melbourne',
          },
        };
      } else if (recordTypeRaw === 'user' || recordTypeRaw === 'people_leader') {
        const email = String(data.email || '').trim().toLowerCase();
        const fullName = String(data.fullName || data.username || '').trim();
        const mobileNumber = String(data.mobileNumber || '').trim();
        const intendedRole = recordTypeRaw === 'people_leader' || String(data.role || '').trim().toLowerCase() === 'people leader'
          ? ROLES.PEOPLE_LEADER
          : ROLES.USER;
        if (reqUser.role === ROLES.PEOPLE_LEADER && intendedRole !== ROLES.USER) {
          errors.push('People Leaders can only import User records');
        }
        if (!email || !email.includes('@')) errors.push('Valid email is required');
        if (!fullName) errors.push('fullName is required');
        if (!mobileNumber) errors.push('mobileNumber is required');
        if (!targetOrg) errors.push('Target organization not found (provide valid organizationCode)');

        const rawPassword = String(data.password || '').trim();
        const suburb = String(data.suburb || '').trim();
        const accountStatus = String(data.status || USER_STATUS.ACTIVE).trim().toLowerCase();
        if (![USER_STATUS.ACTIVE, USER_STATUS.INACTIVE].includes(accountStatus)) {
          errors.push('status must be active or inactive');
        }
        if (data.passwordHash) {
          errors.push('Do not import raw passwordHash values');
        }
        if (rawPassword) {
          if (reqUser.role !== ROLES.ADMIN) {
            errors.push('Only Super Admin can set an initial password directly; leave password blank to send an invitation');
          } else if (rawPassword.length < 8) {
            errors.push('Initial password must be at least 8 characters');
          }
        }

        const rawGroupNames = String(data.groupName || data.groupNames || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const resolvedGroupIds = [];
        const pendingGroupNames = [];
        if (targetOrg && rawGroupNames.length > 0) {
          for (const gName of rawGroupNames) {
            const match = collections.find(
              (c) => String(c.organizationId) === String(targetOrg._id) && c.name.toLowerCase() === gName.toLowerCase()
            );
            if (match) {
              if (permittedLeaderGroupIds && !permittedLeaderGroupIds.includes(String(match._id))) {
                errors.push(`You are not authorized to assign group "${gName}"`);
              }
              resolvedGroupIds.push(String(match._id));
            } else if (pendingGroupsInFile.has(`${targetOrg._id}:${gName.toLowerCase()}`)) {
              pendingGroupNames.push(gName);
            } else {
              errors.push(`Group "${gName}" does not exist in ${targetOrg.name}`);
            }
          }
        }
        if (email && seenKeys.has(`user:${email}`)) {
          errors.push(`Duplicate email "${email}" in uploaded file`);
          status = 'skipped';
        } else if (email) {
          const existingUser = await User.findOne({ email, deletedAt: null }).lean();
          if (existingUser) {
            errors.push(`User "${email}" already exists`);
            status = 'skipped';
          } else {
            const existingInv = await Invitation.findOne({
              email,
              status: INVITATION_STATUS.PENDING,
              expiresAt: { $gt: new Date() },
            }).lean();
            if (existingInv) {
              errors.push(`Pending invitation already exists for "${email}"`);
              status = 'skipped';
            }
          }
        }
        if (email) seenKeys.add(`user:${email}`);
        resolvedPayload = {
          recordType: recordTypeRaw,
          organizationId: targetOrg ? String(targetOrg._id) : null,
          email,
          fullName,
          username: String(data.username || '').trim(),
          mobileNumber,
          suburb,
          accountStatus,
          hasInitialPassword: Boolean(rawPassword),
          initialPasswordHash: rawPassword && errors.length === 0 ? await hashPassword(rawPassword) : null,
          intendedRole,
          groupIds: resolvedGroupIds,
          pendingGroupNames,
        };
      } else {
        errors.push(`Unsupported recordType "${data.recordType || ''}". Use group, user, or people_leader.`);
      }
    } else if (entity === EXCEL_ENTITIES.ORGANIZATIONS) {
      const name = String(data.name || '').trim();
      const code = String(data.code || '').trim().toUpperCase();
      const orgStatus = String(data.status || ORGANIZATION_STATUS.ACTIVE).trim().toLowerCase();
      const timezone = String(data.timezone || 'Australia/Melbourne').trim();

      if (!name) errors.push('Organization name is required');
      if (!code || !/^[A-Z0-9_-]{2,40}$/.test(code)) {
        errors.push('Organization code must be 2-40 alphanumeric/hyphen/underscore characters');
      }
      if (![ORGANIZATION_STATUS.ACTIVE, ORGANIZATION_STATUS.INACTIVE].includes(orgStatus)) {
        errors.push('Status must be active or inactive');
      }
      if (timezone && !isValidIanaTimeZone(timezone)) {
        errors.push(`Invalid IANA timezone "${timezone}"`);
      }
      if (code && seenKeys.has(code)) {
        errors.push(`Duplicate organization code "${code}" in uploaded file`);
        status = 'skipped';
      } else if (code && orgByCode.has(code)) {
        errors.push(`Organization code "${code}" already exists`);
        status = 'skipped';
      }
      if (code) seenKeys.add(code);

      resolvedPayload = {
        name,
        code,
        status: orgStatus,
        timezone,
        contactEmail: data.contactEmail || '',
        contactPhone: data.contactPhone || '',
        address: data.address || '',
      };
    } else if (entity === EXCEL_ENTITIES.GROUPS) {
      const name = String(data.name || '').trim();
      const type = String(data.type || '').trim();
      const emergencyCallNumber = String(data.emergencyCallNumber || '').trim();
      const orgCode = String(data.organizationCode || '').trim().toUpperCase();
      const targetOrg = orgCode ? orgByCode.get(orgCode) : defaultOrg;

      if (!name) errors.push('Group name is required');
      if (!Object.values(COLLECTION_TYPES).includes(type)) {
        errors.push(`Group type must be one of: ${Object.values(COLLECTION_TYPES).join(', ')}`);
      }
      if (!emergencyCallNumber) errors.push('emergencyCallNumber is required');
      if (!targetOrg) errors.push('Target organization not found (provide valid organizationCode)');

      const dedupeKey = targetOrg ? `${targetOrg._id}:${name.toLowerCase()}` : name.toLowerCase();
      if (seenKeys.has(dedupeKey)) {
        errors.push(`Duplicate group "${name}" in uploaded file`);
        status = 'skipped';
      } else if (
        targetOrg
        && collections.some((c) => String(c.organizationId) === String(targetOrg._id) && c.name.toLowerCase() === name.toLowerCase())
      ) {
        errors.push(`Group "${name}" already exists in ${targetOrg.name}`);
        status = 'skipped';
      }
      seenKeys.add(dedupeKey);

      resolvedPayload = {
        name,
        type,
        emergencyCallNumber,
        organizationId: targetOrg ? String(targetOrg._id) : null,
        isWelfareCheckGroup: String(data.isWelfareCheckGroup || '').toLowerCase() === 'true',
        welfareSchedule: {
          enabled: Boolean(data.welfareReminderTime),
          reminderTime: data.welfareReminderTime || '',
          timezone: data.welfareTimezone || targetOrg?.timezone || 'Australia/Melbourne',
        },
      };
    } else {
      const email = String(data.email || '').trim().toLowerCase();
      const fullName = String(data.fullName || '').trim();
      const mobileNumber = String(data.mobileNumber || '').trim();
      const orgCode = String(data.organizationCode || '').trim().toUpperCase();
      const intendedRole = entity === EXCEL_ENTITIES.PEOPLE_LEADERS ? ROLES.PEOPLE_LEADER : ROLES.USER;

      let targetOrg = orgCode ? orgByCode.get(orgCode) : defaultOrg;
      if (reqUser.role === ROLES.PEOPLE_LEADER) {
        if (orgCode && defaultOrg && orgCode !== String(defaultOrg.code).toUpperCase()) {
          errors.push('People Leaders cannot import users into another organization');
        }
        targetOrg = defaultOrg;
      }

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push('Valid email is required');
      }
      if (!fullName) errors.push('fullName is required');
      if (!mobileNumber) errors.push('mobileNumber is required');
      if (!targetOrg) errors.push('Target organization not found');

      const rawPassword = String(data.password || '').trim();
      const suburb = String(data.suburb || '').trim();
      const accountStatus = String(data.status || USER_STATUS.ACTIVE).trim().toLowerCase();
      if (![USER_STATUS.ACTIVE, USER_STATUS.INACTIVE].includes(accountStatus)) {
        errors.push('status must be active or inactive');
      }
      if (data.passwordHash) {
        errors.push('Plaintext passwords cannot be imported; invitations are used for account activation');
      }
      if (rawPassword) {
        if (reqUser.role !== ROLES.ADMIN) {
          errors.push('Only Super Admin can set an initial password directly; leave password blank to send an invitation');
        } else if (rawPassword.length < 8) {
          errors.push('Initial password must be at least 8 characters');
        }
      }

      if (email && seenKeys.has(email)) {
        errors.push(`Duplicate email "${email}" in uploaded file`);
        status = 'skipped';
      } else if (email) {
        const [existingUser, existingInvite] = await Promise.all([
          User.findOne({ email, deletedAt: null }).lean(),
          targetOrg
            ? Invitation.findOne({
                organizationId: targetOrg._id,
                email,
                status: INVITATION_STATUS.PENDING,
                expiresAt: { $gt: new Date() },
              }).lean()
            : null,
        ]);
        if (existingUser) {
          errors.push(`Account with email "${email}" already exists`);
          status = 'skipped';
        } else if (existingInvite) {
          errors.push(`Pending invitation for "${email}" already exists`);
          status = 'skipped';
        }
      }
      if (email) seenKeys.add(email);

      const groupNames = String(data.groupNames || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const groupIds = [];
      if (targetOrg && groupNames.length > 0) {
        for (const gName of groupNames) {
          const found = collections.find(
            (c) => String(c.organizationId) === String(targetOrg._id) && c.name.toLowerCase() === gName.toLowerCase()
          );
          if (!found) {
            errors.push(`Group "${gName}" not found in ${targetOrg.name}`);
          } else {
            if (permittedLeaderGroupIds && !permittedLeaderGroupIds.includes(String(found._id))) {
              errors.push(`Group "${gName}" is outside your People Leader authorization scope`);
            }
            groupIds.push(String(found._id));
          }
        }
      }

      resolvedPayload = {
        email,
        fullName,
        mobileNumber,
        suburb,
        accountStatus,
        hasInitialPassword: Boolean(rawPassword),
        initialPasswordHash: rawPassword && errors.length === 0 ? await hashPassword(rawPassword) : null,
        organizationId: targetOrg ? String(targetOrg._id) : null,
        intendedRole,
        groupIds,
      };
    }

    if (errors.length > 0 && status === 'valid') {
      status = 'failed';
    }

    const sanitizedRaw = { ...data };
    if (Object.prototype.hasOwnProperty.call(sanitizedRaw, 'password')) {
      sanitizedRaw.password = sanitizedRaw.password ? '[REDACTED]' : '';
    }

    evaluated.push({
      rowNumber,
      status,
      errors,
      raw: sanitizedRaw,
      payload: resolvedPayload,
    });
  }

  return {
    entity,
    totalRows: evaluated.length,
    validCount: evaluated.filter((r) => r.status === 'valid').length,
    skippedCount: evaluated.filter((r) => r.status === 'skipped').length,
    failedCount: evaluated.filter((r) => r.status === 'failed').length,
    rows: evaluated,
  };
}

function stripSensitivePayload(rows = []) {
  return rows.map((row) => {
    if (!row?.payload || typeof row.payload !== 'object') return row;
    const { initialPasswordHash: _hash, ...safePayload } = row.payload;
    return { ...row, payload: safePayload };
  });
}

async function createImportedUserOrInvitation(payload, reqUser, createdGroupsByOrgAndName) {
  const resolvedGroupIds = [...(payload.groupIds || [])];
  for (const gName of payload.pendingGroupNames || []) {
    const key = `${payload.organizationId}:${gName.toLowerCase()}`;
    const createdGroupId = createdGroupsByOrgAndName.get(key);
    if (createdGroupId && !resolvedGroupIds.includes(createdGroupId)) {
      resolvedGroupIds.push(createdGroupId);
    }
  }

  if (payload.hasInitialPassword && payload.initialPasswordHash) {
    if (reqUser.role !== ROLES.ADMIN) {
      throw ApiError.forbidden('Only Super Admin can create accounts with an initial password');
    }
    const baseUsername = String(payload.username || payload.fullName || payload.email.split('@')[0] || 'user').trim();
    const primaryGroupId = resolvedGroupIds[0] || null;
    const membershipRole = payload.intendedRole === ROLES.PEOPLE_LEADER ? 'people leader' : 'user';
    const createdUser = await User.create({
      username: baseUsername,
      email: payload.email,
      mobileNumber: payload.mobileNumber,
      suburb: payload.suburb || '',
      passwordHash: payload.initialPasswordHash,
      role: payload.intendedRole,
      organizationId: payload.organizationId,
      collectionId: primaryGroupId,
      groupMemberships: resolvedGroupIds.map((gid) => ({ collectionId: gid, role: membershipRole })),
      status: payload.accountStatus || USER_STATUS.ACTIVE,
    });
    return { id: String(createdUser._id), mode: 'password_created' };
  }

  const { invitation } = await invitationService.createInvitation(
    {
      email: payload.email,
      fullName: payload.fullName,
      mobileNumber: payload.mobileNumber,
      organizationId: payload.organizationId,
      intendedRole: payload.intendedRole,
      groupIds: resolvedGroupIds,
    },
    reqUser
  );
  return { id: invitation.id, mode: 'invitation_sent' };
}

async function previewImport(entity, fileBuffer, reqUser, options = {}) {
  const result = await evaluateImportRows(entity, fileBuffer, reqUser, options);
  return { ...result, rows: stripSensitivePayload(result.rows) };
}

async function commitImport(entity, fileBuffer, reqUser, options = {}) {
  const preview = await evaluateImportRows(entity, fileBuffer, reqUser, options);
  let createdCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  const createdGroupsByOrgAndName = new Map();
  const finalRows = [];
  for (const row of preview.rows) {
    if (row.status !== 'valid') {
      if (row.status === 'skipped') skippedCount += 1;
      else failedCount += 1;
      finalRows.push(row);
      continue;
    }

    try {
      if (entity === EXCEL_ENTITIES.UNIFIED) {
        if (row.payload?.recordType === 'group') {
          const { recordType: _rt, ...groupPayload } = row.payload;
          const created = await Collection.create(groupPayload);
          if (groupPayload.organizationId && groupPayload.name) {
            createdGroupsByOrgAndName.set(
              `${groupPayload.organizationId}:${groupPayload.name.toLowerCase()}`,
              String(created._id)
            );
          }
          createdCount += 1;
          finalRows.push({ ...row, status: 'created', createdId: String(created._id) });
        } else {
          const created = await createImportedUserOrInvitation(row.payload, reqUser, createdGroupsByOrgAndName);
          createdCount += 1;
          finalRows.push({ ...row, status: 'created', createdId: created.id, importMode: created.mode });
        }
      } else if (entity === EXCEL_ENTITIES.ORGANIZATIONS) {
        const created = await Organization.create({
          ...row.payload,
          createdBy: reqUser._id,
          updatedBy: reqUser._id,
        });
        createdCount += 1;
        finalRows.push({ ...row, status: 'created', createdId: String(created._id) });
      } else if (entity === EXCEL_ENTITIES.GROUPS) {
        const created = await Collection.create(row.payload);
        createdCount += 1;
        finalRows.push({ ...row, status: 'created', createdId: String(created._id) });
      } else {
        const created = await createImportedUserOrInvitation(row.payload, reqUser, createdGroupsByOrgAndName);
        createdCount += 1;
        finalRows.push({ ...row, status: 'created', createdId: created.id, importMode: created.mode });
      }
    } catch (err) {
      failedCount += 1;
      finalRows.push({
        ...row,
        status: 'failed',
        errors: [...row.errors, err.message || 'Row import failed'],
      });
    }
  }

  await auditService.recordAuditEvent({
    actorId: reqUser._id,
    actorRole: reqUser.role,
    organizationId: reqUser.organizationId || (options.organizationId && mongoose.Types.ObjectId.isValid(options.organizationId) ? options.organizationId : null),
    action: 'excel.import.commit',
    targetResource: 'ExcelImport',
    targetId: null,
    outcome: failedCount === 0 ? 'success' : 'failure',
    metadata: {
      entity,
      totalRows: preview.totalRows,
      createdCount,
      skippedCount,
      failedCount,
    },
  });

  return {
    entity,
    totalRows: preview.totalRows,
    createdCount,
    skippedCount,
    failedCount,
    rows: stripSensitivePayload(finalRows),
  };
}

module.exports = {
  EXCEL_ENTITIES,
  generateTemplateBuffer,
  exportEntityWorkbook,
  previewImport,
  commitImport,
};

