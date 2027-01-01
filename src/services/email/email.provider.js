const nodemailer = require('nodemailer');
const logger = require('../../config/logger');
const env = require('../../config/env');

function isPlaceholder(value) {
  return !value || /YOUR_|CHANGE_ME|example\.com|placeholder|your_/i.test(String(value));
}

function stripHeaderInjection(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function normalizeFromAddress(rawFrom) {
  const cleaned = stripHeaderInjection(rawFrom);
  if (!cleaned) return '';
  if (cleaned.includes('<') && cleaned.includes('>')) return cleaned;
  const match = /^(.+?)\s+([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/.exec(cleaned);
  if (match) {
    return `${match[1].trim()} <${match[2].trim()}>`;
  }
  return cleaned;
}

function isValidRecipientEmail(value) {
  const email = stripHeaderInjection(value);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !isPlaceholder(email);
}

function isConfigured() {
  const provider = String(env.email.provider || 'smtp').toLowerCase();
  if (provider === 'resend') {
    return !isPlaceholder(env.email.resendApiKey) && !isPlaceholder(env.email.from);
  }
  return !isPlaceholder(env.email.host) && !isPlaceholder(env.email.user) && !isPlaceholder(env.email.password);
}

let emailRuntimeStatus = isConfigured() ? 'healthy' : 'unconfigured';
let lastFailureError = null;
let lastFailureAt = null;

function getHealthStatus() {
  const configured = isConfigured();
  const provider = String(env.email.provider || 'smtp').toLowerCase();
  const warnings = [];
  if (!configured) {
    warnings.push(`Email provider (${provider}) is not configured in environment variables.`);
  }
  return {
    provider,
    configured,
    status: configured ? emailRuntimeStatus : 'unconfigured',
    lastError: lastFailureError,
    lastFailureAt,
    warnings,
  };
}

let cachedTransporter = null;
function getTransporter() {
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: env.email.host,
      port: env.email.port,
      secure: env.email.port === 465,
      auth: { user: env.email.user, pass: env.email.password },
      connectionTimeout: 30000,
      greetingTimeout: 30000,
      socketTimeout: 120000,
    });
  }
  return cachedTransporter;
}

async function sendViaResend({ to, subject, body, html, attachments }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const payloadBody = {
      from: env.email.from,
      from: normalizeFromAddress(env.email.from),
      to: [to],
      subject,
      text: body,
    };
    if (html) {
      payloadBody.html = html;
    }
    if (Array.isArray(attachments) && attachments.length > 0) {
      payloadBody.attachments = attachments.map((att) => ({
        filename: att.filename,
        content: Buffer.isBuffer(att.content) ? att.content.toString('base64') : String(att.content || ''),
      }));
    }
    const response = await fetch(`${String(env.email.resendBaseUrl).replace(/\/$/, '')}/emails`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.email.resendApiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payloadBody),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload?.message || payload?.name || `Resend HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return { status: 'sent', providerMessageId: payload?.id || null, response: null };
  } finally {
    clearTimeout(timeout);
  }
}

async function send({ to, subject, body, html, attachments }) {
  const safeTo = stripHeaderInjection(to);
  const safeSubject = stripHeaderInjection(subject);

  if (!isValidRecipientEmail(safeTo)) {
    const error = new Error('Email recipient is missing, malformed, or a placeholder address');
    error.code = 'EMAIL_INVALID_RECIPIENT';
    logger.warn('Email send rejected because the recipient is invalid', {
      provider: env.email.provider,
      subject: safeSubject,
    });
    throw error;
  }

  if (!isConfigured()) {
    logger.warn('Email provider is not configured', { provider: env.email.provider, to: safeTo, subject: safeSubject });
    return { status: 'unsupported', error: 'Email provider is not configured' };
  }

  try {
    if (String(env.email.provider || 'smtp').toLowerCase() === 'resend') {
      const resendResult = await sendViaResend({ to: safeTo, subject: safeSubject, body, html, attachments });
      emailRuntimeStatus = 'healthy';
      return resendResult;
    }

    const transporter = getTransporter();
    const mailOptions = {
      from: normalizeFromAddress(env.email.from),
      to: safeTo,
      subject: safeSubject,
      text: body,
    };
    if (html) {
      mailOptions.html = html;
    }
    if (Array.isArray(attachments) && attachments.length > 0) {
      mailOptions.attachments = attachments.map((att) => ({
        filename: att.filename,
        content: att.content,
        contentType: att.contentType,
      }));
    }
    const info = await transporter.sendMail(mailOptions);
    emailRuntimeStatus = 'healthy';
    return { status: 'sent', providerMessageId: info.messageId, response: info.response || null };
  } catch (err) {
    emailRuntimeStatus = 'unavailable';
    lastFailureError = err.message || 'Email delivery failed';
    lastFailureAt = new Date().toISOString();
    logger.warn('Email send failed', { provider: env.email.provider, to: safeTo, subject: safeSubject, error: err.message });
    throw err;
  }
}

module.exports = { send, isConfigured, getHealthStatus, isValidRecipientEmail, stripHeaderInjection };
