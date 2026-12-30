const mongoose = require('mongoose');
const { randomUUID } = require('crypto');
const { YELLOW_CODE_EVENT_TTL_SECONDS } = require('../../constants/retention');

const { Schema } = mongoose;

const GEOFENCE_EVENT_TYPES = Object.freeze({
  ENTER: 'enter',
  EXIT: 'exit',
});

const GEOFENCE_NOTIFICATION_STATUS = Object.freeze({
  SENT: 'sent',
  DISPLAYED: 'displayed',
  PENDING: 'pending',
  SUPPRESSED_CREATOR_INITIAL: 'suppressed_creator_initial',
  SUPPRESSED_DUPLICATE: 'suppressed_duplicate',
  FAILED: 'failed',
});

/**
 * Privacy-minimized geofence event record.
 * Intentionally contains NO user latitude, longitude, or movement history.
 */
const yellowCodeGeofenceEventSchema = new Schema(
  {
    eventId: { type: String, default: randomUUID },
    yellowCodeId: { type: Schema.Types.ObjectId, ref: 'YellowCode', required: true },
    collectionId: { type: Schema.Types.ObjectId, ref: 'Collection', default: null },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    eventType: {
      type: String,
      enum: Object.values(GEOFENCE_EVENT_TYPES),
      required: true,
    },
    occurredAt: { type: Date, default: Date.now, required: true },
    eventAt: { type: Date, default: Date.now, required: true },
    notificationStatus: {
      type: String,
      enum: Object.values(GEOFENCE_NOTIFICATION_STATUS),
      default: GEOFENCE_NOTIFICATION_STATUS.DISPLAYED,
    },
    source: {
      type: String,
      enum: ['android_geofence', 'foreground_gps'],
      default: 'android_geofence',
    },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  {
    collection: 'YellowCodeEvents',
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

yellowCodeGeofenceEventSchema.index({ yellowCodeId: 1, userId: 1, occurredAt: -1 });
yellowCodeGeofenceEventSchema.index({ eventId: 1 }, { unique: true, sparse: true });
yellowCodeGeofenceEventSchema.index({ organizationId: 1, occurredAt: -1 });
yellowCodeGeofenceEventSchema.index({ collectionId: 1, occurredAt: -1 });
yellowCodeGeofenceEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: YELLOW_CODE_EVENT_TTL_SECONDS });

const YellowCodeGeofenceEvent = mongoose.model('YellowCodeGeofenceEvent', yellowCodeGeofenceEventSchema);

module.exports = YellowCodeGeofenceEvent;
module.exports.GEOFENCE_EVENT_TYPES = GEOFENCE_EVENT_TYPES;
module.exports.GEOFENCE_NOTIFICATION_STATUS = GEOFENCE_NOTIFICATION_STATUS;

