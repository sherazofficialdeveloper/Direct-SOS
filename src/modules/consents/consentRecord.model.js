const mongoose = require('mongoose');

const { Schema } = mongoose;

const consentRecordSchema = new Schema(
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
    agreementId: {
      type: Schema.Types.ObjectId,
      ref: 'Agreement',
      required: true,
    },
    agreementKey: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    agreementVersion: {
      type: Number,
      required: true,
      min: 1,
    },
    agreementContentHash: {
      type: String,
      required: true,
      trim: true,
    },
    acceptedCheckbox: {
      type: Boolean,
      required: true,
      validate: {
        validator: (v) => v === true,
        message: 'Agreement acceptance checkbox must be checked',
      },
    },
    signatureStorageRef: {
      type: String,
      required: true,
      trim: true,
    },
    signatureMimeType: {
      type: String,
      default: 'image/svg+xml',
      trim: true,
    },
    signatureHash: {
      type: String,
      required: true,
      trim: true,
    },
    signatureByteLength: {
      type: Number,
      required: true,
      min: 1,
    },
    acceptedAt: {
      type: Date,
      default: Date.now,
      required: true,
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

function rejectMutation() {
  return nextError();
}

function nextError() {
  throw new Error('ConsentRecord records are immutable and cannot be modified or deleted');
}

consentRecordSchema.pre('updateOne', rejectMutation);
consentRecordSchema.pre('updateMany', rejectMutation);
consentRecordSchema.pre('findOneAndUpdate', rejectMutation);
consentRecordSchema.pre('deleteOne', rejectMutation);
consentRecordSchema.pre('deleteMany', rejectMutation);
consentRecordSchema.pre('findOneAndDelete', rejectMutation);

consentRecordSchema.index({ userId: 1, agreementKey: 1, agreementVersion: 1 }, { unique: true });
consentRecordSchema.index({ organizationId: 1, agreementKey: 1, acceptedAt: -1 });

module.exports = mongoose.model('ConsentRecord', consentRecordSchema);

