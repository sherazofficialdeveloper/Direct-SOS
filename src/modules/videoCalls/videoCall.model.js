const mongoose = require('mongoose');

const { Schema } = mongoose;

const VIDEO_CALL_STATUS = Object.freeze({
  RINGING: 'ringing',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  MISSED: 'missed',
  BUSY: 'busy',
  ENDED: 'ended',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  SIM_FALLBACK_OFFERED: 'sim_fallback_offered',
  SIM_FALLBACK_CONFIRMED: 'sim_fallback_confirmed',
});

const ATTEMPT_STATUS = Object.freeze({
  RINGING: 'ringing',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  MISSED: 'missed',
  BUSY: 'busy',
  OFFLINE: 'offline',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

const attemptSchema = new Schema(
  {
    attemptIndex: { type: Number, required: true },
    recipientId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channelName: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: Object.values(ATTEMPT_STATUS),
      required: true,
    },
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },
    reason: { type: String, default: null },
    callerUid: { type: Number, default: null },
    recipientUid: { type: Number, default: null },
  },
  { _id: false }
);

const videoCallSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },
    sosId: {
      type: Schema.Types.ObjectId,
      ref: 'Sos',
      required: true,
      unique: true,
    },
    groupId: {
      type: Schema.Types.ObjectId,
      ref: 'Collection',
      required: true,
    },
    callerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    assignedRecipientIds: [
      {
        type: Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
    currentRecipientId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    currentAttemptIndex: {
      type: Number,
      default: 0,
    },
    channelName: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: Object.values(VIDEO_CALL_STATUS),
      default: VIDEO_CALL_STATUS.RINGING,
      required: true,
    },
    attempts: {
      type: [attemptSchema],
      default: [],
    },
    initiatedAt: { type: Date, default: Date.now },
    ringingAt: { type: Date, default: null },
    answeredAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: 0 },
    terminationReason: { type: String, default: null },
    forwardingReason: { type: String, default: null },
    simFallbackOffered: { type: Boolean, default: false },
    simFallbackConfirmed: { type: Boolean, default: false },
    simFallbackNumber: { type: String, default: null },
    simFallbackConfirmedAt: { type: Date, default: null },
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

videoCallSchema.index({ organizationId: 1, createdAt: -1 });
videoCallSchema.index({ callerId: 1, status: 1 });
videoCallSchema.index({ currentRecipientId: 1, status: 1 });

const VideoCall = mongoose.model('VideoCall', videoCallSchema);

module.exports = VideoCall;
module.exports.VIDEO_CALL_STATUS = VIDEO_CALL_STATUS;
module.exports.ATTEMPT_STATUS = ATTEMPT_STATUS;

