const mongoose = require('mongoose');
const { NORMAL_TRACKING_TTL_SECONDS } = require('../../constants/retention');

const { Schema } = mongoose;

/**
 * Normal location tracking GPS points.
 * Separate from SOSLiveLocations so a 30-day TTL index is strictly scoped
 * to normal tracking records and never touches SOS history.
 */
const normalTrackingLocationSchema = new Schema(
  {
    sessionId: {
      type: Schema.Types.ObjectId,
      ref: 'NormalTrackingSession',
      required: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    latitude: { type: Number, required: true },
    longitude: { type: Number, required: true },
    accuracy: { type: Number, default: null },
    capturedAt: { type: Date, required: true },
    source: { type: String, default: null },
    retentionExpiresAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  {
    collection: 'NormalTrackingLocations',
    timestamps: false,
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

normalTrackingLocationSchema.index({ sessionId: 1, capturedAt: -1 });
normalTrackingLocationSchema.index({ userId: 1, capturedAt: -1 });
normalTrackingLocationSchema.index({ organizationId: 1, capturedAt: -1 });
// 30-day automatic TTL deletion on NormalTrackingLocations only when retentionExpiresAt is set
normalTrackingLocationSchema.index({ retentionExpiresAt: 1 }, { expireAfterSeconds: 0 });

const NormalTrackingLocation = mongoose.model('NormalTrackingLocation', normalTrackingLocationSchema);

module.exports = NormalTrackingLocation;

