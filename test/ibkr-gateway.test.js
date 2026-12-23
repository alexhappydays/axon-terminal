'use strict';
// IBKR Client Portal Gateway adapter: order replies, unknown outcomes, account parsing, paper-only validation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { IbkrGateway, IbkrError, HOST } = require('../engine/ibkr/gateway');

/** Fake gateway: routes "METHOD path" to handlers; records every call. */
function fake(routes) {
  const calls = [];
  const request = async ({ method, path, body }) => {
    calls.push({ method, path, body });
    for (const [k, fn] of Object.entries(routes)) {
      const [m, p] = k.split(' ');
      if (m === method && (p.endsWith('*') ? path.startsWith(p.slice(0, -1)) : path === p)) return fn({ method, path, body, calls });
    }
    return { status: 404, data: { error: `no route ${method} ${path}` } };
  };
  return { request, calls };
}
const ok = (data) => ({ status: 200, data });
const session = { 'POST /iserver/auth/status': () => ok({ authenticated: true, connected: true }) };
const gw = (routes) => { const f = fake({ ...session, ...routes }); return { g: new IbkrGateway({ request: f.request, wait: async () => {} }), calls: f.calls }; };

test('loopback only: the host is fixed to 127.0.0.1 and certificate relaxation sits on that request alone', () => {
  assert.equal(HOST, '127.0.0.1');
  const src = fs.readFileSync(require.resolve('../engine/ibkr/gateway'), 'utf8');
  assert.equal((src.match(/rejectUnauthorized/g) || []).length, 1);   // one request, one place
  assert.deepEqual(src.match(/\bhost: \S+/g), ['host: HOST,'], 'no other host');
});

test('placeOrder answers confirmation questions and returns the order id and messages', async () => {
  const { g, calls } = gw({
    'POST /iserver/account/DU1/orders': () => ok([{ id: 'q1', message: ['You are submitting an order without market data.'] }]),
    'POST /iserver/reply/q1': () => ok([{ order_id: '987', order_status: 'PreSubmitted' }]),
  });
  const r = await g.placeOrder('DU1', { conid: 22, side: 'BUY', qty: 1, cOID: 'axovn-2026-12-14-in' });
  assert.deepEqual(r, { orderId: '987', status: 'PreSubmitted', messages: ['You are submitting an order without market data.'] });
  const sent = calls.find((c) => c.path === '/iserver/account/DU1/orders');
  assert.deepEqual(sent.body.orders[0], { acctId: 'DU1', conid: 22, orderType: 'MKT', side: 'BUY', quantity: 1, tif: 'DAY', cOID: 'axovn-2026-12-14-in' });
  assert.equal(calls.filter((c) => c.path.startsWith('/iserver/account/DU1/orders')).length, 1, 'sent once');
});

test('order outcomes: timeout and 5xx are unknown (definite:false); refused connection and IBKR errors are definite', async () => {
  const timeout = new IbkrGateway({ request: async () => { throw Object.assign(new Error('no reply'), { code: 'ETIMEDOUT' }); } });
  await assert.rejects(timeout.placeOrder('DU1', { conid: 1, side: 'BUY', qty: 1, cOID: 'axovn-x-in' }), (e) => e instanceof IbkrError && e.definite === false);
  await assert.rejects(timeout.orders(), (e) => e.definite === true);
  const refused = new IbkrGateway({ request: async () => { throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }); } });
  await assert.rejects(refused.placeOrder('DU1', { conid: 1, side: 'BUY', qty: 1, cOID: 'axovn-x-in' }), (e) => e.definite === true && /not running/.test(e.message));
  const five = gw({ 'POST /iserver/account/DU1/orders': () => ({ status: 503, data: null }) }).g;
  await assert.rejects(five.placeOrder('DU1', { conid: 1, side: 'BUY', qty: 1, cOID: 'axovn-x-in' }), (e) => e.definite === false);
  const rej = gw({ 'POST /iserver/account/DU1/orders': () => ok({ error: 'insufficient margin' }) }).g;
  await assert.rejects(rej.placeOrder('DU1', { conid: 1, side: 'BUY', qty: 1, cOID: 'axovn-x-in' }), (e) => e.definite === true && /insufficient margin/.test(e.message));
  await assert.rejects(rej.placeOrder('DU1', { conid: 1, side: 'BUY', qty: 1.5, cOID: 'axovn-x-in' }), /whole number/);
  await assert.rejects(rej.placeOrder('DU1', { conid: 1, side: 'BUY', qty: 1, cOID: '' }), /client order id/);
});

test('not logged in: a clear message; an idle session is initialised once', async () => {
  let n = 0;
  const { g, calls } = { ...gw({}), ...(() => { const f = fake({ 'POST /iserver/auth/status': () => ok({ authenticated: n++ > 0, connected: true }), 'POST /iserver/auth/ssodh/init': () => ok({}) }); return { g: new IbkrGateway({ request: f.request, wait: async () => {} }), calls: f.calls }; })() };
  await g.ensureSession();
  assert.equal(calls.filter((c) => c.path === '/iserver/auth/ssodh/init').length, 1);
  const out = new IbkrGateway({ request: async () => ok({ authenticated: false, connected: false }), wait: async () => {} });
  await assert.rejects(out.ensureSession(), /not logged in: open https:\/\/localhost:5000/);
});

test('account: net liquidation and positions parsed; paper accounts recognised', async () => {
  const { g } = gw({
    'GET /iserver/accounts': () => ok({ accounts: ['DU55'], selectedAccount: 'DU55' }),
    'GET /portfolio/accounts': () => ok([{ id: 'DU55' }]),
    'GET /portfolio/DU55/summary': () => ok({ netliquidation: { amount: 61234.5, currency: 'USD' } }),
    'GET /portfolio/DU55/positions/0': () => ok([{ conid: 22, position: 1, mktPrice: 25010, avgCost: 50000, contractDesc: 'MNQ MAR27' }, { conid: 5, position: 0 }]),
  });
  const a = await g.account();
  assert.equal(a.id, 'DU55'); assert.equal(a.paper, true); assert.equal(a.netLiq, 61234.5);
  assert.deepEqual(a.positions.map((p) => [p.conid, p.qty]), [[22, 1]]);
});

const paperRoutes = (acct, orders) => ({
  'GET /iserver/accounts': () => ok({ accounts: [acct], selectedAccount: acct }),
  'GET /portfolio/accounts': () => ok([]),
  [`GET /portfolio/${acct}/summary`]: () => ok({ netliquidation: { amount: 1e6 } }),
  [`GET /portfolio/${acct}/positions/0`]: () => ok([]),
  'GET /trsrv/futures*': () => ok({ MNQ: [{ conid: 22, expirationDate: 20270319 }] }),
  'GET /iserver/marketdata/snapshot*': () => ok([{ conid: 22, 31: 'C25000.25' }]),
  [`POST /iserver/account/${acct}/orders`]: ({ body }) => { orders.push({ orderId: '5', order_ref: body.orders[0].cOID, status: 'Submitted', conid: 22 }); return ok([{ order_id: '5', order_status: 'Submitted' }]); },
  'GET /iserver/account/orders': () => ok({ orders }),
  [`DELETE /iserver/account/${acct}/order/5`]: () => { orders[0].status = 'Cancelled'; return ok({ msg: 'Request was submitted' }); },
});

test('validate: refuses a real-money account without sending any order', async () => {
  const { g, calls } = gw(paperRoutes('U7777777', []));
  const r = await g.validate({ pick: (l) => l[0] });
  assert.equal(r.ok, false); assert.match(r.error, /real-money account/);
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path.includes('/orders')).length, 0);
});

test('validate on a paper account: resting limit 15% under, found by cOID, cancelled, confirmed', async () => {
  const orders = [];
  const { g, calls } = gw(paperRoutes('DU999999', orders));
  const r = await g.validate({ pick: (l) => l[0] });
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  const sent = calls.find((c) => c.method === 'POST' && c.path === '/iserver/account/DU999999/orders').body.orders[0];
  assert.equal(sent.orderType, 'LMT'); assert.equal(sent.price, 21250.25);   // 25000.25 x 0.85 rounded to the 0.25 tick
  assert.equal(r.steps.map((s) => s.name).join(','), 'gateway session,paper account,contract,price,place resting order,find by client order id,cancel,confirm cancelled');
});
