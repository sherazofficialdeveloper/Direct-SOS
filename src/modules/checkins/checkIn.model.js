const mongoose = require('mongoose');

const { Schema } = mongoose;

const CHECKIN_STATUS = Object.freeze({
  CHECKED_IN: 'checked_in',
  CHECKED_OUT: 'checked_out',
});

const checkInLocationSchema = new Schema(
  {
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
    address: { type: String, trim: true, default: '' },
    mapsUrl: { type: String, trim: true, default: null },
    accuracy: { type: Number, default: null },
    capturedAt: { type: Date, default: null },
    status: {
      type: String,
      enum: ['available', 'last_known', 'unavailable'],
      default: 'unavailable',
    },
  },
  { _id: false }
);

const checkInSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    collectionId: { type: Schema.Types.ObjectId, ref: 'Collection', default: null },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    status: {
      type: String,
      enum: Object.values(CHECKIN_STATUS),
      default: CHECKIN_STATUS.CHECKED_IN,
      required: true,
    },
    checkInAt: { type: Date, default: Date.now, required: true },
    checkOutAt: { type: Date, default: null },
    durationMinutes: { type: Number, default: null },
    durationLabel: { type: String, default: null },
    checkInLocation: { type: checkInLocationSchema, default: () => ({}) },
    checkOutLocation: { type: checkInLocationSchema, default: () => ({}) },
    idempotencyKey: { type: String, default: undefined },
    checkOutIdempotencyKey: { type: String, default: undefined },
    pendingDeletion: { type: Boolean, default: false },
    legalHold: { type: Boolean, default: false },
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

checkInSchema.index({ userId: 1, checkInAt: -1 });
checkInSchema.index({ organizationId: 1, checkInAt: -1 });
checkInSchema.index({ collectionId: 1, checkInAt: -1 });
checkInSchema.index(
  { userId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: CHECKIN_STATUS.CHECKED_IN } }
);
checkInSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, sparse: true },
);
checkInSchema.index(
  { userId: 1, checkOutIdempotencyKey: 1 },
  { unique: true, sparse: true },
);

const CheckIn = mongoose.model('CheckIn', checkInSchema);

module.exports = CheckIn;
module.exports.CHECKIN_STATUS = CHECKIN_STATUS;

