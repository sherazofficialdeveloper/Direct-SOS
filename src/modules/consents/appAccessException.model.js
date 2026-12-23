const mongoose = require('mongoose');

const { Schema } = mongoose;

const EXCEPTION_STATUS = Object.freeze({
  ACTIVE: 'active',
  REVOKED: 'revoked',
});

const appAccessExceptionSchema = new Schema(
  {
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
    agreementKey: {
      type: String,
      default: 'location_tracking',
      trim: true,
      lowercase: true,
    },
    grantedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    grantedByName: {
      type: String,
      trim: true,
      default: '',
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    status: {
      type: String,
      enum: Object.values(EXCEPTION_STATUS),
      default: EXCEPTION_STATUS.ACTIVE,
      required: true,
    },
    grantedAt: {
      type: Date,
      default: Date.now,
      required: true,
    },
    revokedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    revokedByName: {
      type: String,
      trim: true,
      default: '',
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    revokeReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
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

appAccessExceptionSchema.index({ userId: 1, status: 1 });
appAccessExceptionSchema.index({ organizationId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('AppAccessException', appAccessExceptionSchema);
module.exports.EXCEPTION_STATUS = EXCEPTION_STATUS;

