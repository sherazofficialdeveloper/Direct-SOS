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
const { COLLECTION_TYPES } = require('../../constants/sosConstants');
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
      { header: 'organizationCode', key: 'organizationCode', width: 20 },
      { header: 'groupNames', key: 'groupNames', width: 30 },
    ],
    sampleRow: {
      email: 'leader@acme.example',
      fullName: 'Alex Leader',
      mobileNumber: '+61400111222',
      organizationCode: 'ACME',
      groupNames: 'Melbourne Field Team',
    },
  },
  [EXCEL_ENTITIES.USERS]: {
    requiredHeaders: ['email', 'fullName', 'mobileNumber'],
    columns: [
      { header: 'email', key: 'email', width: 30 },
      { header: 'fullName', key: 'fullName', width: 24 },
      { header: 'mobileNumber', key: 'mobileNumber', width: 18 },
      { header: 'organizationCode', key: 'organizationCode', width: 20 },
      { header: 'groupNames', key: 'groupNames', width: 30 },
    ],
    sampleRow: {
      email: 'worker@acme.example',
      fullName: 'Sam Worker',
      mobileNumber: '+61400333444',
      organizationCode: 'ACME',
      groupNames: 'Melbourne Field Team',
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
      { header: 'role', key: 'role', width: 16 },
      { header: 'isWelfareCheckGroup', key: 'isWelfareCheckGroup', width: 20 },
      { header: 'welfareReminderTime', key: 'welfareReminderTime', width: 20 },
      { header: 'welfareTimezone', key: 'welfareTimezone', width: 24 },
    ],
    sampleRow: {
      recordType: 'user',
      organizationCode: 'ACME',
      groupName: 'Melbourne Field Team',
      groupType: 'workers',
      emergencyCallNumber: '000',
      fullName: 'Jordan User',
      username: 'jordan.user',
      email: 'user@acme.example',
      mobileNumber: '+61400333444',
      role: 'user',
      isWelfareCheckGroup: 'false',
      welfareReminderTime: '',
      welfareTimezone: 'Australia/Melbourne',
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
        role: '',
        isWelfareCheckGroup: '',
        welfareReminderTime: '',
        welfareTimezone: 'Australia/Melbourne',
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
        role: '',
        isWelfareCheckGroup: 'true',
        welfareReminderTime: '09:00',
        welfareTimezone: 'Australia/Melbourne',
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
        role: 'people leader',
        isWelfareCheckGroup: '',
        welfareReminderTime: '',
        welfareTimezone: '',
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
        role: 'user',
        isWelfareCheckGroup: '',
        welfareReminderTime: '',
        welfareTimezone: '',
      },
    ];

    const instructionsColumns = [
      { header: 'Step', key: 'step', width: 10 },
      { header: 'Topic', key: 'topic', width: 26 },
      { header: 'Instructions', key: 'instructions', width: 95 },
    ];
    const instructionsRows = [
      { step: '1', topic: 'Import Sequence', instructions: 'Fill rows in order: 1) organization (create organization first if needed), 2) group, 3) people_leader, 4) user.' },
      { step: '2', topic: 'Remove Sample Rows', instructions: 'Delete or replace all [SAMPLE] / SAMPLE_ACME / .example rows before importing. Sample rows are automatically skipped.' },
      { step: '3', topic: 'Required Columns', instructions: 'recordType is required (group, people_leader, user). Groups require groupName and emergencyCallNumber. People Leaders and Users require fullName, username, email, and mobileNumber.' },
      { step: '4', topic: 'Mobile Numbers', instructions: 'Always use international format starting with + and country code, e.g. +61400111222.' },
      { step: '5', topic: 'Linking Records', instructions: 'Match organizationCode and groupName exactly across rows so People Leaders and Users are linked to the right group and organization.' },
    ];

    return buildWorkbookBuffer([
      {
        name: entity,
        columns: schema.columns,
        rows: sampleRows,
      },
      {
        name: 'Instructions',
        columns: instructionsColumns,
        rows: instructionsRows,
      },
    ]);
  }

  return buildWorkbookBuffer([
    {
      name: entity,
      columns: schema.columns,
      rows: [schema.sampleRow],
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
      .select('username email mobileNumber organizationId collectionId groupMemberships role status')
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
        role: '',
        isWelfareCheckGroup: g.isWelfareCheckGroup ? 'true' : 'false',
        welfareReminderTime: g.welfareSchedule?.reminderTime || '',
        welfareTimezone: g.welfareSchedule?.timezone || '',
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
          role: u.role,
          isWelfareCheckGroup: '',
          welfareReminderTime: '',
          welfareTimezone: '',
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
    .select('username email mobileNumber organizationId collectionId groupMemberships role status')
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
          organizationCode: orgCodeMap.get(String(u.organizationId)) || '',
          groupNames: Array.from(names).join(', '),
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

        const rawGroupNames = String(data.groupName || data.groupNames || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const resolvedGroupIds = [];
        if (targetOrg && rawGroupNames.length > 0) {
          for (const gName of rawGroupNames) {
            const match = collections.find(
              (c) => String(c.organizationId) === String(targetOrg._id) && c.name.toLowerCase() === gName.toLowerCase()
            );
            if (!match) {
              errors.push(`Group "${gName}" does not exist in ${targetOrg.name}`);
            } else {
              if (permittedLeaderGroupIds && !permittedLeaderGroupIds.includes(String(match._id))) {
                errors.push(`You are not authorized to assign group "${gName}"`);
              }
              resolvedGroupIds.push(String(match._id));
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
          mobileNumber,
          intendedRole,
          groupIds: resolvedGroupIds,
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

      if (data.password || data.passwordHash) {
        errors.push('Plaintext passwords cannot be imported; invitations are used for account activation');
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
        organizationId: targetOrg ? String(targetOrg._id) : null,
        intendedRole,
        groupIds,
      };
    }

    if (errors.length > 0 && status === 'valid') {
      status = 'failed';
    }

    evaluated.push({
      rowNumber,
      status,
      errors,
      raw: data,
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

async function previewImport(entity, fileBuffer, reqUser, options = {}) {
  return evaluateImportRows(entity, fileBuffer, reqUser, options);
}

async function commitImport(entity, fileBuffer, reqUser, options = {}) {
  const preview = await evaluateImportRows(entity, fileBuffer, reqUser, options);
  let createdCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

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
          createdCount += 1;
          finalRows.push({ ...row, status: 'created', createdId: String(created._id) });
        } else {
          const { recordType: _rt, ...invitePayload } = row.payload;
          const { invitation } = await invitationService.createInvitation(invitePayload, reqUser);
          createdCount += 1;
          finalRows.push({ ...row, status: 'created', createdId: invitation.id });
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
        const { invitation } = await invitationService.createInvitation(row.payload, reqUser);
        createdCount += 1;
        finalRows.push({ ...row, status: 'created', createdId: invitation.id });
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
    rows: finalRows,
  };
}

module.exports = {
  EXCEL_ENTITIES,
  generateTemplateBuffer,
  exportEntityWorkbook,
  previewImport,
  commitImport,
};

