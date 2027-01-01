const mongoose = require('mongoose');

const { Schema } = mongoose;

const NORMAL_TRACKING_STATUS = Object.freeze({
  ACTIVE: 'active',
  STOPPED_BY_USER: 'stopped_by_user',
  STOPPED_BY_ADMIN: 'stopped_by_admin',
  STOPPED_MAX_DURATION: 'stopped_max_duration',
});

const normalTrackingSessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    collectionId: { type: Schema.Types.ObjectId, ref: 'Collection', default: null },
    status: {
      type: String,
      enum: Object.values(NORMAL_TRACKING_STATUS),
      default: NORMAL_TRACKING_STATUS.ACTIVE,
      required: true,
    },
    startedAt: { type: Date, default: Date.now, required: true },
    expiresAt: { type: Date, required: true },
    deleteAfter30Days: { type: Boolean, default: true },
    retentionExpiresAt: { type: Date, default: null },
    initiatedByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    initiatedByRole: { type: String, default: null },
    stoppedAt: { type: Date, default: null },
    stoppedByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    stoppedByName: { type: String, default: '' },
    stoppedByRole: { type: String, default: null },
    stopReason: { type: String, default: '' },
    stopSource: { type: String, default: '' },
    lastLocation: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      accuracy: { type: Number, default: null },
      capturedAt: { type: Date, default: null },
      source: { type: String, default: null },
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

normalTrackingSessionSchema.index({ userId: 1, status: 1, startedAt: -1 });
normalTrackingSessionSchema.index({ organizationId: 1, status: 1, startedAt: -1 });
normalTrackingSessionSchema.index({ expiresAt: 1 });

const NormalTrackingSession = mongoose.model('NormalTrackingSession', normalTrackingSessionSchema);

module.exports = NormalTrackingSession;
module.exports.NORMAL_TRACKING_STATUS = NORMAL_TRACKING_STATUS;

