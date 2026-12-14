'use strict';

// The monthly AI budget: OPENAI_MONTHLY_BUDGET in Vercel (USD; 0 or unset = no cap).
// When this month's estimated OpenAI cost (the "API Usage" tab, the same figures as the API credits tab) reaches
// the budget, paid OpenAI web searches stop until the next month. They are about 90% of the AI cost of a check.
// - Publish / Live facts then use only the free ways (the sentence's own link, the free search) and mark the rest
//   "Needs verification (monthly budget reached)"; those are not saved, so they are searched next month.
// - The RD "Deep check" button says the budget is used up.
// Every other check keeps running (they cost about 1 to 2 cents a page together).
// The month's total is read at most every 5 minutes per server instance. A sheet error never blocks a check.

const sheets = require('./sheets');
const { nowIST } = require('./http');

let memo = { at: 0, month: '', cost: 0 };

function budget() {
  const n = Number(process.env.OPENAI_MONTHLY_BUDGET);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function monthCost() {
  const month = nowIST().slice(0, 7);
  if (memo.month === month && Date.now() - memo.at < 5 * 60 * 1000) return memo.cost;
  const rows = await sheets.readTab('USAGE');
  let cost = 0;
  rows.forEach((r) => { if (String(r['At'] || '').slice(0, 7) === month) cost += Number(r['OpenAI Cost USD']) || 0; });
  memo = { at: Date.now(), month, cost };
  return cost;
}

// { allowed, budget, spent, note }
async function webSearchAllowed() {
  const b = budget();
  if (!b) return { allowed: true, budget: 0, spent: null, note: '' };
  let spent;
  try { spent = await monthCost(); } catch (e) { return { allowed: true, budget: b, spent: null, note: '' }; }
  const allowed = spent < b;
  return {
    allowed, budget: b, spent,
    note: allowed ? '' : 'The monthly AI budget (USD ' + b + ') is used up (USD ' + (Math.round(spent * 100) / 100) + ' spent this month), so paid web searches are paused until next month. Raise OPENAI_MONTHLY_BUDGET in Vercel to continue now.'
  };
}

module.exports = { budget, monthCost, webSearchAllowed };
