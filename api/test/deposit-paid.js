'use strict';

const { before, after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const { signLock, gateLockedRequest } = require('../lock-link');

const LOCK_SECRET = 'test-lock-secret';
const TEST_KEY = 'sk_test_deposit_paid';
const LIVE_KEY = 'sk_live_must_not_be_used';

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

const created = {
  customers: [],
  invoiceItems: [],
  invoices: [],
  prices: [],
  schedules: [],
  finalized: [],
  sent: [],
};
let mockCustomers = [];
let mockInvoices = [];
let mockSchedules = [];

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '' });

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'aws-sdk/clients/dynamodb') {
    return {
      DocumentClient: function DocumentClient() {
        this.put = () => ({ promise: async () => ({}) });
        this.update = () => ({ promise: async () => ({}) });
      },
    };
  }
  if (request === 'stripe') {
    return function MockStripe(apiKey) {
      if (typeof apiKey === 'string' && (apiKey.startsWith('sk_live_') || apiKey.startsWith('rk_live_'))) {
        throw new Error('live Stripe keys are not allowed in tests');
      }
      return {
        customers: {
          list: async () => ({ data: mockCustomers }),
          create: async (params) => {
            const customer = { id: 'cus_deposit_paid', ...params };
            created.customers.push(customer);
            return customer;
          },
          update: async (id, params) => ({ id, ...params }),
        },
        invoiceItems: {
          create: async (params) => {
            created.invoiceItems.push(params);
            return { id: `ii_${created.invoiceItems.length}` };
          },
        },
        invoices: {
          list: async () => ({ data: mockInvoices }),
          search: async () => ({ data: [] }),
          create: async (params) => {
            const invoice = {
              id: params.metadata && params.metadata.installmentIndex
                ? `in_installment_${params.metadata.installmentIndex}`
                : (params.metadata && params.metadata.paymentOption === 'full' ? 'in_full' : 'in_deposit'),
              params,
            };
            created.invoices.push(invoice);
            return invoice;
          },
          finalizeInvoice: async (id) => {
            created.finalized.push(id);
            return { id, hosted_invoice_url: `https://invoice.example.test/${id}` };
          },
          sendInvoice: async (id) => {
            created.sent.push(id);
            return {};
          },
        },
        prices: {
          list: async () => ({ data: [] }),
          create: async (params) => {
            const price = { id: 'price_monthly', ...params };
            created.prices.push(price);
            return price;
          },
        },
        subscriptionSchedules: {
          list: async () => ({ data: mockSchedules }),
          create: async (params) => {
            const schedule = {
              id: 'sub_sched_deposit_paid',
              subscription: 'sub_deposit_paid',
              status: 'not_started',
              end_behavior: 'cancel',
              phases: [],
              params,
            };
            created.schedules.push(schedule);
            return schedule;
          },
        },
      };
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { handler, _test } = require('../index');

function resetCreated() {
  created.customers.length = 0;
  created.invoiceItems.length = 0;
  created.invoices.length = 0;
  created.prices.length = 0;
  created.schedules.length = 0;
  created.finalized.length = 0;
  created.sent.length = 0;
}

function stripeEnv() {
  return {
    STRIPE_SECRET_KEY: TEST_KEY,
    STRIPE_DEPOSIT_PRODUCT_ID: 'prod_dep',
    STRIPE_MONTHLY_PRODUCT_ID: 'prod_mo',
    PRICE_LOCK_SECRET: LOCK_SECRET,
    PUMBLE_VIA_MAKE_ENABLED: 'false',
  };
}

async function invoke(body, env = stripeEnv()) {
  Object.assign(process.env, env);
  const response = await handler({
    httpMethod: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, json: JSON.parse(response.body) };
}

function paidLock() {
  return {
    maxPrice: 7316,
    depositPaid: true,
    sig: signLock({ maxPrice: 7316, depositPaid: true, exp: null }, LOCK_SECRET),
  };
}

function paidPlan(overrides = {}) {
  return {
    name: 'Zztest Deposit Paid',
    email: 'zztest.deposit.paid@example.test',
    totalPrice: 7316,
    paymentOption: 'plan',
    deposit: 0,
    monthlyPayment: 7316 / 18,
    months: 18,
    isExtended: true,
    timestamp: '2026-12-31T00:00:00.000Z',
    lock: paidLock(),
    ...overrides,
  };
}

before(() => {
  console.log = () => {};
  console.error = () => {};
});

after(() => {
  Module._load = originalLoad;
  globalThis.fetch = originalFetch;
  for (const key of MANAGED_ENV) delete process.env[key];
});

beforeEach(() => {
  resetCreated();
  mockCustomers = [];
  mockInvoices = [];
  mockSchedules = [];
  _test.resetStripeClientForTests();
  for (const key of MANAGED_ENV) delete process.env[key];
});

describe('deposit already paid locked submissions', () => {
  it('creates only the monthly subscription for the $7,316 remaining balance', async () => {
    const minted = gateLockedRequest({
      action: 'signLock', maxPrice: 7316, depositPaid: true, extended: 'true',
    }, LOCK_SECRET);
    assert.equal(minted.statusCode, 200);
    assert.match(minted.body.url, /depositPaid=1/);
    assert.equal(minted.body.url.includes('deposit='), false);

    const { response, json } = await invoke(paidPlan());
    assert.equal(response.statusCode, 200);
    assert.equal(json.success, true);
    assert.equal(json.invoiceUrl, undefined);

    assert.equal(created.customers.length, 1);
    assert.equal(created.invoices.length, 0);
    assert.equal(created.invoiceItems.length, 0);
    assert.equal(created.finalized.length, 0);
    assert.equal(created.sent.length, 0);
    assert.equal(created.schedules.length, 1);
    assert.equal(created.prices.length, 1);
    assert.equal(created.prices[0].unit_amount, Math.round((7316 / 18) * 100));
    assert.equal(created.schedules[0].params.phases[0].iterations, 18);
    assert.equal(created.schedules[0].params.phases[0].invoice_settings.days_until_due, 7);
    assert.equal(created.schedules[0].params.phases[0].collection_method, 'send_invoice');
  });

  it('creates exactly one $7,316 invoice and no schedule for deposit-paid pay in full', async () => {
    const accepted = gateLockedRequest(paidPlan({
      paymentOption: 'full',
      deposit: 0,
      monthlyPayment: 0,
      months: 0,
    }), LOCK_SECRET);
    assert.equal(accepted.type, 'continue');
    assert.equal(accepted.depositPaid, true);

    const { response, json } = await invoke(paidPlan({
      paymentOption: 'full',
      deposit: 0,
      monthlyPayment: 0,
      months: 0,
    }));
    assert.equal(response.statusCode, 200);
    assert.equal(json.success, true);
    assert.equal(json.invoiceUrl, 'https://invoice.example.test/in_full');
    assert.equal(created.customers.length, 1);
    assert.equal(created.invoices.length, 1);
    assert.equal(created.invoices[0].id, 'in_full');
    assert.equal(created.invoices[0].params.metadata.paymentOption, 'full');
    assert.equal(created.invoiceItems.length, 1);
    assert.equal(created.invoiceItems[0].price_data.unit_amount, 731600);
    assert.equal(created.invoiceItems[0].description, 'Maternity Care — Payment in Full');
    assert.equal(created.schedules.length, 0);
    assert.equal(created.prices.length, 0);
    assert.equal(created.finalized.length, 1);
    assert.equal(created.sent.length, 1);
  });

  it('rejects deposit-paid pay in full when the total is wrong', async () => {
    const rejected = gateLockedRequest(paidPlan({
      paymentOption: 'full',
      totalPrice: 7000,
      deposit: 0,
      monthlyPayment: 0,
      months: 0,
    }), LOCK_SECRET);
    assert.equal(rejected.type, 'reject');
    assert.equal(rejected.reason, 'total');

    const { response } = await invoke(paidPlan({
      paymentOption: 'full',
      totalPrice: 7000,
      deposit: 0,
      monthlyPayment: 0,
      months: 0,
    }));
    assert.equal(response.statusCode, 400);
    assert.equal(created.customers.length, 0);
    assert.equal(created.invoices.length, 0);
    assert.equal(created.schedules.length, 0);
  });

  it('creates one invoice per payment for a non-monthly deposit-paid schedule', async () => {
    const { response, json } = await invoke(paidPlan({
      paymentOption: 'installment',
      monthlyPayment: 0,
      months: 2,
      installments: [
        { amount: 3658, dueDate: '2027-02-01' },
        { amount: 3658, dueDate: '2027-04-01' },
      ],
    }));
    assert.equal(response.statusCode, 200);
    assert.equal(json.success, true);
    assert.equal(json.invoiceUrl, undefined);
    assert.equal(created.schedules.length, 0);
    assert.equal(created.invoices.length, 2);
    assert.deepEqual(created.invoices.map((inv) => inv.id), ['in_installment_1', 'in_installment_2']);
    assert.equal(created.invoices.every((inv) => inv.params.metadata.installmentIndex), true);
    assert.equal(created.invoiceItems.length, 2);
    assert.equal(created.invoiceItems[0].price_data.unit_amount, 365800);
    assert.equal(created.finalized.length, 0);
  });

  it('still creates a deposit invoice for a locked deposit link', async () => {
    const lock = {
      maxPrice: 7316,
      deposit: 500,
      sig: signLock({ maxPrice: 7316, deposit: 500, exp: null }, LOCK_SECRET),
    };
    const { response, json } = await invoke({
      name: 'Zztest Locked Deposit',
      email: 'zztest.locked.deposit@example.test',
      totalPrice: 7316,
      paymentOption: 'plan',
      deposit: 500,
      monthlyPayment: 1136,
      months: 6,
      lock,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(json.invoiceUrl, 'https://invoice.example.test/in_deposit');
    assert.equal(created.invoices.some((inv) => inv.id === 'in_deposit'), true);
    assert.equal(created.schedules.length, 1);
  });

  it('still creates a deposit invoice when the patient chooses the deposit', async () => {
    const lock = {
      maxPrice: 7316,
      depositOpen: true,
      sig: signLock({ maxPrice: 7316, depositOpen: true, exp: null }, LOCK_SECRET),
    };
    const { response, json } = await invoke({
      name: 'Zztest Open Deposit',
      email: 'zztest.open.deposit@example.test',
      totalPrice: 7316,
      paymentOption: 'plan',
      deposit: 731,
      monthlyPayment: 1097.5,
      months: 6,
      lock,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(json.invoiceUrl, 'https://invoice.example.test/in_deposit');
    assert.equal(created.invoices.some((inv) => inv.id === 'in_deposit'), true);
  });

  it('rejects a tampered depositPaid submission before Stripe', async () => {
    const { response } = await invoke(paidPlan({
      lock: {
        maxPrice: 7316,
        deposit: 500,
        sig: paidLock().sig,
      },
    }));
    assert.equal(response.statusCode, 400);
    assert.equal(created.customers.length, 0);
    assert.equal(created.invoices.length, 0);
    assert.equal(created.schedules.length, 0);
  });

  it('blocks a deposit-paid pay-in-full resubmit when a recent full invoice exists', async () => {
    mockCustomers = [{ id: 'cus_existing', name: 'Zztest Deposit Paid', email: 'zztest.deposit.paid@example.test' }];
    mockInvoices = [{
      id: 'in_full_old',
      status: 'open',
      created: Math.floor(Date.now() / 1000),
      metadata: { source: 'pricing-calculator', paymentOption: 'full' },
    }];
    const { response, json } = await invoke(paidPlan({
      paymentOption: 'full',
      deposit: 0,
      monthlyPayment: 0,
      months: 0,
    }));
    assert.equal(response.statusCode, 409);
    assert.equal(json.code, 'duplicate_plan');
    assert.equal(created.invoices.length, 0);
    assert.equal(created.schedules.length, 0);
  });

  it('blocks deposit-paid pay in full when a recent plan schedule exists', async () => {
    mockCustomers = [{ id: 'cus_existing', name: 'Zztest Deposit Paid', email: 'zztest.deposit.paid@example.test' }];
    mockSchedules = [{
      id: 'sub_sched_old',
      status: 'not_started',
      created: Math.floor(Date.now() / 1000),
      metadata: { source: 'drray-pricing-calculator' },
    }];
    const { response, json } = await invoke(paidPlan({
      paymentOption: 'full',
      deposit: 0,
      monthlyPayment: 0,
      months: 0,
    }));
    assert.equal(response.statusCode, 409);
    assert.equal(json.code, 'duplicate_plan');
    assert.equal(created.invoices.length, 0);
    assert.equal(created.schedules.length, 0);
  });

  it('blocks a deposit-paid resubmit when a recent installment invoice exists', async () => {
    mockCustomers = [{ id: 'cus_existing', name: 'Zztest Deposit Paid', email: 'zztest.deposit.paid@example.test' }];
    mockInvoices = [{
      id: 'in_installment_old',
      status: 'draft',
      created: Math.floor(Date.now() / 1000),
      metadata: { source: 'pricing-calculator', installmentIndex: '1' },
    }];
    const { response, json } = await invoke(paidPlan({
      paymentOption: 'installment',
      monthlyPayment: 0,
      months: 2,
      installments: [
        { amount: 3658, dueDate: '2027-02-01' },
        { amount: 3658, dueDate: '2027-04-01' },
      ],
    }));
    assert.equal(response.statusCode, 409);
    assert.equal(json.code, 'duplicate_plan');
    assert.equal(created.invoices.length, 0);
    assert.equal(created.schedules.length, 0);
  });

  it('refuses to construct Stripe with a live key', async () => {
    const { response } = await invoke(paidPlan(), { ...stripeEnv(), STRIPE_SECRET_KEY: LIVE_KEY });
    assert.equal(response.statusCode, 500);
    assert.equal(created.customers.length, 0);
    assert.equal(created.invoices.length, 0);
    assert.equal(created.schedules.length, 0);
  });
});
