import type { Figure, FigureKind, Period } from '../shared/types.ts';

/**
 * What Proscenium knows about UK investment platforms. Every rule here was read
 * on its source page on the date below. When updating, read the source again,
 * change the rule and its figures, then move the date.
 *
 * Give a figure an end date unless its source really has none. After that date
 * nothing is said about it, which is better than repeating last year's number.
 */
export const CHECKED = '2026-12-31';

/** Figure names are written to sit inside a sentence: “£3,000 is the capital gains exempt amount”. */
export interface BuiltInRule { id: string; title: string; text: string; words: string[]; figures?: Figure[]; source: { name: string; url: string } }
export interface BuiltInArea {
  id: string; name: string; why: string;
  /** 1 is the most serious. This is a judgement about harm to customers, not an official ranking. */
  importance: 1 | 2 | 3;
  /** Any one of these is enough. Words in capitals only match in capitals. */
  words: string[];
  /** These only count in runs that clearly test an investment platform, as other sites use them too. */
  hints: string[];
  rules: BuiltInRule[];
}

const year = (y: number) => ({ from: `${y}-04-06`, to: `${y + 1}-04-05` });
const pounds = (n: number) => `£${n.toLocaleString('en-GB')}`;
const show: Record<FigureKind, (n: number) => string> = { money: pounds, percent: n => `${n}%`, days: n => `${n} days`, age: n => `${n}` };
/** One value per run of tax years: [first year, last year, value], where 2026 is 6 April 2026 to 5 April 2027. */
const yearly = (name: string, kind: FigureKind, ...rows: [first: number, last: number, value: number][]): Figure =>
  ({ name, kind, periods: rows.map(([first, last, value]): Period => ({ value, text: show[kind](value), from: year(first).from, to: year(last).to })) });
const always = (name: string, kind: FigureKind, value: number, text = show[kind](value)): Figure => ({ name, kind, periods: [{ value, text, from: null, to: null }] });

const GOV = 'https://www.gov.uk';
const FCA = 'https://handbook.fca.org.uk/handbook';
const isaGuide = (page = '') => ({ name: 'GOV.UK: Individual Savings Accounts', url: `${GOV}/individual-savings-accounts${page}` });
const pensionRates = { name: 'HMRC: Pension schemes rates', url: `${GOV}/government/publications/rates-and-allowances-pension-schemes/pension-schemes-rates` };
const budget = `${GOV}/government/publications/budget-2026-overview-of-tax-legislation-and-rates-ootlar`;

export const AREAS: BuiltInArea[] = [
  {
    id: 'client-money', name: 'Client money and assets', importance: 1,
    why: 'This is customers’ own money and investments, held for them by the platform.',
    words: ['client money', 'client asset', 'client bank account', 'CASS', 'safe custody', 'custody asset', 'custody reconciliation', 'cash reconciliation', 'fscs'],
    hints: ['custody', 'reconciliation', 'reconcile', 'cash balance', 'available cash', 'deposit', 'withdrawal', 'withdraw', 'withdraw cash', 'add cash', 'add money', 'ledger'],
    rules: [
      { id: 'cass-banking', title: 'Paying in client money', words: ['deposit', 'add cash', 'add money', 'receipt', 'bank account', 'payment', 'cheque'], text: 'Client money must be placed promptly in a client bank account, or another account the rules allow. Cash and cheques must be paid in no later than the next business day.', source: { name: 'FCA Handbook: CASS 7.13', url: `${FCA}/cass7/cass7s20` } },
      { id: 'cass-internal', title: 'Daily client money reconciliation', words: ['reconciliation', 'reconcile', 'ledger', 'balance', 'internal'], text: 'The firm must reconcile its own client money records every business day, using the position at the close of the previous business day.', source: { name: 'FCA Handbook: CASS 7.15', url: `${FCA}/cass7/cass7s22` } },
      { id: 'cass-external', title: 'Client money reconciliation with banks', words: ['reconciliation', 'reconcile', 'external', 'bank'], text: 'Records must be checked against the banks holding the money as often as necessary, and at least once a month. Firms dealing every day should normally do it every business day.', source: { name: 'FCA Handbook: CASS 7.15', url: `${FCA}/cass7/cass7s22` } },
      { id: 'cass-custody', title: 'Custody asset reconciliation', words: ['custody', 'asset', 'holding', 'position', 'units'], text: 'Records of the investments held for customers must be checked against those of the custodians, registrars and others holding them, normally at least once a month.', source: { name: 'FCA Handbook: CASS 6.6', url: `${FCA}/cass6/cass6s6` } },
      {
        id: 'fscs', title: 'FSCS protection', words: ['fscs', 'compensation', 'protected', 'protection'], text: 'If a firm fails, FSCS covers investment claims up to £85,000 per person, per firm. For cash with a bank that failed after 30 November 2025 the limit is £120,000 per person, per bank. It was £85,000 before.',
        figures: [
          { name: 'FSCS limit for bank deposits', kind: 'money', periods: [{ value: 85000, text: '£85,000', from: '2017-01-30', to: '2025-11-30' }, { value: 120000, text: '£120,000', from: '2025-12-01', to: null }] },
          { name: 'FSCS limit for investments', kind: 'money', periods: [{ value: 85000, text: '£85,000', from: '2019-04-01', to: null }] },
        ],
        source: { name: 'FSCS: What we cover', url: 'https://www.fscs.org.uk/what-we-cover/' },
      },
    ],
  },
  {
    id: 'pensions', name: 'Pensions and drawdown', importance: 1,
    why: 'Mistakes can cost customers tax they can’t get back, or let them take money too early.',
    words: ['pension', 'sipp', 'drawdown', 'ufpls', 'pcls', 'crystallisation', 'crystallise', 'crystallised', 'uncrystallised', 'mpaa', 'lump sum allowance', 'tax free cash', 'tax free lump sum', 'annuity', 'tapered annual allowance'],
    hints: ['retirement', 'annual allowance', 'carry forward', 'lump sum', 'tax relief'],
    rules: [
      { id: 'pension-aa', title: 'Annual allowance', words: ['annual allowance', 'allowance', 'contribution', 'contribute', 'pay in', 'limit'], text: 'The most that can go into someone’s pensions in a tax year, from them and anyone else, before a tax charge. Unused allowance from the previous 3 tax years can usually be carried forward.', figures: [yearly('pension annual allowance', 'money', [2016, 2022, 40000], [2023, 2027, 60000])], source: pensionRates },
      { id: 'pension-mpaa', title: 'Money purchase annual allowance', words: ['mpaa', 'money purchase', 'flexible access', 'flexibly accessed', 'flexi access'], text: 'A lower allowance that applies once someone has taken money flexibly, such as income from flexi-access drawdown.', figures: [yearly('money purchase annual allowance', 'money', [2020, 2022, 4000], [2023, 2027, 10000])], source: pensionRates },
      { id: 'pension-taper', title: 'Tapered annual allowance', words: ['taper', 'tapered', 'adjusted income', 'threshold income', 'high earner', 'high income'], text: 'With threshold income over £200,000 and adjusted income over £260,000, the annual allowance falls by £1 for every £2 of adjusted income over £260,000, down to a minimum.', figures: [yearly('minimum tapered annual allowance', 'money', [2020, 2022, 4000], [2023, 2026, 10000]), yearly('adjusted income limit', 'money', [2020, 2022, 240000], [2023, 2027, 260000]), yearly('threshold income limit', 'money', [2020, 2026, 200000])], source: { name: 'GOV.UK: Tapered annual allowance', url: `${GOV}/guidance/pension-schemes-work-out-your-tapered-annual-allowance` } },
      { id: 'pension-relief', title: 'Tax relief on contributions', words: ['tax relief', 'relief', 'gross', 'net contribution', 'contribution', 'top up'], text: 'Personal pensions claim basic-rate relief of 20% and add it to the pot, so £80 paid in becomes £100. Relief is limited to 100% of UK earnings, or £3,600 before tax (£2,880 paid in) if that’s more.', figures: [always('pension contribution limit with little or no earnings', 'money', 3600), always('amount paid in to reach £3,600 with tax relief', 'money', 2880)], source: { name: 'GOV.UK: Tax on private pension contributions', url: `${GOV}/tax-on-your-private-pension/pension-tax-relief` } },
      { id: 'pension-lsa', title: 'Tax-free lump sums', words: ['lump sum', 'tax free', 'pcls', 'ufpls', '25'], text: 'Usually up to 25% of a pension can be taken tax-free, up to the lump sum allowance across all of someone’s pensions. A separate, higher allowance also counts serious ill-health and some death benefit lump sums.', figures: [yearly('lump sum allowance', 'money', [2024, 2027, 268275]), yearly('lump sum and death benefit allowance', 'money', [2024, 2027, 1073100]), always('tax-free share of a pension', 'percent', 25)], source: pensionRates },
      {
        id: 'pension-age', title: 'Minimum pension age', words: ['minimum pension age', 'pension age', 'age', 'aged', 'early', '55', '57', 'eligibility', 'eligible'], text: 'Pensions can’t normally be taken before 55, or before 57 from 6 April 2028. Some people have a protected lower age, and ill health is an exception.',
        figures: [{ name: 'normal minimum pension age', kind: 'age', periods: [{ value: 55, text: '55', from: '2010-04-06', to: '2028-04-05' }, { value: 57, text: '57', from: '2028-04-06', to: null }] }],
        source: { name: 'HMRC: Increasing normal minimum pension age', url: `${GOV}/government/publications/increasing-normal-minimum-pension-age/increasing-normal-minimum-pension-age` },
      },
      { id: 'pension-cash-warning', title: 'Drawdown without advice', words: ['drawdown', 'cash warning', 'pathway', 'investment pathway', 'warning'], text: 'If a customer without an adviser would end up with more than 50% of their drawdown fund in cash-like investments, the firm must check they mean to do it and give a cash warning, then repeat the warning every year.', source: { name: 'FCA Handbook: COBS 19.10', url: `${FCA}/cobs19/cobs19s20` } },
    ],
  },
  {
    id: 'isas', name: 'ISAs', importance: 1,
    why: 'Paying in too much, or moving money the wrong way, can lose customers their tax-free allowance.',
    words: ['isa', 'jisa', 'LISA', 'individual savings account'],
    hints: ['lisa', 'subscription limit', 'tax year end', 'additional permitted subscription'],
    rules: [
      { id: 'isa-allowance', title: 'ISA allowance', words: ['allowance', 'subscription', 'subscribe', 'limit', 'contribution', 'pay in', 'top up', 'remaining', 'over subscribe', 'oversubscribe', 'oversubscription', 'maximum'], text: 'The most someone can pay into all their adult ISAs in a tax year. It can be split between any types and any number of accounts, except that only one Lifetime ISA can be paid into each year.', figures: [yearly('ISA allowance', 'money', [2024, 2027, 20000])], source: isaGuide('/how-isas-work') },
      {
        id: 'isa-cash', title: 'Cash ISA limit', words: ['cash isa', 'under 65', 'over 65', '65'], text: 'There’s no separate limit for cash ISAs. A £12,000 limit for people under 65 was due on 6 April 2027, but Budget 2026 dropped it, and regulations have been made to revoke it before it applies.',
        figures: [{ ...yearly('cash ISA limit', 'money', [2024, 2027, 20000]), dropped: [{ value: 12000, text: '£12,000', note: 'A £12,000 cash ISA limit for people under 65 was due on 6 April 2027, but Budget 2026 dropped it. The limit stays at £20,000.' }] }],
        source: { name: 'HMRC: ISA changes to reporting', url: `${GOV}/government/publications/changes-to-individual-savings-account-reporting/individual-savings-account-changes-to-reporting` },
      },
      { id: 'isa-junior', title: 'Junior ISAs', words: ['junior', 'jisa', 'child', 'children', 'parent', 'guardian'], text: 'For under-18s, with their own allowance across one cash and one stocks and shares account. The child can take control at 16 but can’t withdraw until 18, when it becomes an adult ISA. Money can’t move between a Junior ISA and an adult ISA.', figures: [yearly('Junior ISA allowance', 'money', [2024, 2027, 9000])], source: { name: 'GOV.UK: Junior ISAs', url: `${GOV}/junior-individual-savings-accounts` } },
      { id: 'isa-lifetime', title: 'Lifetime ISA payments and bonus', words: ['lifetime', 'lisa', 'bonus', 'first home', 'first time buyer'], text: 'Opened between 18 and 39, and paid into until 50. The government adds a 25% bonus, up to £1,000 a year. What’s paid in also counts towards the main ISA allowance.', figures: [{ name: 'Lifetime ISA limit', kind: 'money', periods: [{ value: 4000, text: '£4,000', from: '2026-04-06', to: '2027-04-05' }] }, { name: 'most Lifetime ISA bonus in a year', kind: 'money', periods: [{ value: 1000, text: '£1,000', from: '2026-04-06', to: '2027-04-05' }] }], source: { name: 'GOV.UK: Lifetime ISA', url: `${GOV}/lifetime-isa` } },
      {
        id: 'isa-lifetime-charge', title: 'Lifetime ISA withdrawal charge', words: ['lifetime', 'lisa', 'withdrawal', 'withdraw', 'charge', 'penalty', 'property'], text: 'Taking money out costs 25%, unless it’s for a first home costing £450,000 or less, or the customer is 60 or over or terminally ill. Since 29 October 2026 the charge is 20% when a first home costs more than £450,000.',
        figures: [always('Lifetime ISA property price limit', 'money', 450000), { name: 'Lifetime ISA charge for a first home over £450,000', kind: 'percent', periods: [{ value: 25, text: '25%', from: '2021-04-06', to: '2026-10-28' }, { value: 20, text: '20%', from: '2026-10-29', to: null }] }],
        source: { name: 'HMRC: Lifetime ISA withdrawal charge', url: `${GOV}/government/publications/lifetime-isa-withdrawal-charge/reduce-lifetime-isa-withdrawal-charge-for-properties-over-the-property-price-cap` },
      },
      { id: 'isa-transfer', title: 'ISA transfers', words: ['transfer', 'switch provider', 'move provider'], text: 'Transfers must go through the new provider, because money withdrawn and paid back in counts as a new payment. Cash ISA to cash ISA should take no more than 15 working days, and other transfers 30 calendar days.', figures: [always('longest cash ISA transfer', 'days', 15, '15 working days'), always('longest transfer for other ISAs', 'days', 30, '30 calendar days')], source: isaGuide('/transferring-your-isa') },
      { id: 'isa-flexible', title: 'Flexible ISAs', words: ['flexible', 'withdraw', 'withdrawal', 'replace', 'pay back'], text: 'If the ISA is flexible, cash taken out can be put back in the same tax year without using more allowance. If it isn’t, putting it back uses allowance again.', source: isaGuide('/withdrawing-your-money') },
      { id: 'isa-open', title: 'Who can open an ISA', words: ['open', 'opening', 'apply', 'application', 'eligible', 'eligibility', 'resident', 'residency', 'national insurance', 'nino', 'age', 'joint'], text: 'Adult ISAs are for UK residents aged 18 or over, plus Crown servants, armed forces and their partners abroad. A National Insurance number is needed, or confirmation that the person doesn’t qualify for one. ISAs can’t be held jointly.', figures: [always('youngest age for an adult ISA', 'age', 18)], source: isaGuide() },
      { id: 'isa-year', title: 'Tax year dates', words: ['tax year', 'year end', 'new tax year', 'april', 'rollover', 'reset'], text: 'The tax year runs from 6 April to 5 April. Unused ISA allowance doesn’t carry over.', source: isaGuide('/how-isas-work') },
      { id: 'isa-death', title: 'ISAs after a death', words: ['death', 'deceased', 'bereavement', 'additional permitted', 'spouse', 'inherit'], text: 'The ISA stays tax-free until the estate is settled or the account closes, at most 3 years after the death, and nothing more can be paid in. A surviving spouse or civil partner gets extra allowance up to the ISA’s value.', source: isaGuide('/inheriting-an-isa-from-your-spouse-civil-partner') },
    ],
  },
  {
    id: 'dealing', name: 'Dealing and settlement', importance: 1,
    why: 'Customers could pay the wrong amount, or not get the investments they bought.',
    words: ['share dealing', 'fund dealing', 'contract note', 'stamp duty', 'sdrt', 'ptm levy', 'best execution', 'settlement cycle', 'settlement date', 'trade settlement', 'tplus1', 'tplus2', 'limit order', 'stop loss', 'buy order', 'sell order', 'dealing cut off', 'dealing charge', 'securities transfer tax'],
    hints: ['dealing', 'trade', 'trading', 'settlement', 'settle', 'market order', 'fund order', 'buy', 'sell', 'equity', 'equities', 'execution', 'cut off'],
    rules: [
      { id: 'settlement', title: 'Settlement date', words: ['settlement', 'settle', 'tplus1', 'tplus2', 'cleared', 'trade date'], text: 'UK shares and most bonds settle 2 business days after the trade (T+2). Gilts normally settle the next business day already. T+1 becomes the standard on 11 October 2027. The FCA also expects most funds to move to T+2 before then.', source: { name: 'FCA: About T+1 settlement', url: 'https://www.fca.org.uk/markets/about-t1-settlement' } },
      { id: 'stamp-duty', title: 'Stamp duty on shares', words: ['stamp duty', 'sdrt', 'duty', 'tax', 'charges', 'contract note', 'buy', 'purchase', 'cost'], text: 'Buying UK shares electronically usually costs 0.5% in Stamp Duty Reserve Tax. Paper transfers over £1,000 pay 0.5%, rounded up to the next £5. Nothing is due on new issues, on shares traded only on a growth market such as AIM, or on units or shares in funds bought from the fund manager.', figures: [always('stamp duty rate on shares', 'percent', 0.5)], source: { name: 'GOV.UK: Tax when you buy shares', url: `${GOV}/tax-buy-shares` } },
      { id: 'stamp-duty-listing', title: 'Newly listed companies', words: ['newly listed', 'new listing', 'ipo', 'listing', 'exempt', 'exemption'], text: 'No Stamp Duty Reserve Tax is due for 3 years on shares in companies that newly list on a UK regulated market on or after 27 November 2025.', source: { name: 'HMRC: Relief for newly listed companies', url: `${GOV}/government/publications/stamp-duty-reserve-tax-relief-changes` } },
      { id: 'ptm-levy', title: 'PTM levy', words: ['ptm', 'levy', 'charges', 'contract note'], text: 'A flat £1.50 on each purchase or sale worth more than £10,000, for shares in UK, Channel Islands and Isle of Man companies traded on a UK market. Funds and ETFs that are open-ended companies don’t pay it.', figures: [always('PTM levy', 'money', 1.5, '£1.50'), always('trade size above which the PTM levy applies', 'money', 10000)], source: { name: 'The Takeover Panel: PTM levy', url: 'https://www.thetakeoverpanel.org.uk/disclosure/ptm-levy' } },
      { id: 'best-execution', title: 'Best execution', words: ['best execution', 'execution', 'price', 'quote', 'venue', 'order'], text: 'For retail customers the best result is judged on the total cost: the price of the investment plus every cost of carrying out the order.', source: { name: 'FCA Handbook: COBS 11.2A', url: `${FCA}/cobs11/cobs11s9` } },
    ],
  },
  {
    id: 'identity', name: 'Identity and money laundering checks', importance: 1,
    why: 'These checks are required by law before the platform can act for a customer.',
    words: ['kyc', 'AML', 'anti money laundering', 'money laundering', 'source of wealth', 'source of funds', 'politically exposed', 'customer due diligence'],
    hints: ['identity check', 'identity verification', 'verify identity', 'id verification', 'id check', 'sanctions'],
    rules: [
      { id: 'mlr-identify', title: 'Checking who customers are', words: ['identity', 'kyc', 'verify', 'verification', 'due diligence', 'aml'], text: 'The firm must identify each customer and verify their identity. Where someone else owns or controls the customer, it must identify them too.', source: { name: 'Money Laundering Regulations 2017, regulation 28', url: 'https://www.legislation.gov.uk/uksi/2017/692/regulation/28' } },
      { id: 'mlr-records', title: 'Keeping the records', words: ['record', 'retention', 'delete', 'retain', 'audit'], text: 'Copies of the checks are kept for 5 years, normally counted from the end of the relationship with the customer.', source: { name: 'Money Laundering Regulations 2017, regulation 40', url: 'https://www.legislation.gov.uk/uksi/2017/692/regulation/40' } },
    ],
  },
  {
    id: 'cgt', name: 'Capital gains', importance: 2,
    why: 'Customers use these figures in their tax returns.',
    words: ['cgt', 'capital gain', 'section 104', 's104', 'bed and isa', 'annual exempt amount', 'gains tax'],
    hints: ['bed and breakfast', 'disposal', 'cost basis', 'pooled cost', 'realised gain', 'unrealised gain', 'gain', 'loss', 'tax report'],
    rules: [
      { id: 'cgt-exempt', title: 'Annual exempt amount', words: ['exempt', 'allowance', 'annual', 'threshold', 'limit', 'tax free'], text: 'Gains up to this amount in a tax year aren’t taxed. Most trusts get half.', figures: [yearly('capital gains exempt amount', 'money', [2021, 2022, 12300], [2023, 2023, 6000], [2024, 2027, 3000]), yearly('capital gains exempt amount for most trusts', 'money', [2021, 2022, 6150], [2023, 2023, 3000], [2024, 2027, 1500])], source: { name: 'HMRC: Capital Gains Tax rates and allowances', url: `${GOV}/guidance/capital-gains-tax-rates-and-allowances` } },
      {
        id: 'cgt-rates', title: 'Capital Gains Tax rates', words: ['rate', 'tax due', 'higher rate', 'basic rate', 'percent', 'liability', 'estimate'], text: 'Gains on investments are taxed at 18% within the basic-rate band and 24% above it. Before 30 October 2024 it was 10% and 20%.',
        figures: [
          { name: 'Capital Gains Tax basic rate', kind: 'percent', periods: [{ value: 10, text: '10%', from: '2019-04-06', to: '2024-10-29' }, { value: 18, text: '18%', from: '2024-10-30', to: '2028-04-05' }] },
          { name: 'Capital Gains Tax higher rate', kind: 'percent', periods: [{ value: 20, text: '20%', from: '2019-04-06', to: '2024-10-29' }, { value: 24, text: '24%', from: '2024-10-30', to: '2028-04-05' }] },
        ],
        source: { name: 'HMRC: Capital Gains Tax rates and allowances', url: `${GOV}/guidance/capital-gains-tax-rates-and-allowances` },
      },
      { id: 'cgt-matching', title: 'Which shares count as sold', words: ['same day', 'bed and breakfast', '30 day', 'section 104', 's104', 'pool', 'pooled', 'matching', 'match', 'cost'], text: 'Shares sold are matched first with any bought the same day, then with any bought in the next 30 days, then with the average cost of the rest (the Section 104 holding). Funds follow the same rules.', source: { name: 'HMRC: Shares and Capital Gains Tax, HS284', url: `${GOV}/government/publications/shares-and-capital-gains-tax-hs284-self-assessment-helpsheet` } },
    ],
  },
  {
    id: 'income', name: 'Dividends and interest', importance: 2,
    why: 'Customers use these figures in their tax returns.',
    words: ['dividend', 'personal savings allowance', 'consolidated tax certificate', 'tax certificate', 'tax voucher', 'accumulation units', 'equalisation'],
    hints: ['interest', 'income payment', 'distribution', 'savings rate'],
    rules: [
      { id: 'dividend-allowance', title: 'Dividend allowance', words: ['dividend', 'allowance', 'tax free', 'threshold'], text: 'Dividends up to this amount in a tax year aren’t taxed. Dividends inside an ISA are never taxed.', figures: [yearly('dividend allowance', 'money', [2023, 2023, 1000], [2024, 2027, 500])], source: { name: 'GOV.UK: Tax on dividends', url: `${GOV}/tax-on-dividends` } },
      { id: 'dividend-rates', title: 'Dividend tax rates', words: ['dividend', 'rate', 'tax due', 'basic', 'higher', 'additional', 'percent'], text: 'The basic and higher rates went up by 2 percentage points on 6 April 2026. The additional rate didn’t change.', figures: [yearly('dividend basic rate', 'percent', [2023, 2025, 8.75], [2026, 2027, 10.75]), yearly('dividend higher rate', 'percent', [2023, 2025, 33.75], [2026, 2027, 35.75]), yearly('dividend additional rate', 'percent', [2023, 2027, 39.35])], source: { name: 'HMRC: Income Tax rates and allowances', url: `${GOV}/government/publications/rates-and-allowances-income-tax/income-tax-rates-and-allowances-current-and-past` } },
      { id: 'savings-allowance', title: 'Personal Savings Allowance', words: ['savings allowance', 'interest', 'savings', 'psa'], text: 'Interest up to £1,000 a year is tax-free for basic-rate taxpayers and up to £500 for higher-rate. Additional-rate taxpayers get none.', figures: [yearly('Personal Savings Allowance, basic rate', 'money', [2024, 2027, 1000]), yearly('Personal Savings Allowance, higher rate', 'money', [2024, 2027, 500])], source: { name: 'GOV.UK: Tax on savings interest', url: `${GOV}/apply-tax-free-interest-on-savings` } },
      { id: 'savings-rates', title: 'Tax rates on interest', words: ['interest', 'savings', 'savings rate', 'rate'], text: 'Interest above the allowances is taxed at 20%, 40% or 45%. From 6 April 2027 those become 24%, 44% and 49%, announced in Budget 2026 and going through Parliament in the 2026–27 Finance Bill.', figures: [yearly('savings basic rate', 'percent', [2024, 2026, 20], [2027, 2027, 24]), yearly('savings higher rate', 'percent', [2024, 2026, 40], [2027, 2027, 44]), yearly('savings additional rate', 'percent', [2024, 2026, 45], [2027, 2027, 49])], source: { name: 'HMRC: Budget 2026 rates and allowances', url: `${budget}/annex-a-rates-and-allowances` } },
    ],
  },
  {
    id: 'advice', name: 'Advice and suitability', importance: 2,
    why: 'Customers could end up in investments that are wrong for them.',
    words: ['suitability', 'appropriateness', 'risk profile', 'risk questionnaire', 'attitude to risk', 'risk tolerance', 'capacity for loss', 'personal recommendation', 'model portfolio'],
    hints: ['risk score', 'risk level', 'risk warning', 'knowledge and experience', 'complex product'],
    rules: [
      { id: 'suitability', title: 'Suitability', words: ['suitability', 'suitable', 'risk', 'recommendation', 'portfolio', 'capacity'], text: 'When advising or managing a portfolio, the firm must ask about the customer’s knowledge and experience, finances, ability to bear losses, goals and risk tolerance, and only recommend what suits them.', source: { name: 'FCA Handbook: COBS 9A.2', url: `${FCA}/cobs9a/cobs9as2` } },
      { id: 'appropriateness', title: 'Appropriateness', words: ['appropriateness', 'appropriate', 'knowledge', 'experience', 'complex', 'warning'], text: 'Where the rules call for this test on sales without advice, the firm asks about the customer’s knowledge and experience, and must warn them if the product isn’t appropriate.', source: { name: 'FCA Handbook: COBS 10A', url: `${FCA}/cobs10a` } },
    ],
  },
  {
    id: 'charges', name: 'Costs and charges', importance: 2,
    why: 'Customers must be shown what they’ll pay, and charged only that.',
    words: ['costs and charges', 'platform fee', 'platform charge', 'custody fee', 'ongoing charge', 'ongoing charges figure', 'annual management charge', 'adviser charge', 'adviser fee', 'ex ante', 'ex post', 'initial charge', 'OCF', 'AMC'],
    hints: ['fee', 'charge', 'illustration'],
    rules: [
      { id: 'costs', title: 'Showing costs and charges', words: ['cost', 'charge', 'fee', 'illustration', 'disclosure', 'ex ante', 'ex post', 'total'], text: 'Customers must be shown all costs and charges, each as both an amount and a percentage. The older rules also want them added into one total. Newer rules (COBS 6A.4) are being phased in until 7 June 2028, and most firms can follow either until then, so check which one yours uses.', source: { name: 'FCA Handbook: COBS 6.1ZA', url: `${FCA}/cobs6/cobs6s19` } },
    ],
  },
  {
    id: 'consumer-duty', name: 'Consumer Duty', importance: 2,
    why: 'Firms must show that retail customers get good outcomes, especially those who are vulnerable.',
    words: ['consumer duty', 'vulnerable customer', 'vulnerable client', 'customer vulnerability', 'client vulnerability', 'fair value', 'good outcome'],
    hints: ['vulnerable', 'support needs'],
    rules: [
      { id: 'duty', title: 'The Consumer Duty', words: ['duty', 'outcome', 'vulnerable', 'vulnerability', 'value', 'support'], text: 'Firms must act in good faith, avoid causing foreseeable harm, and help retail customers pursue their goals. The rules cover products, price and value, consumer understanding and consumer support, and take vulnerability into account throughout.', source: { name: 'FCA Handbook: PRIN 2A', url: `${FCA}/prin2a` } },
    ],
  },
  {
    id: 'bonds', name: 'Investment bonds', importance: 2,
    why: 'Withdrawals can trigger tax that customers aren’t expecting.',
    words: ['investment bond', 'onshore bond', 'offshore bond', 'insurance bond', 'chargeable event', 'top slicing', 'top slice'],
    hints: [],
    rules: [
      { id: 'bond-withdrawals', title: 'The 5% allowance', words: ['withdrawal', 'withdraw', '5', 'allowance', 'part surrender', 'chargeable event', 'gain'], text: 'Each policy year, 5% of what was paid in can be taken without an immediate tax charge. Unused amounts carry forward, up to 100% of what was paid in. Taking more creates a chargeable event gain.', figures: [always('yearly bond withdrawal allowance', 'percent', 5)], source: { name: 'HMRC: Gains on UK life insurance policies, HS320', url: `${GOV}/government/publications/gains-on-uk-life-insurance-policies-hs320-self-assessment-helpsheet` } },
      { id: 'bond-slicing', title: 'Top slicing relief', words: ['top slicing', 'top slice', 'slice', 'relief', 'years'], text: 'This can reduce the tax when a gain pushes someone into a higher tax band. It depends on the number of complete years, which the chargeable event certificate should show.', source: { name: 'HMRC: Gains on UK life insurance policies, HS320', url: `${GOV}/government/publications/gains-on-uk-life-insurance-policies-hs320-self-assessment-helpsheet` } },
    ],
  },
  {
    id: 'inheritance', name: 'Inheritance and death', importance: 2,
    why: 'Families rely on these figures at a difficult time.',
    words: ['inheritance tax', 'iht', 'bereavement', 'probate', 'deceased', 'death benefit', 'death claim', 'nil rate band', 'expression of wish', 'nominated beneficiary', 'beneficiary nomination'],
    hints: ['beneficiary', 'beneficiaries', 'estate', 'executor', 'death'],
    rules: [
      { id: 'iht-band', title: 'Nil-rate band', words: ['nil rate', 'threshold', 'inheritance tax', 'iht', 'estate'], text: 'Inheritance Tax is normally charged at 40% on the part of an estate above this amount.', figures: [{ name: 'Inheritance Tax nil-rate band', kind: 'money', periods: [{ value: 325000, text: '£325,000', from: '2009-04-06', to: '2031-04-05' }] }], source: { name: 'HMRC: Inheritance Tax thresholds', url: `${GOV}/government/publications/rates-and-allowances-inheritance-tax-thresholds-and-interest-rates/inheritance-tax-thresholds-and-interest-rates` } },
      { id: 'iht-pensions', title: 'Pensions and Inheritance Tax', words: ['pension', 'sipp', 'death benefit', 'drawdown', 'beneficiary', 'nomination', 'expression of wish'], text: 'For deaths on or after 6 April 2027, most unused pension funds and death benefits count towards the estate for Inheritance Tax. Death in service benefits don’t.', source: { name: 'HMRC: Unused pension funds and death benefits', url: `${GOV}/government/publications/inheritance-tax-unused-pension-funds-and-death-benefits/inheritance-tax-unused-pension-funds-and-death-benefits` } },
    ],
  },
  {
    id: 'service', name: 'Statements, complaints and cancelling', importance: 3,
    why: 'These have fixed deadlines that the platform must meet.',
    words: ['ombudsman', 'final response', 'right to cancel', 'cancellation right', 'cancellation period', 'cooling off', 'periodic statement', 'quarterly statement', 'client statement', 'valuation statement', 'quarterly valuation'],
    hints: ['complaint', 'statement', 'valuation', 'cancellation'],
    rules: [
      { id: 'statements', title: 'Quarterly statements', words: ['statement', 'valuation', 'quarterly', 'holdings'], text: 'Customers get a statement of their investments and cash at least every quarter, unless they’ve opened an up-to-date one online in that time.', source: { name: 'FCA Handbook: COBS 16A.5', url: `${FCA}/cobs16a/cobs16as5` } },
      { id: 'complaints', title: 'Complaints', words: ['complaint', 'final response', 'ombudsman', 'week'], text: 'A final response, or a letter explaining the delay, is due within 8 weeks and must mention the Financial Ombudsman Service. Lighter rules apply if it’s settled by the end of the third business day after it arrives.', source: { name: 'FCA Handbook: DISP 1.6', url: `${FCA}/disp1/disp1s6` } },
      { id: 'cancellation', title: 'Cancelling a new product', words: ['cancel', 'cancellation', 'cooling off', 'right to cancel'], text: 'Usually 30 days for pensions and 14 days for cash ISAs. For other ISAs and funds the right mostly applies after face-to-face advice. There are many exceptions.', figures: [always('pension cancellation period', 'days', 30, '30 calendar days'), always('cash ISA cancellation period', 'days', 14, '14 calendar days')], source: { name: 'FCA Handbook: COBS 15.2', url: `${FCA}/cobs15/cobs15s2` } },
    ],
  },
];

/** `planned` marks changes that were announced but not yet law when last checked. */
export const CHANGES: { on: string; label: string; text: string; area: string; planned: boolean }[] = [
  { on: '2027-04-06', label: '6 April 2027', area: 'inheritance', planned: false, text: 'Most unused pension funds start to count for Inheritance Tax.' },
  { on: '2027-04-06', label: '6 April 2027', area: 'income', planned: true, text: 'Tax on savings interest goes up to 24%, 44% and 49%.' },
  { on: '2027-10-11', label: '11 October 2027', area: 'dealing', planned: true, text: 'UK shares and most bonds move from T+2 to T+1 settlement.' },
  { on: '2027-12-31', label: 'Late 2027', area: 'dealing', planned: true, text: 'A Securities Transfer Tax replaces Stamp Duty and Stamp Duty Reserve Tax on shares. The rates stay the same.' },
  { on: '2028-04-06', label: '6 April 2028', area: 'pensions', planned: false, text: 'The normal minimum pension age goes up from 55 to 57.' },
  { on: '2028-04-06', label: '6 April 2028', area: 'isas', planned: false, text: 'ISA managers start reporting payments to HMRC every month.' },
  { on: '2029-04-30', label: 'April 2029', area: 'isas', planned: true, text: 'A First Time Buyer ISA replaces the Lifetime ISA for new savers.' },
];
