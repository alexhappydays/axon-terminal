// SEC EDGAR connector (engine/stocks/edgar.js) against a fake request function: fair-access User-Agent
// gate, ticker map, filings timeline, XBRL annual/quarterly/TTM series with restatements, derived Q4s
// and year-to-date differences, tag fallback, margins, cache reuse, stale fallback and request spacing.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Edgar, CONCEPTS, pickConcept, annualSeries, quarterlySeries, ttm, padCik, normalizeTicker } = require('../engine/stocks/edgar');

const UA = 'Jane Tester jane@example.com';
const NOW = Date.UTC(2026, 11, 5, 12);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'axon-edgar-'));

const TICKERS = { fields: ['cik', 'name', 'ticker', 'exchange'], data: [
  [320193, 'Apple Inc.', 'AAPL', 'Nasdaq'],
  [1067983, 'BERKSHIRE HATHAWAY INC', 'BRK-B', 'NYSE'],
  [1067983, 'BERKSHIRE HATHAWAY INC', 'BRK-A', 'NYSE'],
  [70858, 'BANK OF AMERICA CORP', 'BAC', 'NYSE'],
] };

const SUBMISSIONS = {
  cik: '0000320193', name: 'Apple Inc.', tickers: ['AAPL'], exchanges: ['Nasdaq'], sic: '3571', sicDescription: 'Electronic Computers',
  category: 'Large accelerated filer', fiscalYearEnd: '0926', stateOfIncorporation: 'CA', entityType: 'operating',
  website: '', investorWebsite: '', formerNames: [{ name: 'APPLE COMPUTER INC', from: '1994-01-26', to: '2007-01-04' }],
  filings: { recent: {
    accessionNumber: ['0000320193-24-000081', '0000320193-24-000123', '0000320193-25-000010'],
    filingDate: ['2024-08-02', '2024-11-01', '2025-01-15'],
    reportDate: ['2024-06-29', '2024-09-28', '2024-09-28'],
    acceptanceDateTime: ['2024-08-02T06:01:36.000Z', '2024-11-01T06:01:36.000Z', '2025-01-15T16:30:00.000Z'],
    form: ['10-Q', '10-K', '10-K/A'],
    primaryDocument: ['aapl-20240629.htm', 'aapl-20240928.htm', 'aapl-20240928a.htm'],
    primaryDocDescription: ['10-Q', '10-K', 'Amendment'],
  } },
};
const BANK_SUBMISSIONS = { ...SUBMISSIONS, cik: '0000070858', name: 'BANK OF AMERICA CORP', tickers: ['BAC'], sic: '6021', sicDescription: 'National Commercial Banks' };

// One fact. form 10-Q unless the period is a year.
const f = (start, end, val, o = {}) => ({ ...(start ? { start } : {}), end, val, accn: o.accn || `acc-${end}`, fy: o.fy || Number(end.slice(0, 4)),
  fp: o.fp || 'Q', form: o.form || '10-Q', filed: o.filed || '2024-11-01' });
const K = (o = {}) => ({ form: '10-K', fp: 'FY', ...o });
const usd = (facts) => ({ units: { USD: facts } });

const FACTS = { cik: 320193, entityName: 'Apple Inc.', facts: {
  dei: { EntityCommonStockSharesOutstanding: { units: { shares: [f(null, '2025-01-20', 15000, K({ filed: '2025-02-01' }))] } } },
  'us-gaap': {
    RevenueFromContractWithCustomerExcludingAssessedTax: usd([
      f('2023-01-01', '2023-12-31', 400, K({ filed: '2024-02-01' })),
      f('2023-01-01', '2023-12-31', 410, K({ filed: '2025-02-01', fy: 2024 })),   // restated in the next 10-K
      f('2024-01-01', '2024-12-31', 1000, K({ filed: '2025-02-01' })),
      f('2024-01-01', '2024-03-31', 200, { filed: '2024-05-01' }),
      f('2024-04-01', '2024-06-30', 250, { filed: '2024-08-01' }),
      f('2024-01-01', '2024-06-30', 450, { filed: '2024-08-01' }),            // 6M YTD: neither annual nor quarterly
      f('2024-07-01', '2024-09-30', 260, { filed: '2024-11-01' }),
    ]),
    Revenues: usd([
      f('2021-01-01', '2021-12-31', 300, K({ filed: '2022-02-01' })),       // older tag: history only it has
      f('2023-01-01', '2023-12-31', 999, K({ filed: '2024-02-01' })),       // period the newer tag covers: ignored
    ]),
    NetIncomeLoss: usd([
      f('2023-10-01', '2023-12-31', 10, { form: '10-K', filed: '2024-02-01' }),
      f('2024-01-01', '2024-03-31', 20),
      f('2024-04-01', '2024-06-30', 30),
      f('2024-07-10', '2024-10-05', 40),                                      // gap after Q2: not contiguous
      f('2024-01-01', '2024-12-31', 120, K({ filed: '2025-02-01' })),
    ]),
    GrossProfit: usd([
      f('2024-01-01', '2024-12-31', 400, K({ filed: '2025-02-01' })),
      f('2024-01-02', '2024-03-31', 80),                                      // period differs from revenue's Q1
    ]),
    EarningsPerShareDiluted: { units: { 'USD/shares': [
      f('2024-01-01', '2024-03-31', 1.1), f('2024-04-01', '2024-06-30', 1.2), f('2024-07-01', '2024-09-30', 1.3),
      f('2024-01-01', '2024-12-31', 5, K({ filed: '2025-02-01' })),
    ] } },
    NetCashProvidedByUsedInOperatingActivities: usd([                         // cash flow: only year-to-date after Q1
      f('2024-01-01', '2024-03-31', 100), f('2024-01-01', '2024-06-30', 220), f('2024-01-01', '2024-09-30', 330),
      f('2024-01-01', '2024-12-31', 500, K({ filed: '2025-02-01' })),
    ]),
    PaymentsToAcquirePropertyPlantAndEquipment: usd([
      f('2024-01-01', '2024-03-31', 10), f('2024-04-01', '2024-06-30', 10), f('2024-07-01', '2024-09-30', 10),
      f('2024-01-01', '2024-12-31', 50, K({ filed: '2025-02-01' })),
    ]),
    CashAndCashEquivalentsAtCarryingValue: usd([
      f(null, '2023-12-31', 50, K({ filed: '2024-02-01' })),
      f(null, '2024-03-31', 60, { filed: '2024-05-01' }),
      f(null, '2023-12-31', 50, { filed: '2024-05-01' }),
      f(null, '2024-12-31', 70, K({ filed: '2025-02-01' })),
    ]),
    SomethingUnused: usd([f('2024-01-01', '2024-12-31', 1, K())]),
  },
} };

function fakeSec({ delayMs = 0 } = {}) {
  const calls = [];
  let active = 0;
  const fn = async (opts) => {
    active++; fn.maxActive = Math.max(fn.maxActive, active);
    calls.push({ ...opts, at: Date.now() });
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (fn.fail) { const e = new Error('data.sec.gov: HTTP ' + fn.fail); e.status = fn.fail; throw e; }
      const u = opts.url;
      const body = u.endsWith('company_tickers_exchange.json') ? TICKERS
        : u.endsWith('submissions/CIK0000320193.json') ? SUBMISSIONS
          : u.endsWith('submissions/CIK0000070858.json') ? BANK_SUBMISSIONS
            : u.includes('companyfacts/CIK') ? FACTS : null;
      if (!body) { const e = new Error('HTTP 404'); e.status = 404; throw e; }
      return { data: JSON.parse(JSON.stringify(body)), status: 200, headers: {}, ms: 1, attempts: 1 };
    } finally { active--; }
  };
  fn.calls = calls; fn.maxActive = 0; fn.fail = null;
  return fn;
}

const make = (o = {}) => {
  const request = o.request || fakeSec();
  const e = new Edgar({ dir: o.dir || tmp(), getUserAgent: () => ('ua' in o ? o.ua : UA), request, now: o.now || (() => NOW), spacingMs: o.spacingMs ?? 0 });
  return { e, request };
};

test('no declared User-Agent: every network method fails closed with the fair-access message, no request made', async () => {
  for (const ua of [null, '', 'Jane Tester']) {
    const { e, request } = make({ ua });
    assert.equal(e.configured(), false);
    for (const call of [() => e.tickers(), () => e.cikFor('AAPL'), () => e.profile('AAPL'), () => e.filings('AAPL'), () => e.financials('AAPL')]) {
      await assert.rejects(call, (err) => err.message === 'SEC EDGAR needs a declared User-Agent with your contact email (SEC fair-access rule). Set it in Settings (F7) › API keys › SEC EDGAR contact, for example: Jane Doe jane@example.com');
    }
    assert.equal(request.calls.length, 0);
    assert.equal(e.status().requests, 0);
  }
  assert.equal(make().e.configured(), true);
});

test('ticker map and CIK lookup: SEC writes class shares with a dash, BRK.B resolves', async () => {
  const { e, request } = make();
  const map = await e.tickers();
  assert.deepEqual(map.AAPL, { cik: 320193, name: 'Apple Inc.', exchange: 'Nasdaq' });
  assert.equal(await e.cikFor('BRK.B'), 1067983);
  assert.equal(await e.cikFor('brk/b'), 1067983);
  assert.equal(await e.cikFor('BRK-A'), 1067983);
  assert.equal(await e.cikFor('ZZZZ'), null);
  assert.equal(request.calls.length, 1, 'ticker file fetched once');
  const h = request.calls[0].headers;
  assert.equal(h['User-Agent'], UA);
  assert.equal(h['Accept-Encoding'], 'gzip, deflate');
  assert.equal(request.calls[0].timeoutMs, 20000);
  assert.equal(normalizeTicker(' brk.b '), 'BRK-B');
  assert.equal(padCik(320193), '0000320193');
  assert.throws(() => padCik('x'));
  await assert.rejects(() => e.profile('ZZZZ'), /no company for ticker ZZZZ/);
});

test('profile: submissions fields, financial SIC flag, source; User-Agent never written to the cache', async () => {
  const dir = tmp();
  const { e, request } = make({ dir });
  const p = await e.profile('AAPL');
  assert.equal(request.calls[1].url, 'https://data.sec.gov/submissions/CIK0000320193.json');
  assert.equal(p.cik, 320193); assert.equal(p.name, 'Apple Inc.'); assert.equal(p.sic, '3571'); assert.equal(p.fiscalYearEnd, '0926');
  assert.equal(p.isFinancial, false); assert.equal(p.formerNames.length, 1);
  assert.deepEqual(p.source, { url: 'https://data.sec.gov/submissions/CIK0000320193.json', fetchedAt: NOW });
  assert.equal((await e.profile('BAC')).isFinancial, true);
  for (const file of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.ok(!text.includes('jane@example.com'), `${file} must not contain the User-Agent`);
  }
});

test('filings: newest first, amendment flag, archive URLs, form filter and limit', async () => {
  const { e } = make();
  const all = await e.filings('AAPL');
  assert.deepEqual(all.map((x) => x.form), ['10-K/A', '10-K', '10-Q']);
  const k = all[1];
  assert.deepEqual(k, {
    accession: '0000320193-24-000123', form: '10-K', filingDate: '2024-11-01', acceptedAt: '2024-11-01T06:01:36.000Z', reportDate: '2024-09-28',
    primaryDocument: 'aapl-20240928.htm', description: '10-K', isAmendment: false,
    url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm',
    indexUrl: 'https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/',
  });
  assert.equal(all[0].isAmendment, true);
  assert.deepEqual((await e.filings('AAPL', { forms: ['10-K', '10-K/A'] })).map((x) => x.form), ['10-K/A', '10-K']);
  assert.equal((await e.filings('AAPL', { limit: 1 })).length, 1);
});

test('annual vs quarterly split by duration; YTD 6M fact is neither', () => {
  const facts = pickConcept(FACTS, CONCEPTS.revenue).facts;
  const a = annualSeries(facts);
  assert.deepEqual(a.map((p) => p.end), ['2021-12-31', '2023-12-31', '2024-12-31']);
  const q = quarterlySeries(facts).filter((p) => !p.derived);
  assert.deepEqual(q.map((p) => [p.start, p.end, p.value]), [['2024-01-01', '2024-03-31', 200], ['2024-04-01', '2024-06-30', 250], ['2024-07-01', '2024-09-30', 260]]);
  assert.ok(!a.concat(q).some((p) => p.end === '2024-06-30' && p.start === '2024-01-01'));
});

test('restatement: latest filed value kept, first reported value recorded', () => {
  const a = annualSeries(pickConcept(FACTS, CONCEPTS.revenue).facts);
  const fy23 = a.find((p) => p.end === '2023-12-31');
  assert.equal(fy23.value, 410); assert.equal(fy23.restated, true); assert.equal(fy23.firstReported, 400);
  assert.equal(fy23.filed, '2025-02-01'); assert.equal(fy23.fy, 2023, 'fiscal year from the original filing');
  assert.equal(a.find((p) => p.end === '2024-12-31').restated, undefined);
});

test('Q4 derived only when Q1–Q3 tile the fiscal year, never for EPS', () => {
  const q = quarterlySeries(pickConcept(FACTS, CONCEPTS.revenue).facts);
  const q4 = q.find((p) => p.end === '2024-12-31');
  assert.deepEqual([q4.start, q4.value, q4.derived, q4.method, q4.fp], ['2024-10-01', 290, true, 'FY − Q1 − Q2 − Q3', 'Q4']);
  const ni = quarterlySeries(pickConcept(FACTS, CONCEPTS.netIncome).facts);
  assert.ok(!ni.some((p) => p.derived), 'Q3 does not follow Q2: no Q4');
  const eps = quarterlySeries(pickConcept(FACTS, CONCEPTS.epsDiluted).facts, CONCEPTS.epsDiluted);
  assert.equal(eps.length, 3); assert.ok(!eps.some((p) => p.end === '2024-12-31'));
  assert.match(ttm(eps, CONCEPTS.epsDiluted).reason, /not additive/);
});

test('year-to-date cash flow becomes discrete quarters (marked derived), then Q4, FCF and TTM', () => {
  const q = quarterlySeries(pickConcept(FACTS, CONCEPTS.cfo).facts);
  assert.deepEqual(q.map((p) => [p.start, p.end, p.value, !!p.derived]), [
    ['2024-01-01', '2024-03-31', 100, false], ['2024-04-01', '2024-06-30', 120, true], ['2024-07-01', '2024-09-30', 110, true], ['2024-10-01', '2024-12-31', 170, true]]);
  assert.equal(q[1].method, '6M YTD − 3M YTD');
});

test('TTM: sum of four contiguous quarters, null with a reason otherwise', () => {
  const rev = ttm(quarterlySeries(pickConcept(FACTS, CONCEPTS.revenue).facts));
  assert.deepEqual(rev, { value: 1000, start: '2024-01-01', end: '2024-12-31', quarters: ['2024-03-31', '2024-06-30', '2024-09-30', '2024-12-31'], usesDerived: true });
  const ni = ttm(quarterlySeries(pickConcept(FACTS, CONCEPTS.netIncome).facts));
  assert.equal(ni.value, null); assert.match(ni.reason, /not contiguous/);
  assert.match(ttm([]).reason, /only 0/);
  assert.match(ttm([], { kind: 'instant' }).reason, /balance-sheet/);
});

test('tag fallback: the tag with the newest data wins; other tags only fill periods it lacks', () => {
  const p = pickConcept(FACTS, CONCEPTS.revenue);
  assert.equal(p.tag, 'RevenueFromContractWithCustomerExcludingAssessedTax');
  assert.deepEqual(p.tags, ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues']);
  const a = annualSeries(p.facts);
  assert.equal(a[0].tag, 'Revenues'); assert.equal(a[0].value, 300);
  assert.equal(a[1].value, 410, 'covered period keeps the chosen tag');
  // A company that moved back to 'Revenues' later: that tag is newer, so it is chosen even though it is second.
  const switched = { facts: { 'us-gaap': {
    RevenueFromContractWithCustomerExcludingAssessedTax: usd([f('2019-01-01', '2019-12-31', 5, K())]),
    Revenues: usd([f('2024-01-01', '2024-12-31', 9, K())]),
  } } };
  const s = pickConcept(switched, CONCEPTS.revenue);
  assert.equal(s.tag, 'Revenues');
  assert.deepEqual(annualSeries(s.facts).map((x) => [x.end, x.tag]), [['2019-12-31', 'RevenueFromContractWithCustomerExcludingAssessedTax'], ['2024-12-31', 'Revenues']]);
  assert.equal(pickConcept(switched, CONCEPTS.grossProfit), null);
});

test('financials: concepts, instants, margins only on matching periods, FCF, notes', async () => {
  const { e, request } = make();
  const fin = await e.financials('AAPL');
  assert.ok(request.calls.some((c) => c.url === 'https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json'));
  assert.equal(fin.name, 'Apple Inc.'); assert.equal(fin.currency, 'USD'); assert.equal(fin.isFinancial, false);
  assert.equal(fin.concepts.revenue.ttm.value, 1000);
  const gm = fin.derived.grossMargin;
  assert.deepEqual(gm.annual, [{ start: '2024-01-01', end: '2024-12-31', value: 0.4 }], 'FY2023 has revenue but no gross profit: no margin');
  assert.deepEqual(gm.quarterly, [], 'gross profit Q1 period differs from revenue Q1: no margin');
  assert.equal(fin.derived.netMargin.annual[0].value, 0.12);
  assert.deepEqual(fin.derived.fcf.annual.map((p) => p.value), [450]);
  assert.deepEqual(fin.derived.fcf.quarterly.map((p) => p.value), [90, 110, 100, 150]);
  assert.equal(fin.derived.fcf.ttm.value, 450);
  assert.match(fin.derived.fcf.method, /computed by AXIOM/);
  const cash = fin.concepts.cash;
  assert.deepEqual(cash.annual.map((p) => [p.end, p.value]), [['2023-12-31', 50], ['2024-12-31', 70]]);
  assert.deepEqual(cash.quarterly.map((p) => p.end), ['2023-12-31', '2024-03-31', '2024-12-31']);
  assert.equal(cash.quarterly[0].filed, '2024-05-01', 'latest filing wins');
  assert.equal(fin.concepts.sharesOutstanding.quarterly[0].value, 15000);
  assert.equal(fin.concepts.operatingIncome.missing, true);
  assert.deepEqual(fin.concepts.operatingIncome.annual, [], 'missing stays missing, never zero');
  assert.ok(fin.notes.some((n) => /Operating income: not reported/.test(n)));
  const bank = await e.financials('BAC');
  assert.equal(bank.isFinancial, true);
  assert.equal(bank.notes[0], 'Financial institution (SIC 6021): gross margin and free cash flow may not be meaningful.');
});

test('cache: second call within the TTL makes no request; after the TTL it refetches', async () => {
  let t = NOW;
  const { e, request } = make({ now: () => t });
  await e.financials('AAPL');
  const n = request.calls.length;
  await e.financials('AAPL'); await e.filings('AAPL'); await e.profile('AAPL');
  assert.equal(request.calls.length, n);
  t += 7 * 3600e3;   // submissions (6h) expired, ticker map and facts (24h) not
  await e.profile('AAPL');
  assert.equal(request.calls.length, n + 1);
  assert.match(request.calls.at(-1).url, /submissions/);
});

test('network failure with a cached copy returns it marked stale; without one the error is explained', async () => {
  const dir = tmp();
  await make({ dir }).e.financials('AAPL');
  const request = fakeSec();
  request.fail = 503;
  const { e } = make({ dir, request, now: () => NOW + 48 * 3600e3 });   // new instance reads the disk cache
  const fin = await e.financials('AAPL');
  assert.equal(fin.stale, true); assert.match(fin.error, /HTTP 503/);
  assert.equal(fin.concepts.revenue.ttm.value, 1000);
  assert.ok(fin.notes.some((n) => /cached data/.test(n)));
  assert.match(e.status().lastError, /503/);
  for (const [st, re] of [[403, /refused the request \(HTTP 403\)/], [404, /no data for this company/], [429, /rate-limited/]]) {
    const r = fakeSec(); r.fail = st;
    await assert.rejects(() => make({ request: r }).e.tickers(), re);
  }
});

test('requests are serialized and spaced', async () => {
  const request = fakeSec({ delayMs: 5 });
  const { e } = make({ request, spacingMs: 40 });
  await Promise.all([e.filings('AAPL'), e.financials('AAPL'), e.profile('BAC')]);
  assert.equal(request.maxActive, 1, 'one request at a time');
  assert.ok(request.calls.length >= 4);
  for (let i = 1; i < request.calls.length; i++) assert.ok(request.calls[i].at - request.calls[i - 1].at >= 38, `gap ${i}`);
  assert.equal(e.status().requests, request.calls.length);
});
