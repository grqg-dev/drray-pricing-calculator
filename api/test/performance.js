'use strict';

const { before, after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const Module = require('module');

const FRONT_DESK_HOST = 'front-desk.perf.test';
const FRONT_DESK_URL = `https://${FRONT_DESK_HOST}/hooks/front-desk`;
const TOKEN = 'perf-test-token';

const MANAGED_ENV = [
  'MAKE_WEBHOOK_URL',
  'FRONT_DESK_WEBHOOK_URL',
  'FRONT_DESK_WEBHOOK_TOKEN',
  'PUMBLE_VIA_MAKE_ENABLED',
  'STRIPE_SECRET_KEY',
  'STRIPE_DEPOSIT_PRODUCT_ID',
  'STRIPE_MONTHLY_PRODUCT_ID',
  'DYNAMODB_TABLE',
  'PRICE_LOCK_SECRET',
  'ALLOWED_ORIGINS',
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stripeFactoryCalls = [];
const customerListCalls = [];
const customerUpdateCalls = [];
const customerCreateCalls = [];
let mockCustomers = [];
let mockInvoices = [];
let mockSchedules = [];
let mockSearch = [];
let dynamoUpdateImpl = null;
let fetchImpl = null;

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (fetchImpl) return fetchImpl(url, opts);
  return { ok: true, status: 200, text: async () => '' };
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'aws-sdk/clients/dynamodb') {
    return {
      DocumentClient: function DocumentClient() {
        this.put = () => ({
          promise: async () => ({}),
        });
        this.update = (params) => ({
          promise: async () => {
            if (dynamoUpdateImpl) return dynamoUpdateImpl(params);
            return {};
          },
        });
      },
    };
  }
  if (request === 'stripe') {
    return function MockStripe(apiKey) {
      stripeFactoryCalls.push(apiKey);
      return {
        _apiKey: apiKey,
        customers: {
          list: async (params) => {
            customerListCalls.push(params);
            return { data: mockCustomers };
          },
          create: async (params) => {
            customerCreateCalls.push(params);
            return { id: 'cus_new', ...params };
          },
          update: async (id, params) => {
            customerUpdateCalls.push({ id, ...params });
            return { id, ...params };
          },
        },
        invoiceItems: {
          create: async (params) => ({ id: `ii_${params.invoice || 'deposit'}` }),
        },
        invoices: {
          list: async () => ({ data: mockInvoices }),
          search: async () => ({ data: mockSearch }),
          create: async (params) => {
            if (params.metadata && params.metadata.installmentIndex) {
              return { id: `in_future_${params.metadata.installmentIndex}` };
            }
            return { id: 'in_deposit_perf' };
          },
          finalizeInvoice: async (id) => ({
            id,
            hosted_invoice_url: `https://invoice.example.test/${id}`,
          }),
          sendInvoice: async () => ({}),
        },
        prices: {
          list: async () => ({ data: [] }),
          create: async () => ({ id: 'price_perf' }),
        },
        subscriptionSchedules: {
          list: async () => ({ data: mockSchedules }),
          create: async () => ({
            id: 'sub_sched_perf',
            subscription: 'sub_perf',
            status: 'not_started',
            end_behavior: 'cancel',
            phases: [],
          }),
        },
      };
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { resetFrontDeskEventForTests } = require('../front-desk-event');
const { handler, _test } = require('../index');

const originalLog = console.log;
const originalError = console.error;

function submission(overrides = {}) {
  return {
    name: 'Zztest Perf',
    email: 'zztest.perf@example.test',
    totalPrice: 8500,
    paymentOption: 'plan',
    deposit: 4250,
    monthlyPayment: 708,
    months: 6,
    payoffDate: '2026-08-04T00:00:00.000Z',
    isSlidingScale: false,
    timestamp: '2026-02-04T18:18:00.000Z',
    ...overrides,
  };
}

async function invoke(body, env = {}) {
  Object.assign(process.env, env);
  const response = await handler({
    httpMethod: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, json: JSON.parse(response.body) };
}

before(() => {
  console.log = () => {};
  console.error = () => {};
});

after(() => {
  console.log = originalLog;
  console.error = originalError;
  Module._load = originalLoad;
  globalThis.fetch = originalFetch;
  for (const key of MANAGED_ENV) delete process.env[key];
});

beforeEach(() => {
  stripeFactoryCalls.length = 0;
  customerListCalls.length = 0;
  customerUpdateCalls.length = 0;
  customerCreateCalls.length = 0;
  mockCustomers = [];
  mockInvoices = [];
  mockSchedules = [];
  mockSearch = [];
  dynamoUpdateImpl = null;
  fetchImpl = null;
  _test.resetStripeClientForTests();
  resetFrontDeskEventForTests();
  for (const key of MANAGED_ENV) delete process.env[key];
});

describe('Stripe client caching', () => {
  it('reuses a single module-scope client for the same key and refreshes on key change', () => {
    const a1 = _test.getStripeClient('sk_test_key_a');
    const a2 = _test.getStripeClient('sk_test_key_a');
    assert.equal(a1, a2);
    assert.deepEqual(stripeFactoryCalls, ['sk_test_key_a']);

    const b1 = _test.getStripeClient('sk_test_key_b');
    assert.notEqual(b1, a1);
    assert.deepEqual(stripeFactoryCalls, ['sk_test_key_a', 'sk_test_key_b']);
  });

  it('constructs the Stripe client once across an entire submission and reuses it across requests', async () => {
    const env = {
      STRIPE_SECRET_KEY: 'sk_test_cached',
      STRIPE_DEPOSIT_PRODUCT_ID: 'prod_dep',
      STRIPE_MONTHLY_PRODUCT_ID: 'prod_mo',
      FRONT_DESK_WEBHOOK_URL: FRONT_DESK_URL,
      FRONT_DESK_WEBHOOK_TOKEN: TOKEN,
    };

    const first = await invoke(submission({ paymentOption: 'plan' }), env);
    assert.equal(first.response.statusCode, 200);
    assert.deepEqual(stripeFactoryCalls, ['sk_test_cached']);

    const second = await invoke(submission({
      paymentOption: 'installment',
      installments: [
        { amount: 2125, dueDate: '2026-08-01' },
        { amount: 2125, dueDate: '2026-10-01' },
      ],
    }), env);
    assert.equal(second.response.statusCode, 200);
    assert.deepEqual(stripeFactoryCalls, ['sk_test_cached']);
  });
});

describe('findExistingPlan parallelization and customer reuse', () => {
  it('runs invoices.list, subscriptionSchedules.list, multiple customers, and invoices.search concurrently with bounded concurrency', async () => {
    let inFlightPerCustomer = 0;
    let maxInFlightPerCustomer = 0;
    let totalInFlight = 0;
    let maxTotalInFlight = 0;
    let searchOverlappedCustomerChecks = false;
    let customerListActive = false;
    let searchActive = false;

    const customers = Array.from({ length: 6 }, (_, i) => ({
      id: `cus_${i + 1}`,
      name: `Patient ${i + 1}`,
      email: 'zztest.perf@example.test',
    }));

    const mockStripe = {
      customers: {
        list: async () => {
          customerListActive = true;
          if (searchActive) searchOverlappedCustomerChecks = true;
          await delay(20);
          customerListActive = false;
          return { data: customers };
        },
      },
      invoices: {
        list: async () => {
          inFlightPerCustomer += 1;
          totalInFlight += 1;
          maxInFlightPerCustomer = Math.max(maxInFlightPerCustomer, inFlightPerCustomer);
          maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);
          await delay(25);
          inFlightPerCustomer -= 1;
          totalInFlight -= 1;
          return { data: [] };
        },
        search: async () => {
          searchActive = true;
          if (customerListActive) searchOverlappedCustomerChecks = true;
          await delay(20);
          searchActive = false;
          return { data: [] };
        },
      },
      subscriptionSchedules: {
        list: async () => {
          inFlightPerCustomer += 1;
          totalInFlight += 1;
          maxInFlightPerCustomer = Math.max(maxInFlightPerCustomer, inFlightPerCustomer);
          maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);
          await delay(25);
          inFlightPerCustomer -= 1;
          totalInFlight -= 1;
          return { data: [] };
        },
      },
    };

    const result = await _test.findExistingPlan(mockStripe, {
      email: 'zztest.perf@example.test',
      opportunityId: 'recOPP123',
    });

    assert.equal(result.existing, null);
    assert.deepEqual(result.customer, customers[0]);
    assert.equal(searchOverlappedCustomerChecks, true);
    assert.ok(maxInFlightPerCustomer >= 2, `expected concurrent invoice+schedule checks, got ${maxInFlightPerCustomer}`);
    // Bounded concurrency: at most DEDUPE_CUSTOMER_CONCURRENCY customers * 2 calls each
    assert.ok(
      maxTotalInFlight <= _test.DEDUPE_CUSTOMER_CONCURRENCY * 2,
      `expected bounded concurrency <= ${_test.DEDUPE_CUSTOMER_CONCURRENCY * 2}, got ${maxTotalInFlight}`,
    );
    assert.ok(maxTotalInFlight > 2, `expected multiple customers checked concurrently, got ${maxTotalInFlight}`);
  });

  it('never calls stripe.customers.list twice when reusing a matched customer', async () => {
    const oldSec = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
    mockCustomers = [{ id: 'cus_existing', name: 'Old Name', email: 'zztest.perf@example.test' }];
    mockInvoices = [{ id: 'in_old', status: 'paid', created: oldSec, metadata: { source: 'pricing-calculator' } }];

    const { response, json } = await invoke(submission({ name: 'New Name' }), {
      STRIPE_SECRET_KEY: 'sk_test_reuse',
      STRIPE_DEPOSIT_PRODUCT_ID: 'prod_dep',
      STRIPE_MONTHLY_PRODUCT_ID: 'prod_mo',
    });

    assert.equal(response.statusCode, 200);
    assert.equal(json.success, true);
    assert.equal(customerListCalls.length, 1);
    assert.equal(customerCreateCalls.length, 0);
    assert.deepEqual(customerUpdateCalls, [{ id: 'cus_existing', name: 'New Name' }]);
  });

  it('never calls stripe.customers.list twice for a brand-new customer either', async () => {
    mockCustomers = [];

    const { response, json } = await invoke(submission(), {
      STRIPE_SECRET_KEY: 'sk_test_new_cust',
      STRIPE_DEPOSIT_PRODUCT_ID: 'prod_dep',
      STRIPE_MONTHLY_PRODUCT_ID: 'prod_mo',
    });

    assert.equal(response.statusCode, 200);
    assert.equal(json.success, true);
    assert.equal(customerListCalls.length, 1);
    assert.equal(customerCreateCalls.length, 1);
  });
});

describe('post-Stripe parallel I/O and error isolation', () => {
  it('runs dynamodb.update and sendPaymentNotification concurrently', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    dynamoUpdateImpl = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(30);
      inFlight -= 1;
      return {};
    };
    fetchImpl = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(30);
      inFlight -= 1;
      return { ok: true, status: 200, text: async () => '' };
    };

    const { response, json } = await invoke(submission(), {
      STRIPE_SECRET_KEY: 'sk_test_parallel_post',
      STRIPE_DEPOSIT_PRODUCT_ID: 'prod_dep',
      STRIPE_MONTHLY_PRODUCT_ID: 'prod_mo',
      FRONT_DESK_WEBHOOK_URL: FRONT_DESK_URL,
      FRONT_DESK_WEBHOOK_TOKEN: TOKEN,
    });

    assert.equal(response.statusCode, 200);
    assert.equal(json.success, true);
    assert.equal(maxInFlight, 2);
  });

  it('still completes notification and returns 502 when dynamodb.update fails', async () => {
    let notified = false;
    dynamoUpdateImpl = async () => {
      throw new Error('dynamo throttled');
    };
    fetchImpl = async () => {
      notified = true;
      return { ok: true, status: 200, text: async () => '' };
    };

    const { response, json } = await invoke(submission(), {
      STRIPE_SECRET_KEY: 'sk_test_dynamo_fail',
      STRIPE_DEPOSIT_PRODUCT_ID: 'prod_dep',
      STRIPE_MONTHLY_PRODUCT_ID: 'prod_mo',
      FRONT_DESK_WEBHOOK_URL: FRONT_DESK_URL,
      FRONT_DESK_WEBHOOK_TOKEN: TOKEN,
    });

    assert.equal(response.statusCode, 502);
    assert.equal(json.code, 'payment_flow_error');
    assert.equal(notified, true);
  });
});

describe('createScheduledInvoices parallelization safety', () => {
  it('excludes pending items, binds each item to its exact invoice ID, and preserves order under out-of-order delays', async () => {
    const createdInvoices = [];
    const createdItems = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const delaysByIndex = { '1': 40, '2': 5, '3': 20 };

    const mockStripe = {
      invoices: {
        create: async (params) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const idx = params.metadata.installmentIndex;
          await delay(delaysByIndex[idx]);
          inFlight -= 1;
          const inv = { id: `in_sched_${idx}`, params };
          createdInvoices.push(inv);
          return inv;
        },
      },
      invoiceItems: {
        create: async (params) => {
          createdItems.push(params);
          return { id: `ii_${params.invoice}` };
        },
      },
    };

    const ids = await _test.createScheduledInvoices(mockStripe, {
      customerId: 'cus_inst',
      productId: 'prod_dep',
      submissionId: 'subm_inst',
      installments: [
        { amount: 1500, dueDate: '2026-08-01' },
        { amount: 2000, dueDate: '2026-09-01' },
        { amount: 2500, dueDate: '2026-10-01' },
      ],
    });

    assert.deepEqual(ids, ['in_sched_1', 'in_sched_2', 'in_sched_3']);
    assert.ok(maxInFlight >= 2, `expected concurrent invoice creation, got ${maxInFlight}`);

    for (const inv of createdInvoices) {
      assert.equal(inv.params.pending_invoice_items_behavior, 'exclude');
    }

    assert.equal(createdItems.length, 3);
    for (const item of createdItems) {
      const idx = item.metadata.installmentIndex;
      assert.equal(item.invoice, `in_sched_${idx}`);
      assert.equal(item.customer, 'cus_inst');
    }
  });
});

describe('targeted AWS SDK import', () => {
  it('imports aws-sdk/clients/dynamodb instead of the full aws-sdk package', () => {
    const source = fs.readFileSync(require.resolve('../index.js'), 'utf8');
    assert.equal(source.includes("require('aws-sdk/clients/dynamodb')"), true);
    assert.equal(source.includes("require('aws-sdk')"), false);
  });
});
