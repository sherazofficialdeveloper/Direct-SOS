const mongoose = require('mongoose');

const { Schema } = mongoose;

const DEVICE_EVENT_TYPES = Object.freeze({
  LOGIN: 'login',
  CROSS_ACCOUNT_LOGIN: 'cross_account_login',
  BLOCKED_LOGIN_ATTEMPT: 'blocked_login_attempt',
  DEVICE_BLOCKED: 'device_blocked',
  DEVICE_REACTIVATED: 'device_reactivated',
  DEVICE_STAY_CONFIRMED: 'device_stay_confirmed',
  LOGOUT: 'logout',
});

const deviceLoginEventSchema = new Schema(
  {
    deviceRef: { type: Schema.Types.ObjectId, ref: 'Device', required: true },
    deviceId: { type: String, required: true, trim: true },
    eventType: {
      type: String,
      enum: Object.values(DEVICE_EVENT_TYPES),
      required: true,
    },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    userName: { type: String, trim: true, default: '' },
    userEmail: { type: String, trim: true, lowercase: true, default: '' },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    actorName: { type: String, trim: true, default: '' },
    metadata: { type: Schema.Types.Mixed, default: () => ({}) },
    occurredAt: { type: Date, default: Date.now, required: true },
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

deviceLoginEventSchema.index({ deviceRef: 1, occurredAt: -1 });
deviceLoginEventSchema.index({ deviceId: 1, occurredAt: -1 });
deviceLoginEventSchema.index({ eventType: 1, occurredAt: -1 });
deviceLoginEventSchema.index({ organizationId: 1, occurredAt: -1 });

const DeviceLoginEvent = mongoose.model('DeviceLoginEvent', deviceLoginEventSchema);

module.exports = DeviceLoginEvent;
module.exports.DEVICE_EVENT_TYPES = DEVICE_EVENT_TYPES;

