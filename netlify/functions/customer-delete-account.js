const {
  json,
  requireCustomer,
  checkPassword,
  supabaseFetch
} = require('./_util');

exports.handler = async (event) => {

  if (event.httpMethod !== 'POST') {
    return json(405, {
      error: 'Method Not Allowed'
    });
  }

  try {

    // Authenticate the customer.

    const auth = await requireCustomer(event);

    if (!auth.ok) {
      return auth.response;
    }

    // Validate the request.

    let body;

    try {
      body = JSON.parse(event.body || '{}');
    } catch (_) {
      return json(400, {
        error: 'Invalid request.'
      });
    }

    const password = body?.password;

    if (body?.confirm !== true) {
      return json(400, {
        error: 'Please confirm that you want to permanently delete your account.'
      });
    }

    if (
      typeof password !== 'string' ||
      !password.length ||
      password.length > 1024
    ) {
      return json(400, {
        error: 'Please enter your current password.'
      });
    }

    // Retrieve the authenticated customer.

    const customerId = encodeURIComponent(
      auth.customerId
    );

    const rows = await supabaseFetch(
      `customers?id=eq.${customerId}` +
      '&select=id,active,password_hash'
    );

    const customer = rows?.[0];

    if (!customer || !customer.active) {
      return json(401, {
        error: 'This account is no longer active.'
      });
    }

    // Atomically reserve a password attempt.

    const attempt = await supabaseFetch(
      'rpc/makka_reserve_delete_attempt',
      {
        method: 'POST',
        body: JSON.stringify({
          p_customer_id: customer.id,
          p_password_hash: customer.password_hash
        })
      }
    );

    if (attempt === 'locked') {
      return json(429, {
        error: 'Too many password attempts. Please try again after 15 minutes or reset your password.'
      });
    }

    if (
      attempt !== 'allowed' &&
      attempt !== 'last_attempt'
    ) {
      return json(409, {
        error: 'Your account has changed. Please sign in again.'
      });
    }

    // Verify the current password.

    if (!checkPassword(
      password,
      customer.password_hash
    )) {

      if (attempt === 'last_attempt') {
        return json(429, {
          error: 'Too many incorrect passwords. Your account is temporarily locked for 15 minutes.'
        });
      }

      return json(403, {
        error: 'Incorrect password.'
      });
    }

    // Permanently delete the authenticated account.
    // Preserve existing orders and financial records.

    const deleted = await supabaseFetch(
      'rpc/makka_delete_customer_account',
      {
        method: 'POST',
        body: JSON.stringify({
          p_customer_id: customer.id,
          p_password_hash: customer.password_hash
        })
      }
    );

    if (deleted !== true) {
      return json(409, {
        error: 'Unable to delete your account. Please sign in again and retry.'
      });
    }

    return json(200, {
      ok: true,
      deleted: true,
      message: 'Your Makka Halal Meat account has been permanently deleted.'
    });

  } catch (_) {

    console.error(
      'Customer account deletion failed.'
    );

    return json(500, {
      error: 'Unable to delete your account right now. Please try again later.'
    });

  }

};
