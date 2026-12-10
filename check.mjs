// E-invoicing API status checker.
// Probes each component from outside the platform, then writes:
//   public/status.json   what the status page reads
//   data/history.json    per-day check counts (90 days)
//   data/state.json      last status per component + open auto-incidents
//   data/incidents.json  incidents (auto-detected outages + manual notes)
// No dependencies; Node 18+.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = process.env.STATUS_OUT_DIR || join(ROOT, 'public');
const DATA = process.env.STATUS_DATA_DIR || join(ROOT, 'data');
const TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || 20000);
const RETRY_DELAY_MS = Number(process.env.PROBE_RETRY_DELAY_MS || 3000);
const KEEP_DAYS = 90;
const WAT_OFFSET_MS = 60 * 60 * 1000; // Africa/Lagos, UTC+1, no DST
const OUTAGE_AFTER = 2; // consecutive failed runs before an outage is declared

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const watDate = (d) => new Date(d.getTime() + WAT_OFFSET_MS).toISOString().slice(0, 10);

async function readJSON(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJSON(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}

// One HTTP probe. Returns { ok, ms, reason }. Never records response bodies.
async function probeOnce(p) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(p.url, {
      method: 'GET',
      headers: { Accept: 'application/json, text/html;q=0.9', 'User-Agent': 'einvoice-status-checker/1.0', ...(p.headers || {}) },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    const body = await res.text();
    const ms = Date.now() - started;
    const allowed = [].concat(p.expect_status || 200);
    if (!allowed.includes(res.status)) return { ok: false, ms, reason: `HTTP ${res.status}` };
    if (p.expect_body && !body.includes(p.expect_body)) return { ok: false, ms, reason: 'unexpected response' };
    if (p.expect_json_code !== undefined) {
      let code;
      try {
        code = JSON.parse(body).code;
      } catch {
        return { ok: false, ms, reason: 'invalid JSON' };
      }
      if (![].concat(p.expect_json_code).includes(code)) return { ok: false, ms, reason: `code ${code}` };
    }
    // expect_json: {field: allowed value(s)} must all match. degraded_json: a match passes the probe
    // but marks the component degraded. A "reason" field in the body is used as the explanation.
    if (p.expect_json || p.degraded_json) {
      let j;
      try {
        j = JSON.parse(body);
      } catch {
        return { ok: false, ms, reason: 'invalid JSON' };
      }
      const why = (k) => (typeof j.reason === 'string' && j.reason ? j.reason.slice(0, 200) : `${k} ${j[k]}`);
      for (const [k, v] of Object.entries(p.expect_json || {})) {
        if (![].concat(v).includes(j[k])) return { ok: false, ms, reason: why(k) };
      }
      for (const [k, v] of Object.entries(p.degraded_json || {})) {
        if ([].concat(v).includes(j[k])) return { ok: true, ms, degraded: true, reason: why(k) };
      }
    }
    return { ok: true, ms };
  } catch (e) {
    const ms = Date.now() - started;
    return { ok: false, ms, reason: e.name === 'AbortError' ? `timeout after ${TIMEOUT_MS / 1000}s` : 'connection failed' };
  } finally {
    clearTimeout(timer);
  }
}

// One probe = a connection-opening request, then measured requests on the same
// kept-alive connection. Integrations that keep connections open see the second
// figure; the first (DNS + TCP + TLS + request) is reported separately as cold.
// A failure gets one retry so a single dropped request is not reported as an outage.
async function probe(p) {
  let first = await probeOnce(p);
  if (!first.ok) {
    await sleep(RETRY_DELAY_MS);
    first = await probeOnce(p);
    if (!first.ok) return first;
  }
  // Median of three requests on the open connection, so one slow hop does not swing the figure.
  const warm = [];
  for (let i = 0; i < 3; i++) {
    let r = await probeOnce(p);
    if (!r.ok) {
      await sleep(RETRY_DELAY_MS);
      r = await probeOnce(p);
      if (!r.ok) return r;
    }
    warm.push(r.ms);
  }
  warm.sort((a, b) => a - b);
  return { ok: true, ms: warm[1], cold_ms: first.ms, ...(first.degraded ? { degraded: true, reason: first.reason } : {}) };
}

async function checkComponent(c) {
  const results = await Promise.all(c.probes.map(async (p) => ({ ...(await probe(p)), timed: p.timed !== false })));
  const failed = results.filter((r) => !r.ok);
  // Response time comes from the probes that answered; a failed probe's time is its timeout.
  // Probes marked "timed": false (e.g. a deliberate not-found lookup) count for pass/fail only.
  const answered = results.filter((r) => r.ok && r.timed);
  const timed = answered.length ? answered : results.some((r) => r.ok) ? results.filter((r) => r.ok) : results;
  const latency = Math.max(...timed.map((r) => r.ms));
  const cold = Math.max(...timed.map((r) => r.cold_ms ?? r.ms));
  const soft = results.filter((r) => r.ok && r.degraded);
  let status;
  if (failed.length === results.length) status = 'outage';
  else if (failed.length > 0 || soft.length > 0 || latency > c.slow_ms) status = 'degraded';
  else status = 'operational';
  const reason = failed.length || soft.length ? [...failed, ...soft].map((f) => f.reason).join('; ') : latency > c.slow_ms ? `slow (${latency} ms)` : null;
  return { status, latency_ms: latency, cold_ms: cold, reason };
}

function summarizeDays(hist, now) {
  const days = [];
  for (let i = KEEP_DAYS - 1; i >= 0; i--) {
    const date = watDate(new Date(now.getTime() - i * 86400000));
    const d = hist[date];
    if (!d) {
      days.push({ date, status: 'none' });
      continue;
    }
    const total = d.ok + d.degraded + d.outage;
    const uptime = total ? ((d.ok + d.degraded) / total) * 100 : null;
    const status = d.outage >= OUTAGE_AFTER ? 'outage' : d.degraded + d.outage > 0 ? 'degraded' : 'operational';
    days.push({
      date,
      status,
      uptime: uptime === null ? null : Math.round(uptime * 100) / 100,
      checks: total,
      avg_ms: d.lat_n ? Math.round(d.lat_sum / d.lat_n) : null,
      ...(d.source ? { source: d.source } : {}),
    });
  }
  return days;
}

function uptimeOver(hist, now, nDays) {
  let up = 0;
  let total = 0;
  for (let i = 0; i < nDays; i++) {
    const d = hist[watDate(new Date(now.getTime() - i * 86400000))];
    if (!d) continue;
    up += d.ok + d.degraded;
    total += d.ok + d.degraded + d.outage;
  }
  return total ? Math.round((up / total) * 10000) / 100 : null;
}

const RECENT_MS = 24 * 60 * 60 * 1000;
const CODE = { operational: 0, degraded: 1, outage: 2 };
const median = (xs) => {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
};

// "Usual" response time: median of the previous 7 days' daily averages; until there
// are 3 such days, the median of the last 24 hours of checks (excluding the latest).
function typicalLatency(h, recent, now) {
  const daily = [];
  for (let i = 1; i <= 7; i++) {
    const d = h[watDate(new Date(now.getTime() - i * 86400000))];
    if (d && d.lat_n) daily.push(d.lat_sum / d.lat_n);
  }
  if (daily.length >= 3) return Math.round(median(daily));
  const ms = recent.slice(0, -1).filter((x) => x[2] !== null).map((x) => x[2]);
  return ms.length >= 12 ? median(ms) : null;
}

async function main() {
  const components = JSON.parse(await readFile(process.env.COMPONENTS_FILE || join(ROOT, 'components.json'), 'utf8'));
  const history = await readJSON(join(DATA, 'history.json'), {});
  const state = await readJSON(join(DATA, 'state.json'), {});
  const incidents = await readJSON(join(DATA, 'incidents.json'), []);
  const recentAll = await readJSON(join(DATA, 'recent.json'), {});
  const now = new Date();
  const today = watDate(now);

  const checked = await Promise.all(components.map(async (c) => ({ c, r: await checkComponent(c) })));

  const out = [];
  for (const { c, r } of checked) {
    const st = state[c.id] || { status: 'operational', since: now.toISOString(), fails: 0 };
    st.fails = r.status === 'outage' ? st.fails + 1 : 0;
    // Report an outage only after OUTAGE_AFTER consecutive failed runs; until then it shows as degraded.
    const shown = r.status === 'outage' && st.fails < OUTAGE_AFTER ? 'degraded' : r.status;
    if (shown !== st.status) {
      st.status = shown;
      st.since = now.toISOString();
    }

    // Auto-incidents: open on outage, resolve on recovery.
    if (shown === 'outage' && !st.incident) {
      const id = `auto-${c.id}-${now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 12)}`;
      incidents.unshift({
        id,
        component: c.id,
        title: `${c.name}: service disruption`,
        status: 'investigating',
        auto: true,
        started_at: now.toISOString(),
        resolved_at: null,
        // Public wording stays neutral: no error codes or internal detail (the reason goes to the job log only).
        updates: [{ at: now.toISOString(), body: `Some requests to ${c.name} may not complete as expected. We are working to restore normal service.` }],
      });
      console.log(`incident opened for ${c.id}: ${r.reason}`);
      st.incident = id;
    } else if (shown !== 'outage' && st.incident) {
      const inc = incidents.find((i) => i.id === st.incident);
      if (inc && !inc.resolved_at) {
        inc.status = 'resolved';
        inc.resolved_at = now.toISOString();
        inc.updates.unshift({ at: now.toISOString(), body: `${c.name} is operating normally.` });
      }
      delete st.incident;
    }
    state[c.id] = st;

    const h = (history[c.id] ||= {});
    const day = (h[today] ||= { ok: 0, degraded: 0, outage: 0, lat_sum: 0, lat_n: 0 });
    day[r.status === 'operational' ? 'ok' : r.status] += 1;
    if (r.status !== 'outage') {
      day.lat_sum += r.latency_ms;
      day.lat_n += 1;
    }
    for (const d of Object.keys(h)) if (d < watDate(new Date(now.getTime() - KEEP_DAYS * 86400000))) delete h[d];

    // Last 24 hours of individual checks: [epoch seconds, 0 ok / 1 degraded / 2 outage, ms or null].
    const recent = (recentAll[c.id] || []).filter((x) => x[0] * 1000 > now.getTime() - RECENT_MS);
    recent.push([Math.round(now.getTime() / 1000), CODE[r.status], r.status === 'outage' ? null : r.latency_ms]);
    recentAll[c.id] = recent;
    const typical = typicalLatency(h, recent, now);
    const latencyNow = r.status === 'outage' ? null : r.latency_ms;
    const slower = Boolean(typical && latencyNow && latencyNow > Math.max(typical * 2, typical + 1000));

    out.push({
      id: c.id,
      name: c.name,
      description: c.description,
      impact: c.impact || null,
      status: shown,
      since: st.since,
      latency_ms: r.status === 'outage' ? null : r.latency_ms,
      cold_latency_ms: r.status === 'outage' ? null : r.cold_ms,
      avg_latency_today_ms: day.lat_n ? Math.round(day.lat_sum / day.lat_n) : null,
      uptime_24h: uptimeOver(h, now, 1),
      uptime_30d: uptimeOver(h, now, 30),
      uptime_90d: uptimeOver(h, now, 90),
      typical_ms: typical,
      slower_than_usual: slower,
      days: summarizeDays(h, now),
      recent,
    });
  }

  // A component removed from components.json was withdrawn (e.g. a check switched on too early): its
  // auto-incidents were never about the service, so they are dropped rather than published.
  for (let i = incidents.length - 1; i >= 0; i--) {
    const inc = incidents[i];
    if (inc.auto && !components.some((c) => c.id === inc.component)) {
      console.log(`dropped auto-incident ${inc.id} of withdrawn component ${inc.component}`);
      incidents.splice(i, 1);
      delete state[inc.component];
    }
  }

  const rank = { operational: 0, degraded: 1, outage: 2 };
  const worst = out.reduce((w, c) => (rank[c.status] > rank[w] ? c.status : w), 'operational');
  const cutoff = new Date(now.getTime() - 30 * 86400000).toISOString();
  const shownIncidents = incidents.filter((i) => !i.resolved_at || i.resolved_at >= cutoff).slice(0, 50);

  await writeJSON(join(OUT, 'status.json'), {
    generated_at: now.toISOString(),
    check_interval_minutes: Number(process.env.CHECK_INTERVAL_MINUTES || 5),
    // latency_ms: request on an already-open connection; cold_latency_ms: including DNS, TCP and TLS setup.
    latency_measurement: 'open-connection',
    overall: worst,
    components: out,
    incidents: shownIncidents,
  });
  await writeJSON(join(DATA, 'history.json'), history);
  await writeJSON(join(DATA, 'state.json'), state);
  await writeJSON(join(DATA, 'incidents.json'), incidents.slice(0, 500));
  await writeJSON(join(DATA, 'recent.json'), recentAll);

  for (const c of out) console.log(`${c.status.padEnd(11)} ${String(c.latency_ms ?? '-').padStart(6)} ms (cold ${String(c.cold_latency_ms ?? '-').padStart(5)})  ${c.name}`);
  console.log(`overall: ${worst}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
