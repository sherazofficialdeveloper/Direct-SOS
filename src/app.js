const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');

const env = require('./config/env');
const requestLogger = require('./middlewares/requestLogger');
const { correlationIdMiddleware } = require('./middlewares/requestLogger');
const { apiLimiter } = require('./middlewares/rateLimiter');
const notFoundHandler = require('./middlewares/notFoundHandler');
const errorHandler = require('./middlewares/errorHandler');
const routes = require('./routes');

const app = express();

// Trust the first proxy hop (e.g. load balancer) so req.ip / rate limiting
// and secure cookies behave correctly in production.
app.set('trust proxy', 1);
app.use(correlationIdMiddleware);

// --- Security & parsing middleware ---
// The only deviation from helmet's defaults: allow the public emergency
// page (see the "/e" section below) to embed an OpenStreetMap iframe for
// the live/last-known location — no API key, no new map library, just a
// same-origin script fetching from our own JSON API and one iframe pointed
// at openstreetmap.org. Everything else (script-src, img-src, etc.) stays
// locked to 'self', which the emergency page's own JS/CSS/media already
// satisfy without any further relaxation.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'frame-src': ["'self'", 'https://www.openstreetmap.org'],
      },
    },
  })
);
// `credentials: true` tells browsers to allow cookies/HTTP-auth on
// cross-origin requests — this API doesn't use cookies (auth is a
// Bearer token in the Authorization header, which CORS credentials mode
// doesn't gate at all), and combining a wildcard origin with
// credentials is invalid per the Fetch spec anyway (browsers reject
// it). Only enable it when a specific origin is actually configured.
const isWildcardOrigin = env.clientOrigins.includes('*');
app.use(
  cors({
    origin: env.clientOrigins.length === 1 ? env.clientOrigins[0] : env.clientOrigins,
    credentials: !isWildcardOrigin,
  })
);
app.use(compression());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// --- Observability ---
if (env.nodeEnv !== 'test') {
  app.use(requestLogger);
}

// --- Android Digital Asset Links & Public Invitation / Reset Web Routes ---
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.directsos.app',
        sha256_cert_fingerprints: [
          '34:A1:FD:9C:68:E9:2E:15:6E:D0:DE:8D:56:70:4F:5C:1C:ED:63:F7:FC:CD:EB:CB:C4:27:87:35:61:72:2F:98',
        ],
      },
    },
  ]);
});

const invitationController = require('./modules/invitations/invitation.controller');
app.get('/invite', invitationController.landingPage);

const resetPasswordPagePath = path.join(__dirname, 'public/reset-password');
app.get('/reset-password', (req, res) => {
  res.sendFile(path.join(resetPasswordPagePath, 'index.html'));
});
app.use('/reset-password', express.static(resetPasswordPagePath));

// --- Public emergency webpage ---
// Deliberately separate from "/api": this serves the static HTML/CSS/JS
// shell for the public emergency link (EMERGENCY_LINK_BASE_URL points
// to the configured public /e/<token> route). The page itself is a thin
// client that calls the existing GET /api/emergency/:token JSON endpoint
// for data — this route never touches the database directly.
const emergencyPagePath = path.join(__dirname, 'public/emergency');
app.use('/e', express.static(emergencyPagePath));
// Any /e/<token> that doesn't match a static asset above (styles.css,
// app.js) is the SPA shell; the token itself is parsed client-side from
// the URL and resolved through the JSON API, not read here.
app.get('/e/:token', (req, res) => {
  res.sendFile(path.join(emergencyPagePath, 'index.html'));
});

// --- Rate limiting (applies to all API routes) ---
app.use('/api', apiLimiter);

// --- Routes ---
app.use('/api', routes);

// --- 404 + centralized error handling (must be last) ---
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
