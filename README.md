# Self-Healing Infrastructure Platform

A real-time infrastructure observability and automated self-healing dashboard. It monitors live pod metrics, detects anomalies, injects chaos faults, and runs a multi-stage healing pipeline — all visible in a single browser-based UI.

---

## What It Does

The platform continuously polls pod metrics (CPU, memory, network), classifies anomalies, and when chaos is injected it automatically escalates through up to three healing stages until the service recovers. Every incident produces a structured report with root cause analysis, MTTR, and remediation recommendations.

---

## Architecture

```
Browser (React/Vite)
    │  WebSocket (ws://<host>:8080)
    │  REST (fetch /api/v1/*)
    ▼
Node.js / Express (port 8080)
    ├── Metrics polling loop (1.5s interval)
    ├── Anomaly detection + spike counting
    ├── Multi-stage healing pipeline
    ├── Chaos injection engine
    ├── Groq AI advisory (LLaMA 3.3 70B)
    └── SLO + resilience scoring
```

The frontend is built with Vite and served as static files by the same Express server. No separate frontend server is needed.

---

## Project Structure

```
self-healing-platform/
├── backend/
│   ├── server.js           Main server (Express + WebSocket + K8s client)
│   ├── package.json
│   └── .env                GROQ_API_KEY, WEBHOOK_URL
├── frontend/
│   ├── src/
│   │   ├── App.jsx         React dashboard (single-file component)
│   │   ├── index.css       Dark-theme styling
│   │   └── main.jsx        React entry point
│   ├── dist/               Built output (served by backend)
│   └── package.json
├── start-v4.sh             One-command startup script
└── README.md               This file
```

---

## Quick Start

### Prerequisites

- Node.js 18+
- A running Kubernetes cluster with Sock Shop deployed (see `README-kubernetes.md`)
- `kubectl` configured and pointing to the correct context

### 1. Install dependencies

```bash
cd backend && npm install
cd ../frontend && npm install
```

### 2. Build the frontend

```bash
cd frontend && npm run build
```

### 3. Set environment variables (optional)

```bash
# backend/.env
GROQ_API_KEY=your_groq_api_key   # For AI advisory reports
WEBHOOK_URL=https://...           # For Slack/Teams notifications (optional)
```

### 4. Start the platform

```bash
# Option A: startup script (starts backend + Sock Shop port-forward)
./start-v4.sh

# Option B: manual
cd backend && node server.js
```

### 5. Open the dashboard

```
http://localhost:8080
```

---

## Features

### Live Metrics Dashboard

- Real-time CPU%, memory%, and network KB/s per pod (1.5s refresh rate)
- Sparkline history charts (last 20 data points per pod)
- Status badges: healthy / failing / healing / stopped
- Pod count summary, average cluster CPU, and heal counter in the header

### Chaos Injection Engine

Inject faults into any pod directly from the UI:

| Experiment | What it does |
|---|---|
| CPU Stress | Pegs CPU at 100% using stress-ng workers |
| Memory Leak | Allocates memory in a tight loop until OOM |
| Network Partition | Drops all inbound and outbound traffic |
| Disk Fill | Writes random data until 95% disk capacity |
| Container Kill | Sends SIGKILL to the container's main process |
| Network Latency | Adds 500ms latency + 10% packet loss |
| DNS Failure | Corrupts /etc/resolv.conf to break DNS resolution |
| OOM Killer | Exhausts all available memory to trigger Linux OOM killer |

**Intensity presets:**

| Preset | CPU Workers | Memory | Disk | Net Workers |
|---|---|---|---|---|
| Low | 1 | 100 MB | 50 MB | 2 |
| Medium | 2 | 250 MB | 150 MB | 4 |
| High | all cores | 400 MB | 300 MB | 8 |

**Duration:** Configurable 5–300 seconds (default 30s).

### Multi-Stage Healing Pipeline

When chaos is injected, the platform waits for a configurable buildup window (so metrics visibly spike), then kicks off escalating remediation:

| Anomaly | Stage 1 | Stage 2 | Stage 3 |
|---|---|---|---|
| CPU Exhaustion | Stop chaos (delete CRD) | Restart pod | Scale deployment to 2 replicas |
| Memory Pressure | Stop chaos | Restart pod | Scale deployment to 2 replicas |
| Network Degradation | Stop chaos | Restart pod | Scale deployment to 2 replicas |
| Container Crash | Wait for K8s restart | Restart pod | Scale to 2 replicas |
| Disk Pressure | Stop chaos | Restart pod | — |
| DNS Failure | Stop chaos | Restart pod | — |

After each stage, the pipeline verifies health (CPU < 95%, memory < 95%) before escalating. If health is confirmed, the incident closes. MTTR is recorded from injection time through recovery.

**Buildup windows** (time before pipeline fires, so you can see the spike):

| Anomaly | Buildup |
|---|---|
| CPU / Memory | 8 seconds |
| Network | 6 seconds |
| Disk | 10 seconds |
| Container crash / DNS | Immediate |

### Anomaly Detection

The backend watches pod metrics every 1.5 seconds. Anomaly detection is conservative:

- **2-minute startup grace period** — New pods are ignored for 120 seconds to avoid false positives from JVM / app initialization bursts
- **3 consecutive spike readings required** — A single high-CPU reading won't trigger anything; the metric must stay elevated for ~4.5 seconds
- **Organic anomaly alerting** — Pods running hot without any chaos injected generate a warning event but are never auto-healed (healing only fires when you explicitly inject chaos)
- **Cooldown** — 60 seconds between heals on the same pod

Thresholds:

| Metric | Threshold |
|---|---|
| CPU | > 92% |
| Memory | > 90% |

### AI Advisory Reports

After every incident (successful or failed), an AI report is generated using **Groq's LLaMA 3.3 70B** model:

- **Root cause** — What caused the anomaly
- **Impact** — Business / service impact description
- **Remediation analysis** — Which pipeline stage worked and why
- **Prevention recommendations** — 3 specific recommendations
- **Severity rating** — low / medium / high / critical
- **Risk score** — 1–10
- **Infrastructure fix** — Kubernetes YAML snippet (resource limits, HPA, PDB) to prevent recurrence
- **kubectl commands** — Ready-to-run shell commands

If no Groq API key is configured, a rule-based fallback report is generated using container-role detection (database vs frontend vs backend) and predefined YAML templates.

### Chaos Scheduler

Automate repeated chaos experiments:

- Set any experiment to fire on a configurable interval (default every 5 minutes)
- Multiple jobs can run concurrently
- Stop individual jobs or all jobs from the UI
- Scheduler state is visible in the Chaos Lab panel

### Chaos Playbooks

Pre-built multi-step chaos scenarios:

- **Cascading Failure** — CPU stress on front-end, then network latency on orders service (15s apart)
- **Data Layer Outage** — Network partition on a database pod (60s)

Playbooks are composed of `inject`, `wait`, and `observe` steps and can be extended via the REST API.

### Network Topology

The Topology tab renders the Kubernetes service graph — services as nodes, pod connections as edges, grouped by namespace. Node color reflects health status.

### SLO Tracking

For every pod, the platform tracks:

- **Target SLO** — 99% uptime
- **Current uptime** — Calculated from session start
- **Error budget** — Fraction of allowable downtime remaining
- **Breach status** — Whether the 99% SLO has been violated

### Resilience Scoring

Each pod gets a resilience score (0–100) based on experiment results:

- Recovered at Stage 1 → 15 points
- Recovered at Stage 2 → 10 points
- Recovered at Stage 3 → 5 points
- Failed to recover → 2 points

### WebSocket Events

The frontend receives real-time push events:

| Event | Description |
|---|---|
| `init` | Full pod list on connect / pod set change |
| `metrics` | Per-pod metrics update every 1.5 seconds |
| `event` | info / warning / critical event with severity |
| `report` | New AI advisory report ready |
| `healed` | Pod recovered — triggers UI celebration |
| `healing-failed` | Max escalation reached |
| `toast` | Transient notification message |
| `incident-log` | Single log line from healing pipeline |
| `scheduler` | Scheduler job list updated |

### Webhook Notifications

Set `WEBHOOK_URL` in `.env` to receive POST notifications after every incident:

```json
{
  "text": "✅ carts recovered from cpu exhaustion in 30s (Stage 1)",
  "severity": "info",
  "mttr": "30s",
  "container": "carts-xxxxx",
  "anomalyType": "cpu_exhaustion",
  "resolved": true
}
```

Compatible with Slack incoming webhooks and Microsoft Teams connectors.

---

## REST API Reference

All endpoints are served at `http://localhost:8080`.

### Pods

```
GET /api/v1/containers
```
Returns the current list of discovered pods with status and metrics.

### Chaos Injection

```
POST /api/v1/chaos/inject
Content-Type: application/json

{
  "nodeId": "pod-uid",
  "experimentType": "cpu-stress",
  "duration": 30,
  "intensity": "high"
}
```

Target multiple pods at once with `"nodeIds": ["uid1", "uid2"]`.

### Reset

```
POST /api/v1/nodes/reset
{ "nodeId": "pod-uid" }   // reset one pod
{}                          // reset all stuck pods
```

### Scheduler

```
POST /api/v1/scheduler/start
{ "nodeId": "uid", "experimentId": "cpu-stress", "intervalSec": 300 }

POST /api/v1/scheduler/stop
{ "jobId": "sched-123" }   // stop one job
{}                           // stop all jobs
```

### Playbooks

```
POST /api/v1/playbook/run
{
  "name": "My Playbook",
  "steps": [
    { "type": "inject", "nodeId": "uid", "experimentId": "cpu-stress", "duration": 30 },
    { "type": "wait", "seconds": 15 },
    { "type": "inject", "nodeId": "uid2", "experimentId": "network-latency" }
  ]
}
```

### Reports & Logs

```
GET /api/v1/reports          AI advisory reports (last 30)
GET /api/v1/logs             Incident log entries (last 200)
GET /api/v1/metrics/history/:nodeId   ~10 minutes of metric samples
GET /api/v1/session/summary  Experiment summary, avg MTTR, resilience score
GET /api/v1/resilience       Per-pod resilience scores
GET /api/v1/slo              SLO uptime + error budget per pod
GET /api/v1/topology         Service graph nodes + edges
```

---

## UI Overview

### Header Bar

Shows total pods, healthy / failing / healing counts, average cluster CPU, total heals this session, and WebSocket connection status (green dot = live).

### Topology Tab

Grid of pod cards. Each card shows:
- Pod name and image
- Status badge with animation
- Live CPU % and memory % bars
- Sparkline graph (last 20 readings)
- Network in/out rate (KB/s)
- Healing progress bar and current stage label (during healing)

Click any card to expand a full metrics history chart.

### Graph Tab

Force-directed service topology graph. Node color: green = healthy, red = failing, yellow = healing.

### Events Tab

Scrolling event log with severity-colored rows (info / warning / critical / success). Timestamps and pod names on every entry.

### Protocol Tab

Raw WebSocket message monitor for debugging. Shows every message sent from the server with timestamps.

### Chaos Lab Panel (right sidebar)

- **Target selector** — Pick one or more pods
- **Experiment picker** — 8 experiment types
- **Duration slider** — 5–300 seconds
- **Intensity toggle** — Low / Medium / High
- **Inject button** — Fires immediately
- **YAML export** — Generates the matching Chaos Mesh CRD YAML
- **Scheduler** — Set interval, start/stop jobs
- **Playbooks** — One-click multi-step scenarios

### AI Reports Panel (bottom)

Cards for every incident, showing severity badge, MTTR, risk score, root cause, impact, and remediation recommendations. Expandable for full analysis and Kubernetes YAML fix.

---

## Development

### Rebuild and restart after code changes

```bash
# Rebuild frontend
cd frontend && npm run build

# Restart backend
lsof -ti:8080 | xargs kill -9 2>/dev/null
cd backend && node server.js
```

### Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `GROQ_API_KEY` | No | — | Groq API key for LLaMA AI advisory |
| `WEBHOOK_URL` | No | — | Slack / Teams webhook for incident notifications |

### Key constants in `server.js`

| Constant | Value | Description |
|---|---|---|
| `CPU_ALERT_THRESHOLD` | 92 | CPU % to trigger anomaly |
| `MEM_ALERT_THRESHOLD` | 90 | Memory % to trigger anomaly |
| `STARTUP_GRACE_MS` | 120000 | Ms to ignore new pods (startup spikes) |
| `SPIKE_TRIGGER_COUNT` | 3 | Consecutive high readings before alerting |
| `COOLDOWN_MS` | 60000 | Ms between heals on the same pod |
| `METRICS_MAX_AGE_MS` | 90000 | Discard metric cache entries older than 90s |
| `DEFAULT_CHAOS_DURATION` | 30 | Default chaos duration in seconds |

---

## Tech Stack

**Backend**
- Node.js + Express 4
- WebSocket (ws library)
- @kubernetes/client-node 1.4
- Groq SDK (LLaMA 3.3 70B)

**Frontend**
- React 18
- Vite 4
- Vanilla CSS (dark theme, no UI framework)

---

## Known Limitations

- Metrics depend on the Kubernetes Metrics Server being healthy. If Metrics Server is down, all pods show 0% CPU/memory (no false anomalies triggered — the platform degrades gracefully).
- Kind clusters on Docker Desktop can have intermittent TLS handshake timeouts under heavy load. The backend retries automatically.
- AI reports require a Groq API key. Without one, the fallback rule-based report is generated locally.
- `disk-fill` is mapped to a memory stressor in Chaos Mesh (IOChaos is not used) to keep the platform simple.
