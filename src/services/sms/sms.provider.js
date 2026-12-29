const env = require('../../config/env');
const logger = require('../../config/logger');

function isConfigured() {
  return env.sms.provider === 'twilio'
    && Boolean(env.sms.accountSid)
    && Boolean(env.sms.authToken)
    && Boolean(env.sms.fromNumber);
}

async function sendSms({to, body}) {
  if (!isConfigured()) {
    return {status: 'unsupported', error: 'SMS provider credentials are not configured'};
  }
  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.sms.accountSid)}/Messages.json`;
  const credentials = Buffer.from(`${env.sms.accountSid}:${env.sms.authToken}`).toString('base64');
  const form = new URLSearchParams({To: to, From: env.sms.fromNumber, Body: body});
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.message || `SMS provider returned HTTP ${response.status}`);
    }
    return {status: 'sent', providerMessageId: payload.sid || null};
  } catch (error) {
    logger.warn('SMS provider dispatch failed', {error: error.message, to});
    throw error;
  }
}

module.exports = {sendSms, isConfigured};
