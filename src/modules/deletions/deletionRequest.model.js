const mongoose = require('mongoose');

const { Schema } = mongoose;

const DELETION_STATUS = Object.freeze({
  PENDING_APPROVAL: 'pending_approval',
  REJECTED: 'rejected',
  RESTORED: 'restored',
  APPROVED_FOR_DELETION: 'approved_for_deletion',
  DELETION_IN_PROGRESS: 'deletion_in_progress',
  PERMANENTLY_DELETED: 'permanently_deleted',
  DELETION_FAILED: 'deletion_failed',
});

const DELETION_RECORD_TYPES = Object.freeze({
  ORGANIZATION: 'organization',
  USER: 'user',
  GROUP: 'group',
  SOS: 'sos',
  CHECK_IN: 'check_in',
  WELFARE_CHECK: 'welfare_check',
  YELLOW_CODE: 'yellow_code',
  DEVICE: 'device',
});

const ACTIVE_DELETION_STATUSES = [
  DELETION_STATUS.PENDING_APPROVAL,
  DELETION_STATUS.APPROVED_FOR_DELETION,
  DELETION_STATUS.DELETION_IN_PROGRESS,
];

const deletionRequestSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    requesterId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    requesterName: {
      type: String,
      trim: true,
      default: '',
    },
    requesterRole: {
      type: String,
      trim: true,
      default: '',
    },
    recordType: {
      type: String,
      enum: Object.values(DELETION_RECORD_TYPES),
      required: true,
    },
    recordId: {
      type: Schema.Types.ObjectId,
      required: true,
    },
    recordLabel: {
      type: String,
      trim: true,
      default: '',
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
    status: {
      type: String,
      enum: Object.values(DELETION_STATUS),
      default: DELETION_STATUS.PENDING_APPROVAL,
      required: true,
    },
    legalHold: {
      type: Boolean,
      default: false,
    },
    recordSnapshot: {
      type: Schema.Types.Mixed,
      default: () => ({}),
    },
    dependenciesSummary: {
      type: Schema.Types.Mixed,
      default: () => ({}),
    },
    reviewedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reviewedByName: {
      type: String,
      trim: true,
      default: '',
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    reviewNote: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
    mongoResult: {
      type: Schema.Types.Mixed,
      default: null,
    },
    r2Result: {
      type: Schema.Types.Mixed,
      default: null,
    },
    failureDetails: {
      type: String,
      trim: true,
      default: '',
    },
    retryCount: {
      type: Number,
      default: 0,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    deletionBatchId: {
      type: String,
      default: null,
    },
    deletionType: {
      type: String,
      default: null,
    },
    cascadeSummary: {
      type: Schema.Types.Mixed,
      default: null,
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

deletionRequestSchema.index(
  { recordType: 1, recordId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ACTIVE_DELETION_STATUSES },
    },
  }
);
deletionRequestSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
deletionRequestSchema.index({ requesterId: 1, createdAt: -1 });
deletionRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('DeletionRequest', deletionRequestSchema);
module.exports.DELETION_STATUS = DELETION_STATUS;
module.exports.DELETION_RECORD_TYPES = DELETION_RECORD_TYPES;
module.exports.ACTIVE_DELETION_STATUSES = ACTIVE_DELETION_STATUSES;

