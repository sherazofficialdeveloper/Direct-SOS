const mongoose = require('mongoose');

const { Schema } = mongoose;

const BROADCAST_STATUSES = Object.freeze({
  SCHEDULED: 'scheduled',
  SENDING: 'sending',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

const emailBroadcastSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null, // null = All Organizations (Super Admin only)
    },
    scope: {
      type: String,
      enum: ['all_organizations', 'organization', 'groups'],
      required: true,
    },
    recipientRoles: [
      {
        type: String,
        enum: ['user', 'people leader'],
      },
    ],
    groupIds: [
      {
        type: Schema.Types.ObjectId,
        ref: 'Collection',
      },
    ],
    subject: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    bodyPreview: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },
    recipientCount: {
      type: Number,
      default: 0,
    },
    sentCount: {
      type: Number,
      default: 0,
    },
    failedCount: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      enum: Object.values(BROADCAST_STATUSES),
      default: BROADCAST_STATUSES.SENDING,
      required: true,
    },
    scheduledFor: {
      type: Date,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    cancelledBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(doc, ret) {
        ret.id = ret._id.toString();
        delete ret.__v;
        return ret;
      },
    },
  }
);

emailBroadcastSchema.index({ organizationId: 1, createdAt: -1 });
emailBroadcastSchema.index({ status: 1, scheduledFor: 1 });

const EmailBroadcast = mongoose.model('EmailBroadcast', emailBroadcastSchema);

module.exports = EmailBroadcast;
module.exports.BROADCAST_STATUSES = BROADCAST_STATUSES;

