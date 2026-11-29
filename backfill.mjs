// Load daily availability rebuilt from nginx access logs into data/history.json.
//
// Input: lines produced by the log scan on the gateway (see README), e.g.
//   BF access.log:einvoice1.nrs.gov.ng api 22/Nov/2026 287 0 0 17869165 136 0 0
//   fields: log:host class day traffic_buckets outage_buckets degraded_buckets requests fails r503 daytime_empty
// A bucket is 5 minutes. Outage bucket: >=50% of >=3 requests failed with 500/502/504.
// Degraded bucket: >=5% failed. 503 is excluded (nginx rate limiting answers 503).
//
// Days already measured by the live checker are never overwritten.
// Usage: node backfill.mjs <bf-output-file> [data-dir]
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [, , input, dataDir = 'data'] = process.argv;
if (!input) {
  console.error('usage: node backfill.mjs <bf-output-file> [data-dir]');
  process.exit(1);
}

const MON = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
const isoDay = (d) => {
  const [dd, mon, yyyy] = d.split('/');
  return `${yyyy}-${MON[mon]}-${dd}`;
};

// Which host/class traffic stands for which component, and how many 5-minute
// buckets with traffic a day needs before it is trusted (busy services go quiet
// only when something is wrong with logging, so a thin day is left as "no data").
const RULES = [
  { id: 'core-api', match: (h) => /^einvoice1\.(nrs|firs)\.gov\.ng$/.test(h), minBuckets: 144 },
  { id: 'portal', match: (h) => /^(www\.)?einvoice\.(nrs|firs)\.gov\.ng$/.test(h), minBuckets: 144 },
  { id: 'platform-api', match: (h, c) => /^api\.firsmbs\.com$/.test(h) && c !== 'tin', minBuckets: 24 },
  { id: 'taxid-verification', match: (h, c) => /^api\.firsmbs\.com$/.test(h) && c === 'tin', minBuckets: 1 },
  { id: 'sandbox', match: (h) => /^sandbox\.einvoice\.(nrs|firs)\.gov\.ng$/.test(h), minBuckets: 12 },
];

const text = await readFile(input, 'utf8');
const agg = {}; // id -> day -> {traffic, outage, degraded}
for (const line of text.replace(/\r/g, '').split('\n')) {
  if (!line.startsWith('BF ')) continue;
  const [, logHost, cls, day, traffic, outage, degraded] = line.trim().split(/\s+/);
  const host = (logHost.split(':')[1] || '').toLowerCase().replace(/:\d+$/, '');
  const rule = RULES.find((r) => r.match(host, cls));
  if (!rule) continue;
  const d = ((agg[rule.id] ||= {})[isoDay(day)] ||= { traffic: 0, outage: 0, degraded: 0 });
  // Several hosts/classes can feed one component: buckets overlap, so take the max
  // traffic and add problem buckets.
  d.traffic = Math.max(d.traffic, Number(traffic));
  d.outage += Number(outage);
  d.degraded += Number(degraded);
}

const histPath = join(dataDir, 'history.json');
const history = JSON.parse(await readFile(histPath, 'utf8').catch(() => '{}'));
const report = [];
for (const rule of RULES) {
  const days = agg[rule.id] || {};
  const h = (history[rule.id] ||= {});
  let added = 0;
  let skipped = 0;
  for (const [day, v] of Object.entries(days).sort()) {
    if (h[day] && h[day].source !== 'logs') continue; // live checker data wins
    if (v.traffic < rule.minBuckets) {
      skipped += 1;
      continue;
    }
    const outage = Math.min(v.outage, v.traffic);
    const degraded = Math.min(v.degraded, v.traffic - outage);
    h[day] = { source: 'logs', ok: v.traffic - outage - degraded, degraded, outage, lat_sum: 0, lat_n: 0 };
    added += 1;
  }
  const loaded = Object.keys(h).filter((d) => h[d].source === 'logs').sort();
  report.push(`${rule.id.padEnd(19)} days loaded ${String(added).padStart(3)}, thin days skipped ${skipped}, range ${loaded[0] || '-'} .. ${loaded[loaded.length - 1] || '-'}`);
}
await writeFile(histPath, JSON.stringify(history, null, 2) + '\n');
console.log(report.join('\n'));
