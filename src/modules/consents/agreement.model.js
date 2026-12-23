const crypto = require('crypto');
const mongoose = require('mongoose');

const { Schema } = mongoose;

const agreementSchema = new Schema(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    key: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 80,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    version: {
      type: Number,
      required: true,
      min: 1,
    },
    content: {
      type: String,
      required: true,
      trim: true,
    },
    contentHash: {
      type: String,
      required: true,
      trim: true,
    },
    effectiveAt: {
      type: Date,
      default: Date.now,
      required: true,
    },
    mandatory: {
      type: Boolean,
      default: true,
    },
    isActive: {
      type: Boolean,
      default: true,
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
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

agreementSchema.pre('validate', function computeHash(next) {
  if (this.content && !this.contentHash) {
    this.contentHash = crypto.createHash('sha256').update(String(this.content), 'utf8').digest('hex');
  }
  next();
});

agreementSchema.index({ key: 1, organizationId: 1, version: 1 }, { unique: true });
agreementSchema.index({ key: 1, organizationId: 1, isActive: 1, effectiveAt: -1 });

module.exports = mongoose.model('Agreement', agreementSchema);

