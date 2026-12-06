const crypto = require('crypto');

const {
  json,
  supabaseFetch,
  generateResetToken,
  hashResetToken,
  isValidEmail
} = require('./_util');

const RESET_WINDOW_MINUTES = 30;

const SUPPORT_EMAIL =
  process.env.SUPPORT_EMAIL ||
  'support@makkahalalmeat.com';

const SITE = 'https://makkahalalmeat.com';

const LOGO_URL =
  process.env.RESEND_LOGO_URL ||
  `${SITE}/makka-logo-email.png`;

const GENERIC_MESSAGE =
  'If that email has an account, a reset link may arrive shortly. Please check your inbox and spam folder. If you need help, contact the store.';

// ==========================================
// HTML SECURITY
// ==========================================

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);
}

// ==========================================
// MAKKA EMAIL TEMPLATE
// ==========================================

function brandedEmail({ title, preheader, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="en">

<head>
  <meta charset="UTF-8">

  <meta
    name="viewport"
    content="width=device-width,initial-scale=1"
  >

  <meta name="color-scheme" content="light">

  <meta
    name="supported-color-schemes"
    content="light"
  >

  <title>${escapeHtml(title)}</title>

  <style>

    body {
      margin: 0;
      padding: 0;
      background: #FAF5EA;
      font-family: Arial, Helvetica, sans-serif;
    }

    table {
      border-collapse: collapse;
    }

    img {
      display: block;
      border: 0;
      outline: none;
      text-decoration: none;
    }

    a[x-apple-data-detectors] {
      color: inherit !important;
      text-decoration: none !important;
    }

    @media only screen and (max-width: 600px) {

      .email-content {
        padding: 26px 20px !important;
      }

      .email-footer {
        padding: 20px !important;
      }

    }

  </style>

</head>

<body style="
  margin:0;
  padding:0;
  background:#FAF5EA;
  font-family:Arial,Helvetica,sans-serif;
">

<!-- EMAIL PREVIEW TEXT -->

<div style="
  display:none;
  max-height:0;
  overflow:hidden;
  opacity:0;
  font-size:1px;
  line-height:1px;
  color:#FAF5EA;
">
  ${escapeHtml(preheader || title)}
</div>

<!-- OUTER EMAIL BACKGROUND -->

<table
  role="presentation"
  width="100%"
  cellpadding="0"
  cellspacing="0"
  border="0"
  bgcolor="#FAF5EA"
>

<tr>

<td
  align="center"
  style="padding:24px 12px;"
>

<!-- MAIN EMAIL CARD -->

<table
  role="presentation"
  width="100%"
  cellpadding="0"
  cellspacing="0"
  border="0"
  style="
    max-width:600px;
    background:#FFFFFF;
    border:1px solid #E8DFCF;
    border-radius:18px;
    overflow:hidden;
  "
>

<!-- ====================================== -->
<!-- FULL-WIDTH MAKKA LOGO HEADER            -->
<!-- ====================================== -->

<tr>

<td
  align="center"
  bgcolor="#700012"
  style="
    padding:0;
    margin:0;
    font-size:0;
    line-height:0;
    border-radius:17px 17px 0 0;
  "
>

<img
  src="${escapeHtml(LOGO_URL)}"
  width="600"
  alt="Makka Halal Meat"
  style="
    display:block;
    width:100%;
    max-width:600px;
    height:auto;
    padding:0;
    margin:0;
    border:0;
    outline:none;
    border-radius:17px 17px 0 0;
    color:#F3D98B;
    font-family:Arial,Helvetica,sans-serif;
    font-size:24px;
    line-height:30px;
  "
>

</td>

</tr>

<!-- GOLD DIVIDER -->

<tr>

<td
  bgcolor="#C9A24B"
  height="4"
  style="
    height:4px;
    padding:0;
    margin:0;
    font-size:0;
    line-height:0;
  "
>
  &nbsp;
</td>

</tr>

<!-- ====================================== -->
<!-- EMAIL BODY                             -->
<!-- ====================================== -->

<tr>

<td
  class="email-content"
  style="
    padding:36px 32px 20px;
    font-family:Arial,Helvetica,sans-serif;
    font-size:16px;
    line-height:1.65;
    color:#3A322B;
  "
>

${bodyHtml}

</td>

</tr>

<!-- ====================================== -->
<!-- CUSTOMER SUPPORT                       -->
<!-- ====================================== -->

<tr>

<td
  class="email-footer"
  style="padding:8px 32px 30px;"
>

<div style="
  border-top:1px solid #E8DFCF;
  margin-bottom:20px;
"></div>

<div style="
  font-family:Arial,Helvetica,sans-serif;
  font-size:13px;
  line-height:1.7;
  color:#6F675E;
">

<strong style="
  color:#650914;
  font-size:14px;
">
  Need help?
</strong>

<br>

Email us at

<a
  href="mailto:${escapeHtml(SUPPORT_EMAIL)}"
  style="
    color:#650914 !important;
    text-decoration:none;
    font-weight:600;
  "
>
  ${escapeHtml(SUPPORT_EMAIL)}
</a>

<br>

Call us at

<a
  href="tel:4042970008"
  style="
    color:#650914 !important;
    text-decoration:none;
    font-weight:600;
  "
>
  404-297-0008
</a>

<br><br>

Tuesday to Sunday: 11:00 AM – 6:30 PM

<br>

Monday: Closed

</div>

</td>

</tr>

<!-- ====================================== -->
<!-- EMAIL FOOTER                           -->
<!-- ====================================== -->

<tr>

<td
  align="center"
  bgcolor="#F6F0E4"
  style="
    padding:24px 20px;
    border-top:1px solid #E8DFCF;
    border-radius:0 0 17px 17px;
    font-family:Arial,Helvetica,sans-serif;
    color:#6F675E;
    font-size:12px;
    line-height:1.7;
  "
>

<strong style="
  color:#650914;
  font-size:14px;
">
  Makka Halal Meat, Inc.
</strong>

<br>

431 N Indian Creek Dr

<br>

Clarkston, GA 30021

<br><br>

<a
  href="${SITE}"
  style="
    color:#650914 !important;
    text-decoration:none;
    font-weight:600;
  "
>
  makkahalalmeat.com
</a>

</td>

</tr>

</table>

<!-- COPYRIGHT -->

<div style="
  font-family:Arial,Helvetica,sans-serif;
  font-size:12px;
  color:#6F675E;
  padding:18px 8px;
  text-align:center;
">

  &copy; ${new Date().getFullYear()} Makka Halal Meat.
  All rights reserved.

</div>

</td>

</tr>

</table>

</body>

</html>`;
}

// ==========================================
// RESEND PASSWORD RESET DELIVERY
// ==========================================

async function deliverResetEmail(to, bodyHtml) {

  const apiKey = process.env.RESEND_API_KEY;

  const from =
    process.env.RESEND_FROM ||
    `Makka Halal Meat <${SUPPORT_EMAIL}>`;

  const subject =
    'Reset your Makka Halal Meat password';

  if (!apiKey) {
    return false;
  }

  try {

    const res = await fetch(
      'https://api.resend.com/emails',
      {
        method: 'POST',

        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },

        body: JSON.stringify({

          from,

          to,

          subject,

          reply_to: SUPPORT_EMAIL,

          html: brandedEmail({

            title: subject,

            preheader:
              'Reset your Makka password within 30 minutes.',

            bodyHtml

          })

        }),

        signal: AbortSignal.timeout(10000)

      }
    );

    if (!res.ok) {

      console.error(
        'Password reset email rejected:',
        res.status
      );

    }

    return res.ok;

  } catch (_) {

    console.error(
      'Password reset email delivery request failed'
    );

    return false;

  }
}

// ==========================================
// DISABLE ALL OTHER SHARED EMAIL TYPES
// ==========================================

// Marketing, welcome emails, order notifications,
// refunds and support emails using this export
// remain disabled for Version 1.0.

async function sendEmail() {

  return {

    sent: false,

    reason: 'email_disabled'

  };

}

// ==========================================
// PASSWORD RESET REQUEST HANDLER
// ==========================================

exports.handler = async (event) => {

  if (event.httpMethod !== 'POST') {

    return json(405, {

      error: 'Method Not Allowed'

    });

  }

  let b;

  try {

    b = JSON.parse(event.body || '{}');

  } catch (_) {

    return json(400, {

      error: 'Invalid request.'

    });

  }

  // ========================================
  // VALIDATE CUSTOMER EMAIL
  // ========================================

  const email = String(b?.email || '').trim();

  if (
    email.length > 254 ||
    !isValidEmail(email)
  ) {

    return json(400, {

      error: 'Enter a valid email address.'

    });

  }

  // Do not reveal whether an account exists.

  const generic = () => json(200, {

    ok: true,

    message: GENERIC_MESSAGE

  });

  // ========================================
  // CHECK RESEND CONFIGURATION
  // ========================================

  if (!process.env.RESEND_API_KEY) {

    return json(503, {

      error:
        'Password recovery is temporarily unavailable. Please contact the store.'

    });

  }

  try {

    const emailKey = email.toLowerCase();

    // ======================================
    // FIND CUSTOMER ACCOUNT
    // ======================================

    const rows = await supabaseFetch(

      `customers?email_key=eq.${encodeURIComponent(emailKey)}&select=id,email,name,active`

    );

    const person = rows?.[0];

    if (!person || !person.active) {

      return generic();

    }

    // ======================================
    // EMAIL COST PROTECTION
    // ======================================

    // Limits enforced by Supabase:
    //
    // 3 attempts per customer per hour
    // 80 email attempts per day
    // 2,400 email attempts per month

    const recipientKey = crypto

      .createHash('sha256')

      .update(emailKey)

      .digest('hex');

    const allowed = await supabaseFetch(

      'rpc/makka_reserve_reset_email',

      {

        method: 'POST',

        body: JSON.stringify({

          p_recipient_key: recipientKey

        })

      }

    );

    if (allowed !== true) {

      return generic();

    }

    // ======================================
    // GENERATE SECURE RESET TOKEN
    // ======================================

    const token = generateResetToken();

    const expires = new Date(

      Date.now() +
      RESET_WINDOW_MINUTES * 60000

    ).toISOString();

    const tokenHash = hashResetToken(token);

    // Store only the hashed token in Supabase.

    const saved = await supabaseFetch(

      `customers?id=eq.${encodeURIComponent(person.id)}&active=eq.true`,

      {

        method: 'PATCH',

        headers: {

          Prefer: 'return=representation'

        },

        body: JSON.stringify({

          reset_token_hash: tokenHash,

          reset_token_expires: expires

        })

      }

    );

    if (!saved?.length) {

      return generic();

    }

    // ======================================
    // EXISTING WEBSITE RESET LINK
    // ======================================

    const resetUrl =

      `${SITE}/?reset=${encodeURIComponent(token)}&email=${encodeURIComponent(person.email)}`;

    // ======================================
    // PASSWORD RESET EMAIL CONTENT
    // ======================================

    const bodyHtml = `

      <!-- TITLE -->

      <h2 style="
        margin:0 0 22px;
        font-size:28px;
        line-height:1.3;
        font-family:Georgia,serif;
        font-weight:bold;
        color:#650914;
      ">

        Reset your password

      </h2>

      <!-- CUSTOMER GREETING -->

      <p style="margin:0 0 16px;">

        Hi${person.name

          ? ' <strong>' +
            escapeHtml(person.name) +
            '</strong>'

          : ''

        },

      </p>

      <!-- RESET INSTRUCTIONS -->

      <p style="margin:0 0 16px;">

        We received a request to reset the password
        for your Makka Halal Meat account.

      </p>

      <p style="margin:0 0 18px;">

        Tap the button below to create a new password.

        This link works for

        <strong>
          ${RESET_WINDOW_MINUTES} minutes
        </strong>

        and can only be used once.

      </p>

      <!-- GOLD PASSWORD RESET BUTTON -->

      <table
        role="presentation"
        cellpadding="0"
        cellspacing="0"
        border="0"
        align="center"
        style="margin:30px auto 30px;"
      >

        <tr>

          <td
            align="center"
            bgcolor="#C9A24B"
            style="
              border-radius:999px;
            "
          >

            <a
              href="${escapeHtml(resetUrl)}"
              target="_blank"
              style="
                display:inline-block;
                padding:16px 34px;
                font-family:Arial,Helvetica,sans-serif;
                font-size:17px;
                font-weight:700;
                color:#321B08 !important;
                text-decoration:none;
                border-radius:999px;
              "
            >

              Reset my password

            </a>

          </td>

        </tr>

      </table>

      <!-- SECURITY NOTICE -->

      <table
        role="presentation"
        width="100%"
        cellpadding="0"
        cellspacing="0"
        border="0"
      >

        <tr>

          <td style="
            background:#FAF5EA;
            border:1px solid #E8DFCF;
            border-radius:12px;
            padding:18px;
            font-size:13px;
            line-height:1.7;
            color:#6F675E;
          ">

            <strong style="color:#650914;">

              Security notice

            </strong>

            <br>

            If you didn't request this password reset,
            you can safely ignore this email.

            Your password won't change.

          </td>

        </tr>

      </table>

      <!-- SIGNATURE -->

      <p style="
        margin:24px 0 8px;
        font-size:15px;
        color:#3A322B;
      ">

        Thank you for shopping with Makka.

      </p>

      <p style="
        margin:0;
        font-weight:bold;
        color:#650914;
      ">

        The Makka Halal Meat Team

      </p>

    `;

    // ======================================
    // SEND PASSWORD RESET EMAIL
    // ======================================

    const accepted = await deliverResetEmail(

      person.email,

      bodyHtml

    );

    if (!accepted) {

      console.error(

        'Password reset email not confirmed by provider'

      );

    }

    // Never reveal whether an account exists,
    // was rate-limited, or received an email.

    return generic();

  } catch (_) {

    console.error(

      'Password reset request could not be processed'

    );

    return generic();

  }

};

// ==========================================
// PRESERVE EXISTING EXPORTS
// ==========================================

module.exports.sendEmail = sendEmail;

module.exports.brandedEmail = brandedEmail;
