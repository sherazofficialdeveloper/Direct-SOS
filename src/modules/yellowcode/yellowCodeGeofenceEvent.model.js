const mongoose = require('mongoose');

const { Schema } = mongoose;

const GEOFENCE_EVENT_TYPES = Object.freeze({
  ENTER: 'enter',
  EXIT: 'exit',
});

const GEOFENCE_NOTIFICATION_STATUS = Object.freeze({
  SENT: 'sent',
  DISPLAYED: 'displayed',
  SUPPRESSED_DUPLICATE: 'suppressed_duplicate',
  FAILED: 'failed',
});

/**
 * Privacy-minimized geofence event record.
 * Intentionally contains NO user latitude, longitude, or movement history.
 */
const yellowCodeGeofenceEventSchema = new Schema(
  {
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

yellowCodeGeofenceEventSchema.index({ yellowCodeId: 1, userId: 1, occurredAt: -1 });
yellowCodeGeofenceEventSchema.index({ organizationId: 1, occurredAt: -1 });
yellowCodeGeofenceEventSchema.index({ collectionId: 1, occurredAt: -1 });

const YellowCodeGeofenceEvent = mongoose.model('YellowCodeGeofenceEvent', yellowCodeGeofenceEventSchema);

module.exports = YellowCodeGeofenceEvent;
module.exports.GEOFENCE_EVENT_TYPES = GEOFENCE_EVENT_TYPES;
module.exports.GEOFENCE_NOTIFICATION_STATUS = GEOFENCE_NOTIFICATION_STATUS;

