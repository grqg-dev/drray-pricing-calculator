const DynamoDB = require('aws-sdk/clients/dynamodb');
const https = require('https');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const Stripe = require('stripe');
const { gateLockedRequest } = require('./lock-link');
const { isPumbleViaMakeEnabled, sendPaymentNotification } = require('./pay-notify');

const dynamodb = new DynamoDB.DocumentClient();

let cachedStripeKey = null;
let cachedStripeClient = null;

function getStripeClient(apiKey) {
  if (!apiKey) return null;
  if (cachedStripeClient && cachedStripeKey === apiKey) {
    return cachedStripeClient;
  }
  cachedStripeKey = apiKey;
  cachedStripeClient = Stripe(apiKey);
  return cachedStripeClient;
}

function resetStripeClientForTests() {
  cachedStripeKey = null;
  cachedStripeClient = null;
}

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
  'Access-Control-Allow-Methods': 'POST,OPTIONS'
};

const INSTALLMENT_DAYS_UNTIL_DUE = 15;

// JRDO-169: shown to the patient on a duplicate or any payment-flow error.
const CONTACT_OFFICE_MESSAGE = 'Something went wrong setting up your payment plan. Please contact our office at (805) 364-0996 and we will help you finish.';

exports.handler = async (event) => {
  console.log('Received request:', event && event.httpMethod ? event.httpMethod : 'unknown');

  // Get environment variables
  const MAKE_WEBHOOK_URL = process.env.MAKE_WEBHOOK_URL;
  const DYNAMODB_TABLE = process.env.DYNAMODB_TABLE || 'customer-price-submissions';
  const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : [];
  const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
  const STRIPE_DEPOSIT_PRODUCT_ID = process.env.STRIPE_DEPOSIT_PRODUCT_ID;
  const STRIPE_MONTHLY_PRODUCT_ID = process.env.STRIPE_MONTHLY_PRODUCT_ID;

  // Determine origin and set CORS header
  const origin = event.headers?.origin || event.headers?.Origin;
  let corsOrigin = '*';
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    corsOrigin = origin;
  }

  const responseHeaders = {
    ...CORS_HEADERS,
    'Access-Control-Allow-Origin': corsOrigin
  };

  // Handle OPTIONS preflight
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 200,
      headers: responseHeaders,
      body: ''
    };
  }

  // Validate POST method
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: responseHeaders,
      body: JSON.stringify({ error: 'Method not allowed' })
    };
  }

  try {
    // Parse request body (handle base64-encoded bodies from API Gateway)
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf-8')
      : event.body;
    const payload = JSON.parse(rawBody);

    // Locked links are checked before DynamoDB, Make, or Stripe.
    const gate = gateLockedRequest(payload, process.env.PRICE_LOCK_SECRET);
    if (gate.type !== 'continue') {
      return {
        statusCode: gate.statusCode,
        headers: responseHeaders,
        body: JSON.stringify(gate.body),
      };
    }

    // Validate required fields
    if (!payload.name || !payload.email || typeof payload.totalPrice !== 'number') {
      return {
        statusCode: 400,
        headers: responseHeaders,
        body: JSON.stringify({ error: 'Missing required fields: name, email, totalPrice' })
      };
    }

    // JRDO-169: refuse a resubmit before anything is written (DynamoDB, Make, Stripe).
    // Matt's call: don't reuse or redirect; tell the patient to contact the office.
    const stripe = STRIPE_SECRET_KEY && STRIPE_DEPOSIT_PRODUCT_ID
      ? getStripeClient(STRIPE_SECRET_KEY)
      : null;
    const idempotencyBase = stripe
      ? submissionIdempotencyBase(payload)
      : null;
    let matchedStripeCustomer;
    if (idempotencyBase) {
      let existingResult;
      try {
        existingResult = await findExistingPlan(stripe, {
          email: payload.email,
          opportunityId: payload.opportunityId,
          depositPaid: Boolean(payload.lock && payload.lock.depositPaid),
        });
      } catch (checkError) {
        console.error('[DEDUPE] Duplicate check failed:', checkError && checkError.message);
        return contactOfficeResponse(responseHeaders, 502, 'payment_flow_error');
      }
      if (existingResult && existingResult.existing) {
        console.log('[DEDUPE] Blocked duplicate submission; existing', existingResult.existing.type, existingResult.existing.id);
        return contactOfficeResponse(responseHeaders, 409, 'duplicate_plan');
      }
      matchedStripeCustomer = existingResult ? existingResult.customer : undefined;
    }

    // Generate submission ID
    const submissionId = uuidv4();
    console.log('Generated submissionId:', submissionId);

    // Prepare DynamoDB item (store exact payload fields)
    const dynamoItem = {
      submissionId,
      timestamp: payload.timestamp || new Date().toISOString(),
      name: payload.name,
      email: payload.email,
      totalPrice: payload.totalPrice,
      paymentOption: payload.paymentOption,
      deposit: payload.deposit,
      monthlyPayment: payload.monthlyPayment,
      months: payload.months,
      payoffDate: payload.payoffDate || null,
      dueDate: payload.dueDate || null,
      isSlidingScale: payload.isSlidingScale || false,
      originalPrice: payload.originalPrice || null,
      isExtended: payload.isExtended || false,
      depositPercent: payload.depositPercent || null,
      customDeposit: payload.customDeposit || null,
      ...(payload.paymentOption === 'installment' && payload.installments && { installments: payload.installments })
    };

    // Write to DynamoDB. Log the id only — the item contains PHI.
    console.log('Writing to DynamoDB:', submissionId);
    await dynamodb.put({
      TableName: DYNAMODB_TABLE,
      Item: dynamoItem
    }).promise();
    console.log('Successfully wrote to DynamoDB');

    // Call make.com webhook when enabled (optional when MAKE_WEBHOOK_URL is unset).
    // Default on, so the Google Sheets row keeps running. Do not log the URL.
    if (isPumbleViaMakeEnabled() && MAKE_WEBHOOK_URL) {
      console.log('Calling make.com webhook:', submissionId);
      await callWebhook(MAKE_WEBHOOK_URL, payload);
      console.log('Successfully called make.com webhook');
    } else if (!isPumbleViaMakeEnabled()) {
      console.log('PUMBLE_VIA_MAKE_ENABLED is false — skipping make.com webhook:', submissionId);
    } else {
      console.log('MAKE_WEBHOOK_URL not set — skipping webhook');
    }

    // Create Stripe invoice for the deposit
    let invoiceUrl = null;
    let stripeInvoiceId = null;
    let stripeCustomerId = null;
    let subscriptionScheduleId = null;
    let subscriptionId = null;
    let stripeFutureInvoiceIds = null;
    let stripeFailed = false;

    if (stripe) {
      try {
        const depositPaid = Boolean(payload.lock && payload.lock.depositPaid);
        let customerId;
        if (depositPaid && payload.paymentOption !== 'full') {
          const customer = await ensureStripeCustomer({
            stripe,
            name: payload.name,
            email: payload.email,
            idempotencyBase,
            existingCustomer: matchedStripeCustomer,
          });
          customerId = customer.id;
          stripeCustomerId = customer.id;
          console.log('[STRIPE] Deposit already paid — skipping deposit invoice');
        } else {
          const stripeResult = await createStripeInvoice({
            stripe,
            stripeKey: STRIPE_SECRET_KEY,
            productId: STRIPE_DEPOSIT_PRODUCT_ID,
            name: payload.name,
            email: payload.email,
            deposit: payload.deposit,
            totalPrice: payload.totalPrice,
            paymentOption: payload.paymentOption,
            months: payload.months,
            opportunityId: payload.opportunityId,
            idempotencyBase,
            submissionId,
            existingCustomer: matchedStripeCustomer,
          });
          invoiceUrl = stripeResult.invoiceUrl;
          stripeInvoiceId = stripeResult.invoiceId;
          stripeCustomerId = stripeResult.customerId;
          customerId = stripeResult.customerId;
          console.log(
            payload.paymentOption === 'full' ? '[STRIPE] Pay-in-full invoice created:' : '[STRIPE] Deposit invoice created:',
            stripeInvoiceId,
            invoiceUrl,
          );
        }

        // Collection paths (JRDO-66):
        // - paymentOption "plan" → Stripe subscription schedule (equal monthly invoices)
        // - paymentOption "installment" → one scheduled Stripe invoice per custom payment (no subscription)
        if (payload.paymentOption === 'plan' && payload.months > 0 && payload.monthlyPayment > 0) {
          const monthlyAmountCents = Math.round(payload.monthlyPayment * 100);
          console.log('[SUBSCRIPTION] Starting subscription schedule creation', {
            customerId, monthlyAmountCents, months: payload.months
          });
          const schedule = await createSubscriptionSchedule(stripe, {
            customerId,
            productId: STRIPE_MONTHLY_PRODUCT_ID,
            monthlyAmountCents,
            months: payload.months,
            opportunityId: payload.opportunityId,
            idempotencyBase,
            submissionId,
          });
          subscriptionScheduleId = schedule.id;
          subscriptionId = schedule.subscription;
          console.log('[SUBSCRIPTION] Schedule created successfully', {
            scheduleId: schedule.id, subscriptionId: schedule.subscription, status: schedule.status
          });
        }

        // Create scheduled future invoices for installment option
        if (payload.paymentOption === 'installment' && Array.isArray(payload.installments) && payload.installments.length > 0) {
          try {
            stripeFutureInvoiceIds = await createScheduledInvoices(stripe, {
              customerId,
              productId: STRIPE_DEPOSIT_PRODUCT_ID,
              installments: payload.installments,
              submissionId,
            });
            console.log('[INSTALLMENT] Scheduled invoices created:', stripeFutureInvoiceIds);
          } catch (instErr) {
            console.error('[INSTALLMENT] Scheduled invoice creation failed:', instErr);
          }
        }
      } catch (stripeError) {
        // DynamoDB + webhook already succeeded; the office still gets the event below,
        // but the patient is told to contact the office (JRDO-169).
        stripeFailed = true;
        console.error('Stripe invoice creation failed:', stripeError);
      }
    } else {
      console.log('Stripe not configured — skipping invoice creation');
    }

    // Run independent post-Stripe I/O concurrently with isolated error handling:
    // DynamoDB Stripe-id update (only when Stripe succeeded) + Front Desk notification.
    const postTasks = [];
    if (stripe && !stripeFailed) {
      const updateExpr = stripeFutureInvoiceIds
        ? 'SET stripeInvoiceId = :sid, stripeInvoiceUrl = :url, subscriptionScheduleId = :ssid, subscriptionId = :subid, stripeFutureInvoiceIds = :fids'
        : 'SET stripeInvoiceId = :sid, stripeInvoiceUrl = :url, subscriptionScheduleId = :ssid, subscriptionId = :subid';
      const updateValues = {
        ':sid': stripeInvoiceId,
        ':url': invoiceUrl,
        ':ssid': subscriptionScheduleId,
        ':subid': subscriptionId
      };
      if (stripeFutureInvoiceIds) {
        updateValues[':fids'] = stripeFutureInvoiceIds;
      }
      postTasks.push({
        kind: 'dynamo',
        promise: dynamodb.update({
          TableName: DYNAMODB_TABLE,
          Key: { submissionId },
          UpdateExpression: updateExpr,
          ExpressionAttributeValues: updateValues
        }).promise(),
      });
    }

    // Front Desk event after Stripe ids exist (or Stripe was skipped).
    // sendPaymentNotification does not reject; allSettled handling below is a backstop.
    postTasks.push({
      kind: 'notify',
      promise: sendPaymentNotification({
        payload,
        submissionId,
        stripeKey: STRIPE_SECRET_KEY,
        stripe: {
          customerId: stripeCustomerId,
          invoiceId: stripeInvoiceId,
          invoiceUrl,
          subscriptionScheduleId,
          subscriptionId,
          futureInvoiceIds: stripeFutureInvoiceIds,
        },
      }),
    });

    const settled = await Promise.allSettled(postTasks.map((task) => task.promise));
    settled.forEach((outcome, index) => {
      if (outcome.status === 'rejected') {
        if (postTasks[index].kind === 'dynamo') {
          stripeFailed = true;
          console.error('Stripe invoice creation failed:', outcome.reason);
        } else {
          console.error('Payment notification failed:', submissionId);
        }
      }
    });

    if (stripeFailed) {
      return contactOfficeResponse(responseHeaders, 502, 'payment_flow_error', submissionId);
    }

    // Return success
    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({
        success: true,
        message: 'Submission recorded successfully',
        submissionId,
        ...(invoiceUrl && { invoiceUrl })
      })
    };

  } catch (error) {
    console.error('Error processing submission:', error);
    return {
      statusCode: 500,
      headers: responseHeaders,
      body: JSON.stringify({
        error: CONTACT_OFFICE_MESSAGE,
        code: 'payment_flow_error'
      })
    };
  }
};

function contactOfficeResponse(headers, statusCode, code, submissionId) {
  return {
    statusCode,
    headers,
    body: JSON.stringify({
      error: CONTACT_OFFICE_MESSAGE,
      code,
      ...(submissionId && { submissionId }),
    }),
  };
}

/**
 * Stable per-submission key base (JRDO-169 backstop). Same patient + opportunity +
 * plan terms within Stripe's 24h idempotency window replays instead of creating.
 */
function submissionIdempotencyBase(payload) {
  const parts = [
    String(payload.email || '').trim().toLowerCase(),
    String(payload.opportunityId || '').trim(),
    payload.paymentOption,
    payload.totalPrice,
    payload.deposit,
    payload.monthlyPayment,
    payload.months,
    JSON.stringify(payload.installments || null),
  ];
  return 'pc-' + crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 40);
}

// Only plans created in this window block a resubmit; older plans (repeat customers) don't.
const DEDUPE_WINDOW_DAYS = 7;
const OPEN_OR_PAID = new Set(['open', 'paid']);

function isRecent(obj, sinceSec) {
  return typeof obj.created === 'number' && obj.created >= sinceSec;
}
const LIVE_SCHEDULE = new Set(['not_started', 'active']);

function isCalculatorInvoice(inv) {
  return inv && OPEN_OR_PAID.has(inv.status) && inv.metadata && inv.metadata.source === 'pricing-calculator'
    && !inv.metadata.installmentIndex;
}

function isCalculatorInstallmentInvoice(inv) {
  if (!inv || !inv.metadata || inv.metadata.source !== 'pricing-calculator' || !inv.metadata.installmentIndex) {
    return false;
  }
  return inv.status === 'draft' || OPEN_OR_PAID.has(inv.status);
}

function isCalculatorSchedule(sched) {
  if (!sched || !LIVE_SCHEDULE.has(sched.status)) return false;
  if (sched.metadata && sched.metadata.source === 'drray-pricing-calculator') return true;
  return (sched.phases || []).some((ph) => ph.metadata && ph.metadata.source === 'drray-pricing-calculator');
}

const DEDUPE_CUSTOMER_CONCURRENCY = 5;

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  }));
  return results;
}

/**
 * JRDO-169: find an open/paid calculator deposit invoice or a not-started/active
 * calculator subscription schedule for the same Stripe customer email or opportunity.
 * Returns { existing: { type, id } | null, customer: StripeCustomer | null }.
 * Throws on Stripe errors (caller fails closed).
 */
async function findExistingPlan(stripe, { email, opportunityId, depositPaid = false }) {
  const since = Math.floor(Date.now() / 1000) - DEDUPE_WINDOW_DAYS * 24 * 60 * 60;
  const recent = (pred) => (o) => pred(o) && isRecent(o, since);
  const opp = typeof opportunityId === 'string' ? opportunityId.trim() : '';

  const oppSearchPromise = opp && /^[A-Za-z0-9_-]+$/.test(opp)
    ? stripe.invoices.search({
        query: `metadata['opportunityId']:'${opp}' AND created>=${since}`,
        limit: 20,
      })
    : Promise.resolve(null);

  const customerCheckPromise = stripe.customers.list({ email, limit: 10 }).then(async (customers) => {
    const list = customers.data || [];
    const matchedCustomer = list[0] || null;
    const checks = await mapWithConcurrency(list, DEDUPE_CUSTOMER_CONCURRENCY, async (customer) => {
      const [invoices, schedules] = await Promise.all([
        stripe.invoices.list({ customer: customer.id, created: { gte: since }, limit: 50 }),
        stripe.subscriptionSchedules.list({ customer: customer.id, created: { gte: since }, limit: 50 }),
      ]);
      const inv = (invoices.data || []).find(recent(isCalculatorInvoice));
      if (inv) return { type: 'invoice', id: inv.id };
      if (depositPaid) {
        const installmentInv = (invoices.data || []).find(recent(isCalculatorInstallmentInvoice));
        if (installmentInv) return { type: 'invoice', id: installmentInv.id };
      }
      const sched = (schedules.data || []).find(recent(isCalculatorSchedule));
      if (sched) return { type: 'schedule', id: sched.id };
      return null;
    });
    return {
      existing: checks.find(Boolean) || null,
      customer: matchedCustomer,
    };
  });

  const [customerResult, oppFound] = await Promise.all([
    customerCheckPromise,
    oppSearchPromise,
  ]);

  if (customerResult.existing) {
    return { existing: customerResult.existing, customer: customerResult.customer };
  }

  if (oppFound) {
    const inv = (oppFound.data || []).find(recent(isCalculatorInvoice));
    if (inv) {
      return { existing: { type: 'invoice', id: inv.id }, customer: customerResult.customer };
    }
    if (depositPaid) {
      const installmentInv = (oppFound.data || []).find(recent(isCalculatorInstallmentInvoice));
      if (installmentInv) {
        return { existing: { type: 'invoice', id: installmentInv.id }, customer: customerResult.customer };
      }
    }
  }

  return { existing: null, customer: customerResult.customer };
}

async function ensureStripeCustomer({ stripe, name, email, idempotencyBase, existingCustomer }) {
  const idem = (step) => (idempotencyBase ? { idempotencyKey: `${idempotencyBase}:${step}` } : undefined);

  // Reuse matched customer from findExistingPlan when available; only look up if not already checked.
  let customer;
  if (existingCustomer !== undefined) {
    customer = existingCustomer;
  } else {
    const existingCustomers = await stripe.customers.list({ email, limit: 1 });
    customer = existingCustomers.data.length > 0 ? existingCustomers.data[0] : null;
  }

  if (customer) {
    console.log('Found existing Stripe customer:', customer.id);
    // Update name if it changed
    if (customer.name !== name) {
      customer = await stripe.customers.update(customer.id, { name });
    }
  } else {
    customer = await stripe.customers.create({ name, email }, idem('customer'));
    console.log('Created new Stripe customer:', customer.id);
  }
  return customer;
}

/**
 * Create a Stripe invoice for the deposit amount
 */
async function createStripeInvoice({ stripe: providedStripe, stripeKey, productId, name, email, deposit, totalPrice, paymentOption, months, opportunityId, idempotencyBase, submissionId, existingCustomer }) {
  const idem = (step) => (idempotencyBase ? { idempotencyKey: `${idempotencyBase}:${step}` } : undefined);
  const oppMeta = typeof opportunityId === 'string' && opportunityId.trim() ? { opportunityId: opportunityId.trim() } : {};
  const stripe = providedStripe || getStripeClient(stripeKey);

  // Determine the invoice amount (in cents)
  // For "full" payment, invoice the full amount; for "plan" or "installment", invoice the deposit
  const invoiceAmountDollars = paymentOption === 'full' ? totalPrice : deposit;
  const invoiceAmountCents = Math.round(invoiceAmountDollars * 100);

  // Build description
  const description = paymentOption === 'full'
    ? 'Maternity Care — Payment in Full'
    : 'Maternity Care — Initial Deposit';

  const customer = await ensureStripeCustomer({
    stripe,
    name,
    email,
    idempotencyBase,
    existingCustomer,
  });

  // Create invoice item (attached to the customer, will be picked up by the next invoice)
  await stripe.invoiceItems.create({
    customer: customer.id,
    price_data: {
      product: productId,
      unit_amount: invoiceAmountCents,
      currency: 'usd',
    },
    description,
    metadata: {
      submissionId,
      paymentOption,
      totalPrice: String(totalPrice),
      ...(paymentOption === 'plan' && { months: String(months) })
    }
  }, idem('deposit-item'));

  // Create the invoice
  const invoice = await stripe.invoices.create({
    customer: customer.id,
    collection_method: 'send_invoice',
    days_until_due: 7,
    auto_advance: true,
    pending_invoice_items_behavior: 'include',
    metadata: {
      submissionId,
      paymentOption,
      ...oppMeta,
      source: 'pricing-calculator'
    }
  }, idem('deposit-invoice'));

  // Finalize the invoice (moves from draft → open)
  const finalizedInvoice = await stripe.invoices.finalizeInvoice(invoice.id);

  // Send the invoice email
  await stripe.invoices.sendInvoice(invoice.id);
  console.log('Invoice sent:', finalizedInvoice.id);

  return {
    invoiceId: finalizedInvoice.id,
    invoiceUrl: finalizedInvoice.hosted_invoice_url,
    customerId: customer.id
  };
}

/**
 * Create a Stripe subscription schedule for monthly payments.
 * Auto-sends invoices each month and auto-cancels after N iterations.
 */
async function createSubscriptionSchedule(stripe, { customerId, productId, monthlyAmountCents, months, opportunityId, idempotencyBase, submissionId }) {
  const oppMeta = typeof opportunityId === 'string' && opportunityId.trim() ? { opportunityId: opportunityId.trim() } : {};
  // Search for an existing active price with the same amount under this product
  console.log('[SUBSCRIPTION] Searching for existing price:', { productId, monthlyAmountCents });
  const existingPrices = await stripe.prices.list({
    product: productId,
    currency: 'usd',
    type: 'recurring',
    active: true,
    limit: 100,
  });
  let price = existingPrices.data.find(p => p.unit_amount === monthlyAmountCents && p.recurring?.interval === 'month');

  if (price) {
    console.log('[SUBSCRIPTION] Reusing existing price:', { priceId: price.id, amount: `${(monthlyAmountCents / 100).toFixed(2)}/mo` });
  } else {
    console.log('[SUBSCRIPTION] No existing price found, creating new one:', { monthlyAmountCents });
    price = await stripe.prices.create({
      currency: 'usd',
      unit_amount: monthlyAmountCents,
      recurring: { interval: 'month' },
      product: productId,
    });
    console.log('[SUBSCRIPTION] New price created:', { priceId: price.id, amount: `${(monthlyAmountCents / 100).toFixed(2)}/mo` });
  }

  // Start monthly invoices 30 days after deposit submission
  const startDate = Math.floor(Date.now() / 1000) + (30 * 24 * 60 * 60);

  // Create subscription schedule — auto-sends invoices, auto-cancels after N months
  console.log('[SUBSCRIPTION] Creating subscription schedule:', {
    customerId, priceId: price.id, months, iterations: months, endBehavior: 'cancel',
    collectionMethod: 'send_invoice', daysUntilDue: 7, startDate: new Date(startDate * 1000).toISOString()
  });
  const schedule = await stripe.subscriptionSchedules.create({
    customer: customerId,
    start_date: startDate,
    end_behavior: 'cancel',
    metadata: { submissionId, ...oppMeta, source: 'drray-pricing-calculator' },
    phases: [{
      items: [{ price: price.id, quantity: 1 }],
      collection_method: 'send_invoice',
      invoice_settings: { days_until_due: 7 },
      iterations: months,
      proration_behavior: 'none',
      metadata: {
        submissionId,
        monthly_amount: (monthlyAmountCents / 100).toFixed(2),
        total_months: String(months),
        source: 'drray-pricing-calculator',
      },
    }],
  }, idempotencyBase ? { idempotencyKey: `${idempotencyBase}:schedule` } : undefined);
  console.log('[SUBSCRIPTION] Schedule created:', JSON.stringify({
    scheduleId: schedule.id,
    subscriptionId: schedule.subscription,
    status: schedule.status,
    endBehavior: schedule.end_behavior,
    phases: schedule.phases?.map(p => ({
      startDate: new Date(p.start_date * 1000).toISOString(),
      endDate: new Date(p.end_date * 1000).toISOString(),
      collectionMethod: p.collection_method,
      iterations: p.iterations,
    }))
  }, null, 2));

  return schedule;
}

/**
 * Create draft Stripe invoices with scheduled finalization for custom installment plans.
 * Each invoice finalizes 15 days before due date so payment is due on the selected date.
 * Uses pending_invoice_items_behavior: 'exclude' + explicit invoice attachment so installments
 * can be created concurrently without items ever attaching to the wrong invoice.
 */
async function createScheduledInvoices(stripe, { customerId, productId, installments, submissionId }) {
  return Promise.all(installments.map(async ({ amount, dueDate }, i) => {
    const amountCents = Math.round(amount * 100);
    // User's selected date = payment due date. Finalize 15 days earlier so they have time to pay.
    const dueDateObj = new Date(dueDate + 'T00:00:00Z');
    dueDateObj.setDate(dueDateObj.getDate() - INSTALLMENT_DAYS_UNTIL_DUE);
    const finalizesAt = Math.floor(dueDateObj.getTime() / 1000);

    const invoice = await stripe.invoices.create({
      customer: customerId,
      collection_method: 'send_invoice',
      days_until_due: INSTALLMENT_DAYS_UNTIL_DUE,
      auto_advance: true,
      automatically_finalizes_at: finalizesAt,
      pending_invoice_items_behavior: 'exclude',
      metadata: {
        submissionId,
        paymentOption: 'installment',
        installmentIndex: String(i + 1),
        dueDate,
        source: 'pricing-calculator',
      },
    });

    await stripe.invoiceItems.create({
      customer: customerId,
      invoice: invoice.id,
      price_data: {
        product: productId,
        unit_amount: amountCents,
        currency: 'usd',
      },
      description: `Maternity Care — Future Invoice ${i + 1}`,
      metadata: {
        submissionId,
        paymentOption: 'installment',
        installmentIndex: String(i + 1),
        dueDate,
      },
    });

    console.log('[INSTALLMENT] Draft invoice created:', invoice.id, 'finalizes at', new Date(finalizesAt * 1000).toISOString());
    return invoice.id;
  }));
}

/**
 * Call webhook via HTTPS POST
 */
function callWebhook(url, payload) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const postData = JSON.stringify(payload);

    const options = {
      hostname: urlObj.hostname,
      port: 443,
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log('Webhook response status:', res.statusCode);
          resolve(data);
        } else {
          console.error('Webhook error response status:', res.statusCode);
          reject(new Error(`Webhook returned status ${res.statusCode}`));
        }
      });
    });

    req.on('error', (error) => {
      console.error('Webhook request error:', error);
      reject(error);
    });

    req.write(postData);
    req.end();
  });
}

exports._test = {
  DEDUPE_WINDOW_DAYS,
  DEDUPE_CUSTOMER_CONCURRENCY,
  findExistingPlan,
  submissionIdempotencyBase,
  CONTACT_OFFICE_MESSAGE,
  getStripeClient,
  resetStripeClientForTests,
  createStripeInvoice,
  createScheduledInvoices,
};
