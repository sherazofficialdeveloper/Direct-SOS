function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripCrLf(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function renderBrandedLayout({ title, subtitle, innerHtml }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F4F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#18181B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#FFFFFF;border-radius:12px;overflow:hidden;border:1px solid #E4E4E7;">
          <tr>
            <td style="background-color:#E4002B;padding:18px 24px;">
              <div style="color:#FFFFFF;font-size:18px;font-weight:700;letter-spacing:0.2px;">dot SOS</div>
              ${subtitle ? `<div style="color:#FFE4E6;font-size:12px;margin-top:4px;">${escapeHtml(subtitle)}</div>` : ''}
            </td>
          </tr>
          <tr>
            <td style="padding:24px;font-size:14px;line-height:1.6;color:#27272A;">
              ${innerHtml}
            </td>
          </tr>
          <tr>
            <td style="background-color:#FAFAFA;padding:14px 24px;border-top:1px solid #E4E4E7;font-size:12px;color:#71717A;">
              dot SOS Safety Platform &middot; Automated security notification. Please do not share private links or credentials.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
}

function userInvitationTemplate({
  organizationName,
  fullName,
  universalUrl,
  deepLinkUrl,
  playStoreUrl,
  appStoreUrl,
  expiresAt,
}) {
  const safeOrg = stripCrLf(organizationName);
  const safeName = stripCrLf(fullName);
  const expiryIso = new Date(expiresAt).toISOString();
  const greeting = safeName ? `Hello ${safeName},` : 'Hello,';

  const subject = `dot SOS Invitation — Join ${safeOrg} (User)`;
  const body = [
    greeting,
    '',
    `You have been invited to join ${safeOrg} on dot SOS as a User.`,
    '',
    `Invitation Link: ${universalUrl}`,
    `Mobile App Link: ${deepLinkUrl}`,
    '',
    `This single-use invitation expires in 24 hours (${expiryIso}).`,
    'For your security, no password is included in this email. Activation is available only inside the dot SOS mobile application (Android or iOS).',
    `1. If dot SOS is already installed, open the link above to set your password inside the app.`,
    `2. If dot SOS is not installed:\n   - Android (Google Play): ${playStoreUrl}\n   - iOS (App Store): ${appStoreUrl}`,
    `3. After installation, open this invitation link again to complete activation.`,
    '',
    'dot SOS Security Team',
  ].join('\n');

  const innerHtml = `
    <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 16px;">You have been invited to join <strong>${escapeHtml(safeOrg)}</strong> on <strong>dot SOS</strong> as a <strong>User</strong>.</p>
    <p style="margin:0 0 20px;">
      <a href="${escapeHtml(universalUrl)}" style="display:inline-block;background-color:#E4002B;color:#FFFFFF;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700;">Accept dot SOS Invitation</a>
    </p>
    <p style="margin:0 0 12px;font-size:13px;color:#52525B;">
      <strong>Valid for 24 hours</strong> (expires ${escapeHtml(expiryIso)}). Single-use link. No password is included in this email.
    </p>
    <div style="background-color:#F4F4F5;border-radius:8px;padding:12px 14px;font-size:13px;color:#3F3F46;">
      <strong>Mobile App Required:</strong> User accounts can only be activated inside the dot SOS mobile app.<br/>
      Android: <a href="${escapeHtml(playStoreUrl)}">Google Play</a> &middot; iOS: <a href="${escapeHtml(appStoreUrl)}">App Store</a><br/>
      After installing the app, open this invitation link again.
    </div>
  `;

  return {
    subject,
    body,
    html: renderBrandedLayout({
      title: subject,
      subtitle: `${safeOrg} · Mobile App Invitation`,
      innerHtml,
    }),
  };
}

function peopleLeaderInvitationTemplate({
  organizationName,
  fullName,
  universalUrl,
  deepLinkUrl,
  webPortalUrl,
  expiresAt,
}) {
  const safeOrg = stripCrLf(organizationName);
  const safeName = stripCrLf(fullName);
  const expiryIso = new Date(expiresAt).toISOString();
  const greeting = safeName ? `Hello ${safeName},` : 'Hello,';
  const tokenMatch = /token=([^&#]+)/.exec(universalUrl || '');
  const webLink = tokenMatch ? `${webPortalUrl}/invite?token=${tokenMatch[1]}` : webPortalUrl;

  const subject = `dot SOS Invitation — Join ${safeOrg} (People Leader)`;
  const body = [
    greeting,
    '',
    `You have been invited to join ${safeOrg} on dot SOS as a People Leader.`,
    '',
    `Invitation Link: ${universalUrl}`,
    `Mobile App Link: ${deepLinkUrl}`,
    `Web Portal Link: ${webLink}`,
    '',
    `This single-use invitation expires in 24 hours (${expiryIso}).`,
    'For your security, no password is included in this email. You will create your own password during activation.',
    '',
    'dot SOS Security Team',
  ].join('\n');

  const innerHtml = `
    <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 16px;">You have been invited to join <strong>${escapeHtml(safeOrg)}</strong> on <strong>dot SOS</strong> as a <strong>People Leader</strong>.</p>
    <p style="margin:0 0 20px;">
      <a href="${escapeHtml(universalUrl)}" style="display:inline-block;background-color:#E4002B;color:#FFFFFF;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700;">Accept People Leader Invitation</a>
    </p>
    <p style="margin:0 0 12px;font-size:13px;color:#52525B;">
      <strong>Valid for 24 hours</strong> (expires ${escapeHtml(expiryIso)}). Single-use link. No password is included in this email.
    </p>
    <div style="background-color:#F4F4F5;border-radius:8px;padding:12px 14px;font-size:13px;color:#3F3F46;">
      Mobile App Link: <code>${escapeHtml(deepLinkUrl)}</code><br/>
      Web Portal: <a href="${escapeHtml(webLink)}">${escapeHtml(webPortalUrl)}</a>
    </div>
  `;

  return {
    subject,
    body,
    html: renderBrandedLayout({
      title: subject,
      subtitle: `${safeOrg} · People Leader Invitation`,
      innerHtml,
    }),
  };
}

function monthlyReportTemplate({ organizationName, periodKey, timezone, metricsSnapshot = {} }) {
  const safeOrg = stripCrLf(organizationName);
  const safePeriod = stripCrLf(periodKey);
  const safeTz = stripCrLf(timezone);
  const subject = `dot SOS Monthly Report — ${safeOrg} (${safePeriod})`;

  const body = [
    `Attached is your consolidated dot SOS monthly safety report for ${safeOrg} covering ${safePeriod} (${safeTz}).`,
    '',
    `Summary:`,
    `- Total Incidents & Alerts: ${metricsSnapshot.totalSos ?? 0}`,
    `- Primary SOS: ${metricsSnapshot.primarySos ?? 0}`,
    `- Assistant SOS: ${metricsSnapshot.assistantSos ?? 0}`,
    `- Assistance (Non-emergency): ${metricsSnapshot.assistantSos ?? 0}`,
    `- Yellow Code: ${metricsSnapshot.yellowCodeCount ?? 0}`,
    `- Welfare Check: ${metricsSnapshot.welfareCheckCount ?? 0}`,
    `- Check-Ins: ${metricsSnapshot.checkInCount ?? 0}`,
    '',
    'dot SOS Reporting Service',
  ].join('\n');

  const innerHtml = `
    <p style="margin:0 0 14px;">Attached is your consolidated <strong>dot SOS</strong> monthly safety report for <strong>${escapeHtml(safeOrg)}</strong> covering <strong>${escapeHtml(safePeriod)}</strong> (${escapeHtml(safeTz)}).</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:13px;background-color:#FAFAFA;border:1px solid #E4E4E7;">
      <tr><td>Total Incidents &amp; Alerts</td><td align="right"><strong>${escapeHtml(metricsSnapshot.totalSos ?? 0)}</strong></td></tr>
      <tr><td>Primary SOS</td><td align="right"><strong>${escapeHtml(metricsSnapshot.primarySos ?? 0)}</strong></td></tr>
      <tr><td>Assistant SOS</td><td align="right"><strong>${escapeHtml(metricsSnapshot.assistantSos ?? 0)}</strong></td></tr>
      <tr><td>Assistance (Non-emergency)</td><td align="right"><strong>${escapeHtml(metricsSnapshot.assistantSos ?? 0)}</strong></td></tr>
      <tr><td>Yellow Code</td><td align="right"><strong>${escapeHtml(metricsSnapshot.yellowCodeCount ?? 0)}</strong></td></tr>
      <tr><td>Welfare Check</td><td align="right"><strong>${escapeHtml(metricsSnapshot.welfareCheckCount ?? 0)}</strong></td></tr>
      <tr><td>Check-Ins</td><td align="right"><strong>${escapeHtml(metricsSnapshot.checkInCount ?? 0)}</strong></td></tr>
    </table>
  `;

  return {
    subject,
    body,
    html: renderBrandedLayout({
      title: subject,
      subtitle: `${safeOrg} · Monthly Report (${safePeriod})`,
      innerHtml,
    }),
  };
}

function announcementTemplate({ organizationName, title, messageBody, senderName, senderRole }) {
  const safeOrg = stripCrLf(organizationName || 'dot SOS');
  const safeTitle = stripCrLf(title);
  const safeSender = stripCrLf(senderName || 'dot SOS Administrator');
  const safeRole = stripCrLf(senderRole || 'Administrator');
  const subject = `[dot SOS] ${safeTitle}`;

  const body = [
    `${safeTitle}`,
    `Organization: ${safeOrg}`,
    `Sent by: ${safeSender} (${safeRole})`,
    '',
    String(messageBody || '').trim(),
    '',
    'dot SOS Communications',
  ].join('\n');

  const safeBodyHtml = escapeHtml(String(messageBody || '').trim()).replace(/\r?\n/g, '<br/>');
  const innerHtml = `
    <h2 style="margin:0 0 8px;font-size:18px;color:#18181B;">${escapeHtml(safeTitle)}</h2>
    <p style="margin:0 0 16px;font-size:12px;color:#71717A;">Organization: <strong>${escapeHtml(safeOrg)}</strong> &middot; From: ${escapeHtml(safeSender)} (${escapeHtml(safeRole)})</p>
    <div style="margin:0;white-space:normal;color:#27272A;">${safeBodyHtml}</div>
  `;

  return {
    subject,
    body,
    html: renderBrandedLayout({
      title: subject,
      subtitle: `${safeOrg} · Announcement`,
      innerHtml,
    }),
  };
}

function passwordResetTemplate({ fullName, username, resetUrl, deepLinkUrl, expiresAt }) {
  const safeName = stripCrLf(fullName || username || 'there');
  const expiresLabel = expiresAt ? new Date(expiresAt).toLocaleString() : '1 hour';
  const subject = 'dot SOS — Password Reset Request';
  const body = [
    `Hello ${safeName},`,
    '',
    'We received a request to reset your dot SOS password.',
    '',
    `Reset link (valid until ${expiresLabel}): ${resetUrl}`,
    deepLinkUrl ? `Mobile app link: ${deepLinkUrl}` : '',
    '',
    'If you did not request a password reset, you can safely ignore this email.',
  ].filter(Boolean).join('\n');

  const innerHtml = `
    <p style="margin:0 0 12px;">Hello <strong>${escapeHtml(safeName)}</strong>,</p>
    <p style="margin:0 0 16px;">We received a request to reset your <strong>dot SOS</strong> account password.</p>
    <p style="margin:0 0 18px;">
      <a href="${escapeHtml(resetUrl)}" style="display:inline-block;background-color:#E4002B;color:#FFFFFF;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:8px;">
        Reset Password
      </a>
    </p>
    <p style="margin:0 0 8px;font-size:12px;color:#52525B;">This single-use link expires on <strong>${escapeHtml(expiresLabel)}</strong>.</p>
    ${deepLinkUrl ? `<p style="margin:0 0 8px;font-size:12px;color:#52525B;">dot SOS app link: <a href="${escapeHtml(deepLinkUrl)}" style="color:#E4002B;">${escapeHtml(deepLinkUrl)}</a></p>` : ''}
    <p style="margin:12px 0 0;font-size:12px;color:#71717A;">If you did not request this change, you can safely ignore this email.</p>
  `;

  return {
    subject,
    body,
    html: renderBrandedLayout({
      title: subject,
      subtitle: 'Password Reset',
      innerHtml,
    }),
  };
}

module.exports = {
  escapeHtml,
  stripCrLf,
  userInvitationTemplate,
  peopleLeaderInvitationTemplate,
  monthlyReportTemplate,
  announcementTemplate,
  passwordResetTemplate,
};

