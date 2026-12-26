const mongoose = require('mongoose');
const { ROLES } = require('../../constants/roles');

const { Schema } = mongoose;

const INVITATION_STATUS = Object.freeze({
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  EXPIRED: 'expired',
  REVOKED: 'revoked',
});

const INVITABLE_ROLES = Object.freeze([ROLES.USER, ROLES.PEOPLE_LEADER]);

const invitationSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    fullName: {
      type: String,
      trim: true,
      default: '',
    },
    username: {
      type: String,
      trim: true,
      default: '',
    },
    mobileNumber: {
      type: String,
      trim: true,
      default: '',
    },
    intendedRole: {
      type: String,
      enum: INVITABLE_ROLES,
      required: true,
    },
    groupIds: [
      {
        type: Schema.Types.ObjectId,
        ref: 'Collection',
      },
    ],
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      select: false,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(INVITATION_STATUS),
      default: INVITATION_STATUS.PENDING,
      required: true,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
    acceptedUserId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    revokedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    lastSentAt: {
      type: Date,
      default: null,
    },
    resendCount: {
      type: Number,
      default: 0,
    },
    deliveryStatus: {
      type: String,
      enum: ['pending', 'sent', 'failed', 'unsupported'],
      default: 'pending',
    },
    deliveryError: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(doc, ret) {
        ret.id = ret._id.toString();
        delete ret.tokenHash;
        delete ret.__v;
        return ret;
      },
    },
  }
);

invitationSchema.index({ organizationId: 1, email: 1, status: 1 });
invitationSchema.index({ status: 1, expiresAt: 1 });
invitationSchema.index({ createdBy: 1, createdAt: -1 });

const Invitation = mongoose.model('Invitation', invitationSchema);

module.exports = Invitation;
module.exports.INVITATION_STATUS = INVITATION_STATUS;
module.exports.INVITABLE_ROLES = INVITABLE_ROLES;

