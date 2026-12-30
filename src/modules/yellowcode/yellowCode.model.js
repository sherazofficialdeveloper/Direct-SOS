const mongoose = require('mongoose');

const { Schema } = mongoose;

const YELLOW_RISK_LEVELS = Object.freeze({
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
});

const YELLOW_STATUS = Object.freeze({
  ACTIVE: 'active',
  RESOLVED: 'resolved',
});

const geofenceTrackSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    insideGeofence: { type: Boolean, default: false },
    lastNotifiedAt: { type: Date, default: null },
    lastDistanceMeters: { type: Number, default: null },
    lastTransitionAt: { type: Date, default: null },
  },
  { _id: false }
);

const yellowCodeSchema = new Schema(
  {
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    collectionId: { type: Schema.Types.ObjectId, ref: 'Collection', default: null },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    riskLevel: {
      type: String,
      enum: Object.values(YELLOW_RISK_LEVELS),
      required: true,
    },
    riskCategory: { type: String, trim: true, default: '' },
    notes: { type: String, trim: true, default: '' },
    address: { type: String, trim: true, default: '' },
    latitude: { type: Number, required: true },
    longitude: { type: Number, required: true },
    creatorInitialInside: { type: Boolean, default: false },
    status: {
      type: String,
      enum: Object.values(YELLOW_STATUS),
      default: YELLOW_STATUS.ACTIVE,
      required: true,
    },
    geofenceTracks: {
      type: [geofenceTrackSchema],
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

yellowCodeSchema.index({ collectionId: 1, status: 1, createdAt: -1 });
yellowCodeSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
yellowCodeSchema.index({ createdBy: 1, createdAt: -1 });

const YellowCode = mongoose.model('YellowCode', yellowCodeSchema);

module.exports = YellowCode;
module.exports.YELLOW_RISK_LEVELS = YELLOW_RISK_LEVELS;
module.exports.YELLOW_STATUS = YELLOW_STATUS;

