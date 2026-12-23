const mongoose = require('mongoose');

const { Schema } = mongoose;

const MONTHLY_REPORT_STATUS = Object.freeze({
  PENDING: 'pending',
  GENERATING: 'generating',
  GENERATED: 'generated',
  FAILED: 'failed',
});

const MONTHLY_DELIVERY_STATUS = Object.freeze({
  PENDING: 'pending',
  SENT: 'sent',
  PARTIAL: 'partial',
  FAILED: 'failed',
  UNSUPPORTED: 'unsupported',
});

const MONTHLY_SCOPE_TYPES = Object.freeze({
  ORGANIZATION: 'organization',
  LEADER_GROUP: 'leader_group',
});

const monthlyReportSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },
    periodKey: {
      type: String,
      required: true,
      trim: true, // YYYY-MM
    },
    periodStart: {
      type: Date,
      required: true,
    },
    periodEnd: {
      type: Date,
      required: true,
    },
    timezone: {
      type: String,
      required: true,
      trim: true,
    },
    scopeType: {
      type: String,
      enum: Object.values(MONTHLY_SCOPE_TYPES),
      default: MONTHLY_SCOPE_TYPES.ORGANIZATION,
      required: true,
    },
    recipientUserId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    groupIds: [
      {
        type: Schema.Types.ObjectId,
        ref: 'Collection',
      },
    ],
    status: {
      type: String,
      enum: Object.values(MONTHLY_REPORT_STATUS),
      default: MONTHLY_REPORT_STATUS.PENDING,
      required: true,
    },
    storageRef: {
      type: String,
      default: null,
    },
    fileName: {
      type: String,
      default: null,
    },
    fileSizeBytes: {
      type: Number,
      default: 0,
    },
    generatedAt: {
      type: Date,
      default: null,
    },
    errorMessage: {
      type: String,
      default: null,
    },
    deliveryStatus: {
      type: String,
      enum: Object.values(MONTHLY_DELIVERY_STATUS),
      default: MONTHLY_DELIVERY_STATUS.PENDING,
    },
    deliveryAttempts: {
      type: Number,
      default: 0,
    },
    lastDeliveryError: {
      type: String,
      default: null,
    },
    deliveredAt: {
      type: Date,
      default: null,
    },
    metricsSnapshot: {
      type: Schema.Types.Mixed,
      default: {},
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

monthlyReportSchema.index(
  { organizationId: 1, periodKey: 1, scopeType: 1, recipientUserId: 1 },
  { unique: true }
);
monthlyReportSchema.index({ organizationId: 1, periodKey: -1, createdAt: -1 });
monthlyReportSchema.index({ recipientUserId: 1, periodKey: -1 });

const MonthlyReport = mongoose.model('MonthlyReport', monthlyReportSchema);

module.exports = MonthlyReport;
module.exports.MONTHLY_REPORT_STATUS = MONTHLY_REPORT_STATUS;
module.exports.MONTHLY_DELIVERY_STATUS = MONTHLY_DELIVERY_STATUS;
module.exports.MONTHLY_SCOPE_TYPES = MONTHLY_SCOPE_TYPES;

