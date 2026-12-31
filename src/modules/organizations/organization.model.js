const mongoose = require('mongoose');

const { Schema } = mongoose;

const ORGANIZATION_STATUS = Object.freeze({
  ACTIVE: 'active',
  INACTIVE: 'inactive',
});

const organizationSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    code: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
      maxlength: 40,
    },
    status: {
      type: String,
      enum: Object.values(ORGANIZATION_STATUS),
      default: ORGANIZATION_STATUS.ACTIVE,
      required: true,
    },
    isReservedAdmin: {
      type: Boolean,
      default: false,
    },
    contactEmail: {
      type: String,
      trim: true,
      lowercase: true,
      default: '',
    },
    contactPhone: {
      type: String,
      trim: true,
      default: '',
    },
    address: {
      type: String,
      trim: true,
      default: '',
    },
    timezone: {
      type: String,
      trim: true,
      default: undefined,
    },
    features: {
      videoCalling: {
        enabled: { type: Boolean, default: false },
      },
      locationTracking: {
        enabled: { type: Boolean, default: false },
      },
      consentManagement: {
        enabled: { type: Boolean, default: false },
      },
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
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
    pendingDeletion: {
      type: Boolean,
      default: false,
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

organizationSchema.index({ status: 1, name: 1 });

const Organization = mongoose.model('Organization', organizationSchema);

module.exports = Organization;
module.exports.ORGANIZATION_STATUS = ORGANIZATION_STATUS;

