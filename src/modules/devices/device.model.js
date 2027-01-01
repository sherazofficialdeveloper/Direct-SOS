const mongoose = require('mongoose');

const { Schema } = mongoose;

const DEVICE_STATUS = Object.freeze({
  ACTIVE: 'active',
  BLOCKED: 'blocked',
});

const deviceAssociationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    userName: { type: String, trim: true, default: '' },
    userEmail: { type: String, trim: true, lowercase: true, default: '' },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    firstLoginAt: { type: Date, default: Date.now },
    lastLoginAt: { type: Date, default: Date.now },
    lastLogoutAt: { type: Date, default: null },
    loginCount: { type: Number, default: 1 },
    stayConfirmed: { type: Boolean, default: false },
    status: {
      type: String,
      enum: Object.values(DEVICE_STATUS),
      default: DEVICE_STATUS.ACTIVE,
    },
    blockedAt: { type: Date, default: null },
    blockedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    blockReason: { type: String, trim: true, default: '' },
    sessionRevokedBefore: { type: Date, default: null },
    reactivatedAt: { type: Date, default: null },
    reactivatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { _id: false }
);

const deviceSchema = new Schema(
  {
    deviceId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      maxlength: 160,
    },
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    model: { type: String, trim: true, default: '' },
    manufacturer: { type: String, trim: true, default: '' },
    deviceName: { type: String, trim: true, default: '' },
    osVersion: { type: String, trim: true, default: '' },
    appVersion: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: Object.values(DEVICE_STATUS),
      default: DEVICE_STATUS.ACTIVE,
      required: true,
    },
    blockedAt: { type: Date, default: null },
    blockedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    blockReason: { type: String, trim: true, default: '' },
    sessionRevokedBefore: { type: Date, default: null },
    reactivatedAt: { type: Date, default: null },
    reactivatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lastLoginAt: { type: Date, default: Date.now },
    lastActivityAt: { type: Date, default: Date.now },
    lastLogoutAt: { type: Date, default: null },
    lastUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lastUserName: { type: String, trim: true, default: '' },
    lastUserEmail: { type: String, trim: true, lowercase: true, default: '' },
    associatedUsers: {
      type: [deviceAssociationSchema],
      default: [],
    },
    pendingDeletion: {
      type: Boolean,
      default: false,
    },
    legalHold: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(doc, ret) {
        ret.id = ret._id.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

deviceSchema.index({ status: 1, lastLoginAt: -1 });
deviceSchema.index({ organizationId: 1, lastLoginAt: -1 });
deviceSchema.index({ lastUserId: 1 });

const Device = mongoose.model('Device', deviceSchema);

module.exports = Device;
module.exports.DEVICE_STATUS = DEVICE_STATUS;

