const mongoose = require('mongoose');

const { Schema } = mongoose;

const EMAIL_CATEGORIES = Object.freeze({
  INVITATION: 'invitation',
  MONTHLY_REPORT: 'monthly_report',
  BROADCAST: 'broadcast',
  TRANSACTIONAL: 'transactional',
});

const EMAIL_STATUSES = Object.freeze({
  QUEUED: 'queued',
  SENDING: 'sending',
  SENT: 'sent',
  DELIVERED: 'delivered',
  FAILED: 'failed',
  RETRYING: 'retrying',
  UNSUPPORTED: 'unsupported',
});

const emailLogSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    category: {
      type: String,
      enum: Object.values(EMAIL_CATEGORIES),
      required: true,
    },
    broadcastId: {
      type: Schema.Types.ObjectId,
      ref: 'EmailBroadcast',
      default: null,
    },
    recipientUserId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    recipientEmail: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    subject: {
      type: String,
      required: true,
      trim: true,
      maxlength: 240,
    },
    provider: {
      type: String,
      trim: true,
      default: 'smtp',
    },
    status: {
      type: String,
      enum: Object.values(EMAIL_STATUSES),
      default: EMAIL_STATUSES.QUEUED,
      required: true,
    },
    attemptCount: {
      type: Number,
      default: 0,
    },
    maxAttempts: {
      type: Number,
      default: 3,
    },
    nextRetryAt: {
      type: Date,
      default: null,
    },
    providerMessageId: {
      type: String,
      default: null,
    },
    failureReason: {
      type: String,
      default: null,
    },
    sentAt: {
      type: Date,
      default: null,
    },
    deliveredAt: {
      type: Date,
      default: null,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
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

emailLogSchema.index({ organizationId: 1, category: 1, status: 1, createdAt: -1 });
emailLogSchema.index({ status: 1, nextRetryAt: 1 });
emailLogSchema.index({ providerMessageId: 1 });
emailLogSchema.index(
  { broadcastId: 1, recipientEmail: 1 },
  {
    unique: true,
    partialFilterExpression: { broadcastId: { $type: 'objectId' } },
  }
);

const EmailLog = mongoose.model('EmailLog', emailLogSchema);

module.exports = EmailLog;
module.exports.EMAIL_CATEGORIES = EMAIL_CATEGORIES;
module.exports.EMAIL_STATUSES = EMAIL_STATUSES;

