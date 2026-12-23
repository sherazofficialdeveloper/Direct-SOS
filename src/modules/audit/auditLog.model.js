const mongoose = require('mongoose');

const { Schema } = mongoose;

const auditLogSchema = new Schema(
  {
    actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    actorRole: { type: String, trim: true, default: '' },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    action: { type: String, required: true, trim: true },
    targetResource: { type: String, required: true, trim: true },
    targetId: { type: String, trim: true, default: '' },
    outcome: { type: String, enum: ['success', 'failure', 'denied'], default: 'success' },
    metadata: { type: Schema.Types.Mixed, default: () => ({}) },
    timestamp: { type: Date, default: Date.now, required: true },
  },
  {
    timestamps: false,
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

auditLogSchema.index({ action: 1, timestamp: -1 });
auditLogSchema.index({ organizationId: 1, timestamp: -1 });
auditLogSchema.index({ actorId: 1, timestamp: -1 });
auditLogSchema.index({ timestamp: -1 });

const AuditLog = mongoose.model('AuditLog', auditLogSchema);

module.exports = AuditLog;

