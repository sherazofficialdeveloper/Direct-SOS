const mongoose = require('mongoose');

const { Schema } = mongoose;

const WELFARE_RESPONSE_STATUS = Object.freeze({
  PENDING: 'pending',
  YES: 'yes',
  NO: 'no',
  ESCALATED: 'escalated',
});

const REMINDER_STATUS = Object.freeze({
  PENDING: 'pending',
  SENT: 'sent',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

const welfareCycleSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    collectionId: { type: Schema.Types.ObjectId, ref: 'Collection', required: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    cycleKey: { type: String, required: true, unique: true, trim: true },
    scheduleWindowKey: { type: String, default: null, trim: true },
    scheduleIntervalIndex: { type: Number, default: null, min: 0 },
    scheduledFor: { type: Date, default: Date.now, required: true },
    responseStatus: {
      type: String,
      enum: Object.values(WELFARE_RESPONSE_STATUS),
      default: WELFARE_RESPONSE_STATUS.PENDING,
      required: true,
    },
    respondedAt: { type: Date, default: null },
    firstReminderStatus: {
      type: String,
      enum: Object.values(REMINDER_STATUS),
      default: REMINDER_STATUS.PENDING,
    },
    firstReminderSentAt: { type: Date, default: null },
    secondReminderStatus: {
      type: String,
      enum: Object.values(REMINDER_STATUS),
      default: REMINDER_STATUS.PENDING,
    },
    secondReminderSentAt: { type: Date, default: null },
    escalatedSosId: { type: Schema.Types.ObjectId, ref: 'Sos', default: null },
    escalatedAt: { type: Date, default: null },
    escalationRecipientStatus: {
      type: String,
      enum: ['not_attempted', 'sent', 'no_eligible_leader'],
      default: 'not_attempted',
    },
    reviewRequired: { type: Boolean, default: false },
    escalationHistory: {
      type: [
        {
          stage: String,
          status: String,
          timestamp: { type: Date, default: Date.now },
          note: String,
        },
      ],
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

welfareCycleSchema.index({ collectionId: 1, createdAt: -1 });
welfareCycleSchema.index({ organizationId: 1, scheduledFor: -1 });
welfareCycleSchema.index({ userId: 1, createdAt: -1 });
welfareCycleSchema.index({ collectionId: 1, userId: 1, scheduleWindowKey: 1, scheduleIntervalIndex: -1 });

const WelfareCheckCycle = mongoose.model('WelfareCheckCycle', welfareCycleSchema);

module.exports = WelfareCheckCycle;
module.exports.WELFARE_RESPONSE_STATUS = WELFARE_RESPONSE_STATUS;
module.exports.REMINDER_STATUS = REMINDER_STATUS;

