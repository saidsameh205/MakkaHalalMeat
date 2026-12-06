const crypto = require('crypto');
const { json, supabaseFetch, generateResetToken, hashResetToken, isValidEmail } = require('./_util');

const RESET_WINDOW_MINUTES = 30;
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'support@makkahalalmeat.com';
const SITE = 'https://makkahalalmeat.com';
const GENERIC_MESSAGE = 'If that email has an account, a reset link may arrive shortly. Please check your inbox and spam folder. If you need help, contact the store.';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

function brandedEmail({ title, preheader, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;padding:0;background:#F6F3EE;font-family:'Helvetica Neue',Arial,sans-serif;}
.wrap{max-width:520px;margin:32px auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,.08);}
.header{background:#C0272D;padding:28px 32px;text-align:center;}
.header h1{margin:0;color:#fff;font-size:1.25rem;letter-spacing:-.01em;}
.header p{margin:4px 0 0;color:rgba(255,255,255,.8);font-size:.82rem;}
.body{padding:32px;}
.body p{margin:0 0 16px;color:#3a3028;font-size:.95rem;line-height:1.6;}
.btn{display:inline-block;background:#C0272D;color:#fff !important;text-decoration:none;padding:13px 28px;border-radius:999px;font-weight:700;font-size:.95rem;margin:8px 0 16px;}
.footer{background:#F6F3EE;padding:20px 32px;text-align:center;color:#9A8F84;font-size:.78rem;line-height:1.5;}
.footer a{color:#9A8F84;}
.divider{border:none;border-top:1px solid #F0EBE4;margin:24px 0;}
</style></head>
<body>
<div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(preheader || title)}</div>
<div class="wrap">
<div class="header"><h1>★ Makka Halal Meat</h1><p>431 N Indian Creek Dr, Clarkston, GA 30021</p></div>
<div class="body">${bodyHtml}</div>
<div class="footer"><p>Makka Halal Meat, Inc. · 431 N Indian Creek Dr, Clarkston, GA 30021<br>
📞 404-297-0008 · Tue–Sun 11 AM–6:30 PM · Monday closed</p>
<p>Questions? Reply to this email or contact us at <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}">${escapeHtml(SUPPORT_EMAIL)}</a></p></div>
</div></body></html>`;
}

// Only the password-reset handler can call the actual delivery function.
async function deliverResetEmail(to, bodyHtml) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM || `Makka Halal Meat <${SUPPORT_EMAIL}>`;
  const subject = 'Reset your Makka Halal Meat password';
  if (!apiKey) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, reply_to: SUPPORT_EMAIL,
        html: brandedEmail({ title: subject, preheader: subject, bodyHtml }) }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) console.error('Password reset email rejected:', res.status);
    return res.ok;
  } catch (_) {
    console.error('Password reset email delivery request failed');
    return false;
  }
}

// Preserve the old export so importing functions do not crash. Other email
// categories are intentionally disabled for v1.0 (including support emails).
async function sendEmail() {
  return { sent: false, reason: 'email_disabled' };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  let b;
  try { b = JSON.parse(event.body || '{}'); }
  catch (_) { return json(400, { error: 'Invalid request.' }); }
  const email = String(b?.email || '').trim();
  if (email.length > 254 || !isValidEmail(email)) return json(400, { error: 'Enter a valid email address.' });
  const generic = () => json(200, { ok: true, message: GENERIC_MESSAGE });
  if (!process.env.RESEND_API_KEY) {
    return json(503, { error: 'Password recovery is temporarily unavailable. Please contact the store.' });
  }
  try {
    const emailKey = email.toLowerCase();
    const rows = await supabaseFetch(`customers?email_key=eq.${encodeURIComponent(emailKey)}&select=id,email,name,active`);
    const person = rows?.[0];
    if (!person || !person.active) return generic();

    // The database serializes reservations and counts attempts before sending.
    const recipientKey = crypto.createHash('sha256').update(emailKey).digest('hex');
    const allowed = await supabaseFetch('rpc/makka_reserve_reset_email', {
      method: 'POST', body: JSON.stringify({ p_recipient_key: recipientKey })
    });
    if (allowed !== true) return generic();

    const token = generateResetToken();
    const expires = new Date(Date.now() + RESET_WINDOW_MINUTES * 60000).toISOString();
    const tokenHash = hashResetToken(token);
    const saved = await supabaseFetch(`customers?id=eq.${encodeURIComponent(person.id)}&active=eq.true`, {
      method: 'PATCH', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ reset_token_hash: tokenHash, reset_token_expires: expires })
    });
    if (!saved?.length) return generic();
    const resetUrl = `${SITE}/?reset=${encodeURIComponent(token)}&email=${encodeURIComponent(person.email)}`;
    const accepted = await deliverResetEmail(person.email, `
      <p>Hi${person.name ? ' <strong>' + escapeHtml(person.name) + '</strong>' : ''},</p>
      <p>We received a request to reset the password for your Makka Halal Meat account.</p>
      <p>Tap the button below to set a new password. This link works for <strong>${RESET_WINDOW_MINUTES} minutes</strong> and can only be used once.</p>
      <p style="text-align:center;"><a class="btn" href="${escapeHtml(resetUrl)}">Reset my password</a></p>
      <hr class="divider"><p style="font-size:.82rem;color:#9A8F84;">If you didn't request this, you can safely ignore this email.</p>`);
    if (!accepted) console.error('Password reset email not confirmed by provider');
    // Identical responses for existing, missing, rate-limited and failed accounts.
    // Never claim that a message was delivered.
    return generic();
  } catch (_) {
    console.error('Password reset request could not be processed');
    return generic();
  }
};
module.exports.sendEmail = sendEmail;
module.exports.brandedEmail = brandedEmail;
