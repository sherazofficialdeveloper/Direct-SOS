const mongoose = require('mongoose');

const { Schema } = mongoose;
const {
  SOS_STATUS,
  SOS_TYPES,
  COMPONENT_STATUS,
  LOCATION_STATUS,
  LIVE_LOCATION_STATUS,
  COMPONENT_NAMES,
} = require('../../constants/sosConstants');

/**
 * Reusable shape for every dispatch-related component (sms, email, push,
 * call) and every media component (frontImage, backImage, audio).
 * Defined once and reused for all seven components below instead of
 * repeating the same {status, error, updatedAt} block seven times.
 */
function componentSubSchema({ withStorageRef = false, withSmsDetails = false } = {}) {
  const fields = {
    status: { type: String, enum: Object.values(COMPONENT_STATUS), default: COMPONENT_STATUS.PENDING },
    error: { type: String, default: null }, // safe, human-readable message only — never a stack trace
    updatedAt: { type: Date, default: null },
  };
  if (withStorageRef) {
    // Reference into the storage abstraction (e.g. an object key/URL),
    // never the binary media itself — see src/services/storage.
    fields.storageRef = { type: String, default: null };
    // Needed to serve the file back with the correct Content-Type —
    // recorded from the upload itself, never trusted from elsewhere.
    fields.mimeType = { type: String, default: null };
  }
  if (withSmsDetails) {
    fields.message = { type: String, default: null };
    fields.recipients = { type: [String], default: undefined };
    fields.recipientCount = { type: Number, default: null };
    fields.sentAt = { type: Date, default: null };
  }
  return new Schema(fields, { _id: false });
}

const locationSchema = new Schema(
  {
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
    address: { type: String, trim: true, default: '' },
    accuracy: { type: Number, default: null },
    capturedAt: { type: Date, default: null },
    source: { type: String, default: null },
    providerTimestamp: { type: Date, default: null },
    status: {
      type: String,
      enum: [...Object.values(COMPONENT_STATUS), ...Object.values(LOCATION_STATUS)],
      default: LOCATION_STATUS.UNAVAILABLE,
    },
    error: { type: String, default: null },
  },
  { _id: false }
);

const liveLocationSchema = new Schema(
  {
    status: {
      type: String,
      enum: [...Object.values(LIVE_LOCATION_STATUS), 'not_started'],
      default: 'not_started',
    },
    startedAt: { type: Date, default: null },
    stoppedAt: { type: Date, default: null },
    stoppedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    stoppedByName: { type: String, default: '' },
    stoppedByRole: { type: String, default: null },
    stopReason: { type: String, default: '' },
    stopSource: { type: String, default: '' },
    // Server-computed cutoff = startedAt + env.sos.liveLocationMaxDurationHours (3 hours).
    // This is ONLY the live-tracking cutoff — never the emergency link's
    // expiry (the link itself never expires on a timer; see emergencyLink.service).
    expiresAt: { type: Date, default: null },
    lastLocation: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
    address: { type: String, trim: true, default: '' },
      accuracy: { type: Number, default: null },
      capturedAt: { type: Date, default: null },
      source: { type: String, default: null },
    },
  },
  { _id: false }
);

const sosSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    // Snapshot of the user's collection at SOS creation time — resolved
    // server-side from the authenticated user's own record, NEVER from
    // the request body. One user belongs to one collection (Phase 3),
    // so this is stable, but storing it here keeps the SOS record
    // self-describing even if that relationship changes in the future.
    collectionId: {
      type: Schema.Types.ObjectId,
      ref: 'Collection',
      required: true,
    },
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    welfareCycleId: {
      type: Schema.Types.ObjectId,
      ref: 'WelfareCheckCycle',
      default: null,
    },
    status: {
      type: String,
      enum: Object.values(SOS_STATUS),
      default: SOS_STATUS.PENDING,
      required: true,
    },
    incidentType: {
      type: String,
      enum: Object.values(SOS_TYPES),
      default: SOS_TYPES.PRIMARY,
      required: true,
    },
    // Resolved once at creation time (user's custom message, or the
    // global default template with their username interpolated) so the
    // emergency record is self-contained even if the user edits their
    // saved message later.
    emergencyMessage: {
      type: String,
      required: true,
    },
    // Secure random public identifier for the emergency link. Deliberately
    // NOT the Mongo _id, so the public link never exposes a raw database id.
    emergencyToken: {
      type: String,
      required: true,
      unique: true,
    },
    // Optional client-generated key for offline-sync idempotency. Scoped
    // per-user (not globally unique) — see sos.service.createSos.
    idempotencyKey: {
      type: String,
      default: undefined,
    },

    activatedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    deactivatedAt: { type: Date, default: null },
    deactivatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },

    location: { type: locationSchema, default: () => ({}) },
    liveLocation: { type: liveLocationSchema, default: () => ({}) },

    components: {
      type: new Schema(
        {
          frontImage: { type: componentSubSchema({ withStorageRef: true }), default: () => ({}) },
          backImage: { type: componentSubSchema({ withStorageRef: true }), default: () => ({}) },
          audio: { type: componentSubSchema({ withStorageRef: true }), default: () => ({}) },
          sms: { type: componentSubSchema({ withSmsDetails: true }), default: () => ({}) },
          profileSms: { type: componentSubSchema({ withSmsDetails: true }), default: () => ({}) },
          locationSms: { type: componentSubSchema({ withSmsDetails: true }), default: () => ({}) },
          trackingSms: { type: componentSubSchema({ withSmsDetails: true }), default: () => ({}) },
          email: { type: componentSubSchema(), default: () => ({}) },
          push: { type: componentSubSchema(), default: () => ({}) },
          call: { type: componentSubSchema(), default: () => ({}) },
          backend: { type: componentSubSchema(), default: () => ({}) },
        },
        { _id: false }
      ),
      default: () => ({}),
    },
    dispatchMetrics: {
      requestAcceptedAt: { type: Date, default: Date.now },
      dispatchedAt: { type: Date, default: null },
      dispatchLatencyMs: { type: Number, default: null },
      deliveryState: {
        type: String,
        enum: ['request_accepted', 'provider_accepted', 'delivered', 'failed', 'pending_retry'],
        default: 'request_accepted',
      },
      attempts: [
        {
          _id: false,
          channel: { type: String, required: true },
          state: { type: String, required: true },
          attemptCount: { type: Number, default: 1 },
          latencyMs: { type: Number, default: null },
          lastAttemptAt: { type: Date, default: Date.now },
          error: { type: String, default: null },
        },
      ],
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    pendingDeletion: {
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
    creatorSnapshot: {
      type: Schema.Types.Mixed,
      default: null,
    },
    groupSnapshot: {
      type: Schema.Types.Mixed,
      default: null,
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
        // Keep the API contract independent of Mongoose's internal `_id`
        // representation. Mobile navigation and notification payloads use
        // `id`; the database identifier is never part of the public shape.
        ret.id = ret._id.toString();
        delete ret._id;
        delete ret.__v;
        delete ret.emergencyToken; // never exposed via the normal authenticated API surface
        return ret;
      },
    },
  }
);

// Database-level race-condition backstop for concurrent create requests.
// Multiple SOS events are valid for the same user. De-duplication of an offline
// retry is handled exclusively by the (userId, idempotencyKey) unique index.
// There must be no user-wide ACTIVE/PENDING uniqueness constraint because a
// new emergency activation is a distinct event.
sosSchema.index({ userId: 1, createdAt: -1 });
sosSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
sosSchema.index({ organizationId: 1, incidentType: 1, createdAt: -1 });
sosSchema.index({ collectionId: 1 });
sosSchema.index(
  { welfareCycleId: 1 },
  { unique: true, partialFilterExpression: { welfareCycleId: { $type: 'objectId' } } }
);
sosSchema.index({ status: 1 });
sosSchema.index({ incidentType: 1, createdAt: -1 });
sosSchema.index({ createdAt: -1 });
sosSchema.index(
  { userId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

const Sos = mongoose.model('Sos', sosSchema);

module.exports = Sos;
module.exports.COMPONENT_NAMES = COMPONENT_NAMES;



