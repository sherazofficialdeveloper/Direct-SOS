const invitationService = require('./invitation.service');
const asyncHandler = require('../../utils/asyncHandler');
const ApiResponse = require('../../utils/ApiResponse');
const httpStatus = require('../../constants/httpStatus');
const env = require('../../config/env');

const createInvitation = asyncHandler(async (req, res) => {
  const result = await invitationService.createInvitation(req.body, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.CREATED,
    message: 'Invitation created',
    data: result,
  });
});

const listInvitations = asyncHandler(async (req, res) => {
  const result = await invitationService.listInvitations(req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Invitations retrieved',
    data: result,
  });
});

const resendInvitation = asyncHandler(async (req, res) => {
  const result = await invitationService.resendInvitation(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Invitation resent',
    data: { invitation: result },
  });
});

const resendAllPending = asyncHandler(async (req, res) => {
  const result = await invitationService.resendAllPendingInvitations(req.body || req.query, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Pending invitations processed',
    data: result,
  });
});

const revokeInvitation = asyncHandler(async (req, res) => {
  const result = await invitationService.revokeInvitation(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Invitation revoked',
    data: { invitation: result },
  });
});

const deleteInvitation = asyncHandler(async (req, res) => {
  const result = await invitationService.deleteInvitation(req.params.id, req.user);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Invitation deleted',
    data: result,
  });
});

const verifyInvitation = asyncHandler(async (req, res) => {
  const result = await invitationService.verifyInvitationToken(req.query.token);
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Invitation is valid',
    data: result,
  });
});

const acceptInvitation = asyncHandler(async (req, res) => {
  const headerPlatform = String(req.headers['x-directsos-client'] || '').trim().toLowerCase();
  const result = await invitationService.acceptInvitation(req.body, {
    clientPlatform: req.body.clientPlatform || headerPlatform || '',
  });
  ApiResponse.send(res, {
    statusCode: httpStatus.OK,
    message: 'Account activated successfully',
    data: result,
  });
});

const landingPage = asyncHandler(async (req, res) => {
  const token = String(req.query.token || '').trim();
  const deepLink = `directsos://invite?token=${encodeURIComponent(token)}`;
  let info = null;
  let errorMsg = '';
  try {
    info = await invitationService.verifyInvitationToken(token);
  } catch (err) {
    errorMsg = err.message || 'Invalid or expired invitation';
  }

  const escapeHtml = (v) =>
    String(v || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Direct SOS — Mobile App Invitation</title>
  <style>
    body{font-family:Arial,sans-serif;background:#F4F4F5;color:#18181B;margin:0;padding:24px;}
    .card{max-width:520px;margin:24px auto;background:#fff;border-radius:14px;padding:24px;box-shadow:0 4px 16px rgba(0,0,0,.08);}
    .btn{display:inline-block;background:#E4002B;color:#fff;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold;margin:8px 8px 0 0;}
    .btn-sec{background:#18181B;}
  </style>
</head>
<body>
  <div class="card">
    <h2 style="color:#E4002B;margin-top:0;">Direct SOS Invitation</h2>
    ${errorMsg
      ? `<p style="color:#B91C1C;"><strong>${escapeHtml(errorMsg)}</strong></p>`
      : `<p>Organization: <strong>${escapeHtml(info.organizationName)}</strong><br/>Role: <strong>${escapeHtml(info.intendedRole)}</strong></p>
         <p><strong>Direct SOS is not installed or could not be opened automatically on this device.</strong></p>
         <p>Please install the Direct SOS mobile app first, then open the invitation link again to activate your account.</p>
         <p>
           <a class="btn" href="${escapeHtml(deepLink)}">Open Direct SOS App</a>
           <a class="btn btn-sec" href="${escapeHtml(env.appLinks.playStoreUrl)}">Install on Google Play</a>
           <a class="btn btn-sec" href="${escapeHtml(env.appLinks.appStoreUrl)}">Install on App Store</a>
         </p>
         <p style="font-size:13px;color:#52525B;">After installing Direct SOS, tap "Open Direct SOS App" or re-open this invitation link from your email.</p>`}
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(info ? httpStatus.OK : httpStatus.BAD_REQUEST).send(html);
});

module.exports = {
  createInvitation,
  listInvitations,
  resendInvitation,
  resendAllPending,
  revokeInvitation,
  deleteInvitation,
  verifyInvitation,
  acceptInvitation,
  landingPage,
};

