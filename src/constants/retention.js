/**
 * Centralized location & event retention policy constants.
 *
 * IMPORTANT:
 * - NormalTrackingLocations: 30-day TTL on `createdAt`.
 * - YellowCodeEvents (YellowCodeGeofenceEvent): 30-day TTL on `createdAt`.
 * - SOSLiveLocations (LiveLocationUpdate): NO TTL. Retained indefinitely
 *   until an authorized Admin explicitly deletes them.
 * - CheckIn (CheckInOutEvents): NO TTL. Event-based snapshots retained
 *   without automatic expiration.
 *
 * Note: MongoDB's TTL background monitor runs roughly every 60 seconds and is
 * asynchronous; expired documents are removed shortly after their TTL passes.
 */
const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;

const NORMAL_TRACKING_MAX_DURATION_MINUTES = 5;
const NORMAL_TRACKING_MAX_DURATION_MS = NORMAL_TRACKING_MAX_DURATION_MINUTES * 60 * 1000;
const NORMAL_TRACKING_TTL_SECONDS = THIRTY_DAYS_SECONDS;

const SOS_LIVE_LOCATION_MAX_DURATION_HOURS = 3;
const SOS_LIVE_LOCATION_MAX_DURATION_MS = SOS_LIVE_LOCATION_MAX_DURATION_HOURS * 60 * 60 * 1000;

const YELLOW_CODE_EVENT_TTL_SECONDS = THIRTY_DAYS_SECONDS;

module.exports = {
  THIRTY_DAYS_SECONDS,
  NORMAL_TRACKING_MAX_DURATION_MINUTES,
  NORMAL_TRACKING_MAX_DURATION_MS,
  NORMAL_TRACKING_TTL_SECONDS,
  SOS_LIVE_LOCATION_MAX_DURATION_HOURS,
  SOS_LIVE_LOCATION_MAX_DURATION_MS,
  YELLOW_CODE_EVENT_TTL_SECONDS,
};

