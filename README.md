# einvoice-status

External status checker for the NRS e-invoicing platform. It feeds the **API Status** page at
https://einvoice.nrs.gov.ng/status.

Every 5 minutes, `check.mjs` probes each component (one request to open the connection, then the median of three requests on that open connection, which is what integrations with keep-alive see; the first request is reported as `cold_latency_ms`) in `components.json` from outside the NRS network.
It then writes:

| File | Purpose |
|---|---|
| `status.json` | Read by the status page: overall state, per-component status, latency, uptime and 90 daily bars, plus incidents |
| `data/history.json` | Per-day check counts per component (90 days) |
| `data/state.json` | Last shown status per component and any open auto-incident |
| `data/incidents.json` | Incidents (auto-opened after 2 failed runs in a row, auto-resolved on recovery) |

## Rules

- **Probes:** read-only GETs; response bodies are never stored.
- **Retries:** a failed probe is retried once after 3 s.
- **Status:**
  - *Degraded:* some probes fail, the response is slower than `slow_ms`, or it's the first failed run.
  - *Outage:* every probe fails on 2 runs in a row.
- **Uptime:** (operational + degraded) / all checks.
- **Days:** in WAT.

## Run locally

```bash
node check.mjs                     # writes public/ and data/
STATUS_OUT_DIR=/tmp/s STATUS_DATA_DIR=/tmp/s/data node check.mjs
```

## Manual incident notes

Add an entry to `data/incidents.json` on the published branch with the same shape as an
auto-incident. Fields: `id`, `component`, `title`, `status`, `started_at`, `resolved_at`, `updates[]`.

## Serving

The portal's CSP only allows same-origin fetches, so nginx on einvoice.nrs.gov.ng serves `/status.json` by
proxying to the published file. Later, status.einvoice.nrs.gov.ng can point straight at the published site.

## History before live monitoring (`backfill.mjs`)

Days before the checker started are rebuilt from the gateway's nginx access logs (.179, about 2 months
including the dated `.backup` rotations). The scan counts, per host and 5-minute bucket, requests and
500/502/504 failures. 503 is left out because nginx rate limiting answers 503. Then:

- **Bucket states:** a bucket is an *outage* when at least half of 3 or more requests failed, and
  *degraded* at 5% or more.
- **Loading:** `node backfill.mjs <scan-output> <data-dir>` loads those days, marked `source: "logs"`.
- **Thin days:** days with too little logged traffic are left as no data.
- **Live data wins:** days measured by the live checker are never overwritten.
