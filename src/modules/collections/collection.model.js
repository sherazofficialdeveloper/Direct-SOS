const mongoose = require('mongoose');

const { Schema } = mongoose;
const { COLLECTION_TYPES } = require('../../constants/sosConstants');

/**
 * Core Collection entity (Family / Workers / Other).
 *
 * DESIGN DECISION: a Collection does NOT store an embedded array of its
 * users. Membership is a one-to-many relationship already expressed by
 * `User.collectionId` (see user.model.js), so storing it again here would
 * duplicate data that could drift out of sync. Anyone needing "users in
 * this collection" queries `User.find({ collectionId })` — see
 * user.service.listUsers, reused by collection.controller.listCollectionUsers.
 */
const collectionSchema = new Schema(
  {
    type: {
      type: String,
      enum: Object.values(COLLECTION_TYPES),
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    emergencyCallNumber: {
      type: String,
      required: true,
      trim: true,
    },
    capacity: {
      type: Number,
      min: 1,
      max: 50,
      default: 50,
    },
    isWelfareCheckGroup: {
      type: Boolean,
      default: false,
    },
    welfareSchedule: {
      enabled: { type: Boolean, default: false },
      type: { type: String, enum: ['overnight', 'weekend', 'before8', 'weekdays_daytime', 'weekdays_afterhours', 'weekends_24h'], default: null },
      reminderTime: { type: String, trim: true, default: '' },
      intervalMinutes: { type: Number, min: 1, default: null },
      workingHours: {
        start: { type: String, trim: true, default: '' },
        end: { type: String, trim: true, default: '' },
      },
      memberIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      leaderIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      memberSchedules: [
        {
          userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          start: { type: String, trim: true, default: '' },
          end: { type: String, trim: true, default: '' },
        },
      ],
    },
    videoCallSettings: {
      allowAllUsers: { type: Boolean, default: false },
      approvedUserIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      forwardingRecipients: [
        {
          userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          priority: { type: Number, required: true, min: 1 },
        },
      ],
    },
    pendingDeletion: {
      type: Boolean,
      default: false,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    deletedByRole: {
      type: String,
      default: null,
    },
    deletionReason: {
      type: String,
      default: '',
    },
    deletionBatchId: {
      type: String,
      default: null,
    },
    deletionType: {
      type: String,
      default: null,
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
        delete ret.__v;
        return ret;
      },
    },
  }
);

collectionSchema.index({ type: 1 });
collectionSchema.index({ name: 1 });
collectionSchema.index({ organizationId: 1, name: 1 });

const Collection = mongoose.model('Collection', collectionSchema);

module.exports = Collection;
