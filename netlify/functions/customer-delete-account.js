const {
  json,
  requireCustomer,
  checkPassword,
  supabaseFetch
} = require('./_util');

exports.handler = async (event) => {

  // Only accept POST requests.

  if (event.httpMethod !== 'POST') {
    return json(405, {
      error: 'Method Not Allowed'
    });
  }

  try {

    // Verify the customer's current session.

    const auth = await requireCustomer(event);

    if (!auth.ok) {
      return auth.response;
    }

    // Validate request body.

    let body;

    try {
      body = JSON.parse(event.body || '{}');
    } catch (_) {
      return json(400, {
        error: 'Invalid request.'
      });
    }

    const password = body?.password;
    const confirmed = body?.confirm === true;

    // Require explicit deletion confirmation.

    if (!confirmed) {
      return json(400, {
        error: 'Please confirm that you want to permanently delete your account.'
      });
    }

    // Require the current account password.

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

    const customerId = encodeURIComponent(auth.customerId);

    const rows = await supabaseFetch(
      `customers?id=eq.${customerId}` +
      '&select=id,active,password_hash,locked_until'
    );

    const customer = rows?.[0];

    if (!customer || !customer.active) {
      return json(401, {
        error: 'This account is no longer active.'
      });
    }

    // Respect existing account lockouts.

    if (
      customer.locked_until &&
      new Date(customer.locked_until).getTime() > Date.now()
    ) {
      return json(429, {
        error: 'Your account is temporarily locked. Please try again later.'
      });
    }

    // Verify the password.

    if (!checkPassword(password, customer.password_hash)) {
      return json(403, {
        error: 'Incorrect password.'
      });
    }

    // Execute the secure Supabase deletion function.
    //
    // The database function:
    // 1. Confirms the password hash has not changed.
    // 2. Disconnects existing orders.
    // 3. Deletes marketing preferences.
    // 4. Permanently deletes the customer account.
    //
    // All database changes occur in one transaction.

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

    // Account deletion successful.

    return json(200, {
      ok: true,
      deleted: true,
      message: 'Your Makka Halal Meat account has been permanently deleted.'
    });

  } catch (_) {

    // Do not log passwords or personal customer data.

    console.error('Customer account deletion failed.');

    return json(500, {
      error: 'Unable to delete your account right now. Please try again later.'
    });

  }

};
