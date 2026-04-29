const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const Groq = require('groq-sdk');
const k8s = require('@kubernetes/client-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ─── KUBERNETES CLIENTS ───────────────────────────────────────────────────────
const kc = new k8s.KubeConfig();
kc.loadFromDefault();
const k8sCoreApi  = kc.makeApiClient(k8s.CoreV1Api);
const k8sAppsApi  = kc.makeApiClient(k8s.AppsV1Api);
const k8sCustomApi = kc.makeApiClient(k8s.CustomObjectsApi);
const metricsClient = new k8s.Metrics(kc);
const NAMESPACE = 'sock-shop';
const CHAOS_GROUP = 'chaos-mesh.org';
const CHAOS_VERSION = 'v1alpha1';

app.use(express.json());
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Serve built frontend
const FRONTEND_DIST = path.join(__dirname, '..', 'frontend', 'dist');
app.use(express.static(FRONTEND_DIST));

// ─── GROQ AI (ADVISORY ONLY) ──────────────────────────────────────────────────
const groq = process.env.GROQ_API_KEY
  ? new Groq({ apiKey: process.env.GROQ_API_KEY })
  : null;

if (!groq) console.warn('⚠ GROQ_API_KEY not set — AI advisory disabled.');
else console.log('✓ Groq AI connected (Advisory mode)');

// ─── STATE & CACHES ───────────────────────────────────────────────────────────
let nodes = [];
const activeIncidents = {};
const incidentLogs = [];
const reports = [];
const netPrev = {};
const cooldownUntil = {};
const lastHealedAt = {};
const chaosInjectedAt = {};
const containerRunningSince = {};
const activeChaosResources = {};  // nodeId → { kind, name, plural }
const spikeCount = {};            // nodeId → consecutive anomaly reading count
const SPIKE_TRIGGER_COUNT = 3;   // 3 readings × 1.5s ≈ 4.5s sustained spike required

// Feature 1: Intensity presets
const INTENSITY = {
  low:    { cpuWorkers: 1, memMB: 100, diskMB: 50,  netWorkers: 2 },
  medium: { cpuWorkers: 2, memMB: 250, diskMB: 150, netWorkers: 4 },
  high:   { cpuWorkers: 0, memMB: 400, diskMB: 300, netWorkers: 8 },
};
const DEFAULT_CHAOS_DURATION = 30;

// Feature 5: Scheduler
const schedulerJobs = {};

// Feature 7: Metrics history (circular buffer, ~10 min @ 1.5s)
const METRICS_HISTORY_MAX = 400;
const metricsHistory = {};

// Feature 8: Webhook
const WEBHOOK_URL = process.env.WEBHOOK_URL || null;
if (WEBHOOK_URL) console.log(`✓ Webhook → ${WEBHOOK_URL}`);

// Feature 9: Resilience tracking
const resilienceResults = {};

// Feature 11: SLO tracking
const SESSION_START = Date.now();
const downtimeMs = {};
const downtimeStart = {};

const COOLDOWN_MS    = 60000;
const CPU_ALERT_THRESHOLD  = 92;
const MEM_ALERT_THRESHOLD  = 90;
const DISK_ALERT_THRESHOLD = 95;

const CHAOS_BUILDUP = {
  cpu_exhaustion:     8000,
  memory_pressure:    8000,
  network_degradation:6000,
  disk_pressure:      10000,
  container_crash:    0,
  dns_failure:        0,
};

// Per-cycle metrics cache (populated each metricsLoop iteration)
const podMetricsCache = {};  // podName → { cpuNano, memBytes }

// ─── UTILS ────────────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));
const logJSON = log => {
  console.log(JSON.stringify(log));
  incidentLogs.unshift(log);
  if (incidentLogs.length > 200) incidentLogs.pop();
  broadcast({ type: 'incident-log', payload: log });
};

// Parse Kubernetes CPU strings to nanocores
function parseCpuStr(cpuStr) {
  if (!cpuStr) return 0;
  if (cpuStr.endsWith('n')) return parseInt(cpuStr);         // nanocores
  if (cpuStr.endsWith('m')) return parseInt(cpuStr) * 1e6;  // millicores → nanocores
  return parseFloat(cpuStr) * 1e9;                           // cores → nanocores
}

// Parse Kubernetes memory strings to bytes
function parseMemStr(memStr) {
  if (!memStr) return 0;
  if (memStr.endsWith('Ki')) return parseInt(memStr) * 1024;
  if (memStr.endsWith('Mi')) return parseInt(memStr) * 1024 * 1024;
  if (memStr.endsWith('Gi')) return parseInt(memStr) * 1024 * 1024 * 1024;
  if (memStr.endsWith('k') || memStr.endsWith('K')) return parseInt(memStr) * 1000;
  if (memStr.endsWith('M')) return parseInt(memStr) * 1e6;
  if (memStr.endsWith('G')) return parseInt(memStr) * 1e9;
  return parseInt(memStr) || 0;
}

// ─── FRONTEND MESSAGE FORMAT ──────────────────────────────────────────────────
function nodeToFrontend(n) {
  const prev = netPrev[n.fullId];
  let net_in_kbps = 0, net_out_kbps = 0;
  if (prev && prev.ts) {
    const dt = Math.max(0.1, (Date.now() - prev.ts) / 1000);
    net_in_kbps  = parseFloat((Math.max(0, (n.netRx || 0) - prev.rx) / 1024 / dt).toFixed(1));
    net_out_kbps = parseFloat((Math.max(0, (n.netTx || 0) - prev.tx) / 1024 / dt).toFixed(1));
  }
  return {
    ...n,
    mem: n.memory ?? 0,
    net_in:  net_in_kbps,
    net_out: net_out_kbps,
    net_unit: 'kbps',
    diskWriteRate: 0,
    diskReadRate:  0,
    diskUsedPct:   0,
    healProgress: n.progress > 0 ? n.progress : null,
    healStep:     n.currentStep || null,
  };
}

function snapshotNet(nodesList) {
  const ts = Date.now();
  nodesList.forEach(n => { netPrev[n.fullId] = { rx: n.netRx || 0, tx: n.netTx || 0, ts }; });
}

const broadcast = data => {
  const m = JSON.stringify(data);
  wss.clients.forEach(c => c.readyState === WebSocket.OPEN && c.send(m));
};

const broadcastNodes = (type, nodesList) => {
  if (type === 'init') {
    snapshotNet(nodesList);
    broadcast({ type: 'init', payload: { nodes: nodesList.map(nodeToFrontend) } });
  } else {
    const metrics = {};
    nodesList.forEach(n => { metrics[n.id] = nodeToFrontend(n); });
    broadcast({ type: 'metrics', payload: { metrics } });
    snapshotNet(nodesList);
  }
};

const broadcastEvent = (severity, message, nodeId) =>
  broadcast({ type: 'event', payload: { severity, message, nodeId, timestamp: Date.now() } });

// ─── DISCOVERY & METRICS ──────────────────────────────────────────────────────
async function discoverContainers() {
  try {
    const res = await k8sCoreApi.listNamespacedPod({ namespace: NAMESPACE });
    return res.items
      .filter(pod => pod.status.phase !== 'Unknown')
      .map(pod => {
        const container = pod.spec.containers[0];
        const image = (container.image || '').split(':')[0].split('/').pop();
        const cpuLimitNano  = parseCpuStr(container.resources?.limits?.cpu)  || 1e9;        // default 1 CPU
        const memLimitBytes = parseMemStr(container.resources?.limits?.memory) || 268435456; // default 256Mi
        const appLabel = pod.metadata.labels?.name || pod.metadata.labels?.app || image;
        return {
          id: pod.metadata.uid,
          fullId: pod.metadata.name,  // pod name used as fullId for compatibility
          name: pod.metadata.name,
          shortName: appLabel,
          image,
          labels: pod.metadata.labels || {},
          status: pod.status.phase === 'Running' ? 'healthy' : 'stopped',
          cpuLimitNano,
          memLimitBytes,
          cpu: 0, memory: 0, memoryUsed: 0, memoryLimit: memLimitBytes,
          netRx: 0, netTx: 0,
          heals: 0, progress: 0, currentStep: '', analyzing: false,
        };
      });
  } catch (e) {
    console.error('K8s discovery error:', e.message);
    return [];
  }
}

const METRICS_MAX_AGE_MS = 90000; // 90s — discard cache entries older than this

async function refreshMetricsCache() {
  try {
    const topPods = await metricsClient.getPodMetrics(NAMESPACE);
    const now = Date.now();
    for (const item of topPods.items) {
      const cpuStr = item.containers[0]?.usage?.cpu || '0n';
      const memStr = item.containers[0]?.usage?.memory || '0Ki';
      podMetricsCache[item.metadata.name] = {
        cpuNano:  parseCpuStr(cpuStr),
        memBytes: parseMemStr(memStr),
        ts: now,
      };
    }
  } catch (e) {
    // Metrics Server may not be ready — silently degrade
    if (e.statusCode !== 404 && !String(e.message).includes('404')) {
      console.debug('Metrics refresh skipped:', e.message?.slice(0, 80));
    }
  }
}

function getFreshMetrics(podName) {
  const m = podMetricsCache[podName];
  if (!m || !m.ts || Date.now() - m.ts > METRICS_MAX_AGE_MS) return null;
  return m;
}

async function pollContainerStats(podName) {
  try {
    let phase, cpuLimitNano, memLimitBytes, metricsName = podName;

    try {
      const podRes = await k8sCoreApi.readNamespacedPod({ name: podName, namespace: NAMESPACE });
      phase = podRes.status?.phase;
      const node = nodes.find(n => n.name === podName);
      cpuLimitNano  = node?.cpuLimitNano  || 1e9;
      memLimitBytes = node?.memLimitBytes || 268435456;
    } catch (_) {
      // Pod was deleted and recreated — find replacement by shortName label
      const node = nodes.find(n => n.fullId === podName);
      if (!node) return null;
      const allPods = await k8sCoreApi.listNamespacedPod({ namespace: NAMESPACE });
      const replacement = allPods.items.find(p =>
        p.status.phase === 'Running' &&
        p.metadata.name !== podName &&
        (p.metadata.labels?.name === node.shortName || p.metadata.labels?.app === node.shortName)
      );
      if (!replacement) return { stopped: true };
      phase = 'Running';
      cpuLimitNano  = node.cpuLimitNano  || 1e9;
      memLimitBytes = node.memLimitBytes || 268435456;
      metricsName   = replacement.metadata.name;
    }

    if (phase !== 'Running') return { stopped: true };

    const m = getFreshMetrics(metricsName);
    if (!m) return { stopped: false, cpu: 0, memory: 0 };

    return {
      stopped: false,
      cpu:    Math.min(100, parseFloat(((m.cpuNano  / cpuLimitNano)  * 100).toFixed(1))),
      memory: Math.min(100, parseFloat(((m.memBytes / memLimitBytes) * 100).toFixed(1))),
    };
  } catch (_) { return null; }
}

// ─── CHAOS INJECTION (Chaos Mesh CRDs) ────────────────────────────────────────
const EXPERIMENT_ALIAS = {
  'container-kill': 'process-kill', 'network-latency': 'latency-injection', 'oom-killer': 'memory-leak',
};
const canonicalExp = id => EXPERIMENT_ALIAS[id] ?? id;

async function injectChaos(podName, experimentType, opts = {}) {
  const dur     = opts.duration ?? DEFAULT_CHAOS_DURATION;
  const preset  = INTENSITY[opts.intensity ?? 'high'];
  const ts      = Date.now();
  const safeName = `chaos-${experimentType}-${ts}`.replace(/[^a-z0-9-]/g, '-').toLowerCase().slice(0, 63);

  let kind, plural, spec;

  switch (experimentType) {
    case 'cpu-stress': {
      kind = 'StressChaos'; plural = 'stresschaos';
      spec = {
        mode: 'one',
        selector: { pods: { [NAMESPACE]: [podName] } },
        stressors: { cpu: { workers: preset.cpuWorkers || 2, load: 80 } },
        duration: `${dur}s`,
      };
      break;
    }
    case 'memory-leak':
    case 'oom-killer': {
      kind = 'StressChaos'; plural = 'stresschaos';
      spec = {
        mode: 'one',
        selector: { pods: { [NAMESPACE]: [podName] } },
        stressors: { memory: { workers: 1, size: `${preset.memMB}MB` } },
        duration: `${dur}s`,
      };
      break;
    }
    case 'network-partition':
    case 'network-latency':
    case 'latency-injection':
    case 'packet-loss': {
      kind = 'NetworkChaos'; plural = 'networkchaos';
      spec = {
        mode: 'one',
        selector: { pods: { [NAMESPACE]: [podName] } },
        action: 'loss',
        loss: { loss: '50', correlation: '25' },
        duration: `${dur}s`,
      };
      break;
    }
    case 'disk-fill': {
      kind = 'StressChaos'; plural = 'stresschaos';
      spec = {
        mode: 'one',
        selector: { pods: { [NAMESPACE]: [podName] } },
        stressors: { memory: { workers: 1, size: `${preset.diskMB}MB` } },
        duration: `${dur}s`,
      };
      break;
    }
    case 'dns-failure': {
      kind = 'DNSChaos'; plural = 'dnschaos';
      spec = {
        mode: 'one',
        selector: { pods: { [NAMESPACE]: [podName] } },
        action: 'error',
        duration: `${dur}s`,
      };
      break;
    }
    case 'process-kill':
    case 'container-kill': {
      kind = 'PodChaos'; plural = 'podchaos';
      spec = {
        mode: 'one',
        selector: { pods: { [NAMESPACE]: [podName] } },
        action: 'pod-kill',
        gracePeriod: 0,
      };
      break;
    }
    default:
      console.warn(`Unknown experimentType: ${experimentType}`);
      return;
  }

  try {
    const crd = {
      apiVersion: `${CHAOS_GROUP}/${CHAOS_VERSION}`,
      kind,
      metadata: { name: safeName, namespace: NAMESPACE },
      spec,
    };
    await k8sCustomApi.createNamespacedCustomObject({
      group: CHAOS_GROUP, version: CHAOS_VERSION,
      namespace: NAMESPACE, plural,
      body: crd,
    });

    // Track for remediation cleanup
    const node = nodes.find(n => n.name === podName);
    if (node) activeChaosResources[node.id] = { kind, name: safeName, plural };
    console.log(`✓ Chaos CRD created: ${kind}/${safeName}`);
  } catch (e) {
    console.error(`Chaos injection failed (${kind}):`, e.message);
  }
}

// ─── REMEDIATION STRATEGY MAP (v2 MULTI-STAGE) ────────────────────────────────
const REMEDIATION_MAP = {
  'cpu_exhaustion': [
    { action: 'delete_chaos_crd',   stage: 1, type: 'exec',    timeoutSec: 6  },
    { action: 'pod_restart',        stage: 2, type: 'restart', timeoutSec: 10 },
    { action: 'scale_deployment',   stage: 3, type: 'scale', count: 2, timeoutSec: 15 }
  ],
  'memory_pressure': [
    { action: 'delete_chaos_crd',   stage: 1, type: 'exec',    timeoutSec: 6  },
    { action: 'pod_restart',        stage: 2, type: 'restart', timeoutSec: 10 },
    { action: 'scale_deployment',   stage: 3, type: 'scale', count: 2, timeoutSec: 15 }
  ],
  'network_degradation': [
    { action: 'delete_chaos_crd',   stage: 1, type: 'exec',    timeoutSec: 6  },
    { action: 'pod_restart',        stage: 2, type: 'restart', timeoutSec: 10 },
    { action: 'scale_deployment',   stage: 3, type: 'scale', count: 2, timeoutSec: 15 }
  ],
  'container_crash': [
    { action: 'wait_k8s_restart',   stage: 1, type: 'start',   timeoutSec: 15 },
    { action: 'pod_restart',        stage: 2, type: 'restart', timeoutSec: 10 },
    { action: 'scale_deployment',   stage: 3, type: 'scale', count: 2, timeoutSec: 15 }
  ],
  'disk_pressure': [
    { action: 'delete_chaos_crd',   stage: 1, type: 'exec',    timeoutSec: 5  },
    { action: 'pod_restart',        stage: 2, type: 'restart', timeoutSec: 10 }
  ],
  'dns_failure': [
    { action: 'delete_chaos_crd',   stage: 1, type: 'exec',    timeoutSec: 5  },
    { action: 'pod_restart',        stage: 2, type: 'restart', timeoutSec: 10 }
  ]
};

const VERIFY_WAIT = {
  cpu_exhaustion:     20000, // Metrics Server needs ~15s to reflect CRD deletion
  memory_pressure:    20000,
  network_degradation: 8000,
  container_crash:    12000,
  disk_pressure:       8000,
  dns_failure:         5000,
};

// ─── ANOMALY DETECTION & CLASSIFICATION ───────────────────────────────────────
function classifyAnomaly(node) {
  if (node.status === 'stopped') return 'container_crash';
  if (node._mockFault) return node._mockFault;
  if (node.cpu > CPU_ALERT_THRESHOLD)    return 'cpu_exhaustion';
  if (node.memory > MEM_ALERT_THRESHOLD) return 'memory_pressure';
  return null;
}

const STARTUP_GRACE_MS = 120000; // 2 min — Java services (orders, carts, shipping) spike during JVM init

function detectAnomalies() {
  const now = Date.now();
  nodes.forEach(n => {
    if (activeIncidents[n.id]) { spikeCount[n.id] = 0; return; }
    // Chaos-injected nodes: healing is scheduled by performInject's setTimeout — don't double-trigger
    if (chaosInjectedAt[n.id]) return;
    if (n.status !== 'healthy' && n.status !== 'stopped') return;
    if (cooldownUntil[n.id] && now < cooldownUntil[n.id]) return;
    if (lastHealedAt[n.id]  && now - lastHealedAt[n.id] < COOLDOWN_MS) return;

    const runningSince = containerRunningSince[n.id];
    if (n.status === 'stopped') {
      if (!runningSince) return;
    } else {
      if (!runningSince || now - runningSince < STARTUP_GRACE_MS) return;
    }

    const anomalyType = classifyAnomaly(n);
    if (anomalyType) {
      spikeCount[n.id] = (spikeCount[n.id] ?? 0) + 1;
      // Organic anomaly (no chaos injected): alert only, never auto-heal.
      // Healing only fires via performInject for explicit chaos injection.
      if (spikeCount[n.id] === SPIKE_TRIGGER_COUNT) {
        broadcastEvent('warning', `Organic anomaly: ${anomalyType} on ${n.shortName || n.name} — monitoring, not auto-healing`, n.id);
      }
    } else {
      spikeCount[n.id] = 0;
    }
  });
}

// ─── MULTI-STAGE HEALING PIPELINE ─────────────────────────────────────────────
async function triggerHealingPipeline(node, anomalyType, injectedAt) {
  if (activeIncidents[node.id]) return;
  const strategies = REMEDIATION_MAP[anomalyType];
  if (!strategies) return;

  const pipelineStart = Date.now();
  const realStart = injectedAt ?? pipelineStart;
  const incidentId = `inc-${pipelineStart}`;

  activeIncidents[node.id] = { id: incidentId, start: pipelineStart, stage: 0, anomalyType };
  nodes = nodes.map(n => n.id === node.id ? { ...n, status: 'failing' } : n);

  const logEntry = {
    incident_id: incidentId, container: node.name, anomaly_type: anomalyType,
    stage: 'detect', action: 'anomaly_classified', result: anomalyType,
    duration_ms: pipelineStart - realStart,
    timestamp: new Date().toISOString()
  };
  logJSON(logEntry);
  broadcastEvent('critical', `Anomaly detected: ${anomalyType} on ${node.shortName || node.name}`, node.id);
  broadcast({ type: 'toast', payload: { message: `Anomaly detected: ${anomalyType} on ${node.shortName || node.name}` } });
  broadcastNodes('metrics', nodes);

  let resolved = false;
  let resolvedAtStage = null;
  const timeline = [logEntry];
  const metricsSnapshot = { cpu: node.cpu, memory: node.memory };

  for (let i = 0; i < strategies.length; i++) {
    const strategy = strategies[i];
    activeIncidents[node.id].stage = strategy.stage;

    nodes = nodes.map(n => n.id === node.id
      ? { ...n, status: 'healing', currentStep: `Stage ${strategy.stage}: ${strategy.action}`, progress: Math.round(((i + 1) / strategies.length) * 100) }
      : n);
    broadcastNodes('metrics', nodes);
    broadcastEvent('warning', `[Stage ${strategy.stage}] Applying ${strategy.action}`, node.id);

    const stepStart = Date.now();
    try {
      await executeRemediationAction(node, strategy);
      const actionDur = Date.now() - stepStart;
      timeline.push({ incident_id: incidentId, container: node.name, anomaly_type: anomalyType, stage: strategy.stage, action: strategy.action, result: 'success', duration_ms: actionDur, timestamp: new Date().toISOString() });
      logJSON(timeline[timeline.length - 1]);
    } catch (err) {
      timeline.push({ incident_id: incidentId, container: node.name, anomaly_type: anomalyType, stage: strategy.stage, action: strategy.action, result: `error: ${err.message}`, duration_ms: Date.now() - stepStart, timestamp: new Date().toISOString() });
      logJSON(timeline[timeline.length - 1]);
    }

    const verifyWait = VERIFY_WAIT[anomalyType] ?? 4000;
    broadcastEvent('info', `Verifying health after Stage ${strategy.stage} (wait ${verifyWait/1000}s)`, node.id);
    await sleep(verifyWait);

    const stats = await pollContainerStats(node.fullId);
    let isHealthy = false;
    let verifyResult = 'unknown';

    if (stats) {
      const isStopped = stats.stopped;
      if (anomalyType === 'container_crash' && !isStopped) {
        isHealthy = true; verifyResult = 'container_running';
      } else if (anomalyType === 'cpu_exhaustion' && stats.cpu < 95) {
        isHealthy = true; verifyResult = `healthy_cpu_${stats.cpu.toFixed(1)}`;
      } else if (anomalyType === 'memory_pressure' && stats.memory < 95) {
        isHealthy = true; verifyResult = `healthy_mem_${stats.memory.toFixed(1)}`;
      } else if (['disk_pressure', 'dns_failure', 'network_degradation'].includes(anomalyType)) {
        if (!isStopped && stats.cpu < 80 && stats.memory < 85) {
          isHealthy = true; verifyResult = 'healthy_generic';
        } else {
          verifyResult = `failed_verify_${isStopped ? 'stopped' : 'still_degraded'}`;
        }
      } else if (!isStopped && stats.cpu < 70 && stats.memory < 80) {
        isHealthy = true; verifyResult = 'healthy_generic';
      } else {
        verifyResult = `failed_verify_${isStopped ? 'stopped' : 'metrics_high'}`;
      }
    } else {
      verifyResult = 'failed_poll_timeout';
    }

    const verifyDur = Date.now() - stepStart;
    timeline.push({ incident_id: incidentId, container: node.name, anomaly_type: anomalyType, stage: strategy.stage, action: 'verify_health', result: verifyResult, duration_ms: verifyDur, timestamp: new Date().toISOString() });
    logJSON(timeline[timeline.length - 1]);

    if (isHealthy) {
      resolved = true;
      resolvedAtStage = strategy.stage;
      break;
    } else {
      broadcastEvent('warning', `Stage ${strategy.stage} failed. Escalating...`, node.id);
    }
  }

  const totalDur = Date.now() - realStart;
  const finalLog = {
    incident_id: incidentId, container: node.name, anomaly_type: anomalyType, stage: 'resolve',
    action: 'incident_closed', result: resolved ? `resolved_at_stage_${resolvedAtStage}` : 'failed_max_escalation',
    duration_ms: totalDur, timestamp: new Date().toISOString()
  };
  timeline.push(finalLog);
  logJSON(finalLog);

  if (resolved) {
    nodes = nodes.map(n => n.id === node.id ? { ...n, status: 'healthy', progress: 0, currentStep: '', heals: n.heals + 1 } : n);
    broadcastEvent('success', `${node.shortName || node.name} recovered at Stage ${resolvedAtStage}`, node.id);
    broadcast({ type: 'healed', payload: { nodeId: node.id } });
    broadcast({ type: 'toast', payload: { message: `${node.shortName || node.name} recovered at Stage ${resolvedAtStage}` } });
  } else {
    nodes = nodes.map(n => n.id === node.id ? { ...n, status: 'failing', progress: 0, currentStep: 'Max escalation reached' } : n);
    broadcastEvent('critical', `${node.shortName || node.name} failed to recover after all stages`, node.id);
    broadcast({ type: 'toast', payload: { message: `Escalation failed for ${node.shortName || node.name}` } });
    broadcast({ type: 'healing-failed', payload: { nodeId: node.id } });
  }

  lastHealedAt[node.id] = Date.now();
  delete activeIncidents[node.id];
  delete chaosInjectedAt[node.id];
  delete activeChaosResources[node.id];

  nodes = nodes.map(n => n.id === node.id ? { ...n, _mockFault: null } : n);
  broadcastNodes('metrics', nodes);

  const expiry = Date.now() + COOLDOWN_MS;
  cooldownUntil[node.id] = expiry;
  setTimeout(() => { delete cooldownUntil[node.id]; }, COOLDOWN_MS);
  setTimeout(() => { delete lastHealedAt[node.id]; }, COOLDOWN_MS + 5000);

  generateAIAdvisory(node, anomalyType, timeline, metricsSnapshot);

  const mttrSec = Math.round(totalDur / 1000);
  if (!resilienceResults[node.id]) resilienceResults[node.id] = {};
  const resExpId = { cpu_exhaustion:'cpu-stress', memory_pressure:'memory-leak', network_degradation:'network-partition',
    disk_pressure:'disk-fill', container_crash:'container-kill', dns_failure:'dns-failure' }[anomalyType] ?? anomalyType;
  resilienceResults[node.id][resExpId] = {
    passed: resolved, stage: resolvedAtStage ?? 0, mttr: mttrSec,
    ts: Date.now(), anomalyType,
  };

  if (WEBHOOK_URL) {
    const webhookBody = {
      text: resolved
        ? `✅ ${node.name} recovered from ${anomalyType.replace(/_/g,' ')} in ${mttrSec}s (Stage ${resolvedAtStage})`
        : `❌ ${node.name} failed to recover from ${anomalyType.replace(/_/g,' ')} after all stages`,
      severity: resolved ? 'info' : 'critical',
      mttr: `${mttrSec}s`, container: node.name, anomalyType, resolved,
    };
    fetch(WEBHOOK_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(webhookBody),
    }).catch(err => console.error('Webhook error:', err.message));
  }
}

async function getDeploymentForPod(podName) {
  try {
    const podRes = await k8sCoreApi.readNamespacedPod({ name: podName, namespace: NAMESPACE });
    const labels = podRes.metadata.labels || {};
    const deplRes = await k8sAppsApi.listNamespacedDeployment({ namespace: NAMESPACE });
    for (const depl of deplRes.items) {
      const selector = depl.spec.selector?.matchLabels || {};
      if (Object.keys(selector).length > 0 && Object.keys(selector).every(k => labels[k] === selector[k])) {
        return depl.metadata.name;
      }
    }
  } catch (_) {}
  return null;
}

async function executeRemediationAction(node, strategy) {
  if (strategy.type === 'exec') {
    // Delete Chaos Mesh CRD to stop chaos immediately
    const cr = activeChaosResources[node.id];
    if (cr) {
      try {
        await k8sCustomApi.deleteNamespacedCustomObject({
          group: CHAOS_GROUP, version: CHAOS_VERSION,
          namespace: NAMESPACE, plural: cr.plural, name: cr.name,
        });
        delete activeChaosResources[node.id];
        console.log(`✓ Chaos CRD deleted: ${cr.kind}/${cr.name}`);
      } catch (e) {
        console.debug('CRD delete (may already be gone):', e.message?.slice(0, 60));
      }
    }
    await sleep(2000); // let metrics settle
  } else if (strategy.type === 'restart' || strategy.type === 'start') {
    // Delete pod — K8s Deployment controller will recreate it
    try {
      await k8sCoreApi.deleteNamespacedPod({ name: node.fullId, namespace: NAMESPACE });
      console.log(`✓ Pod deleted for restart: ${node.name}`);
    } catch (e) {
      console.debug('Pod delete:', e.message?.slice(0, 60));
    }
    await sleep(3000); // wait for pod to be recreated
  } else if (strategy.type === 'scale') {
    const deplName = await getDeploymentForPod(node.name);
    if (deplName) {
      try {
        await k8sAppsApi.patchNamespacedDeployment({
          name: deplName, namespace: NAMESPACE,
          body: [{ op: 'replace', path: '/spec/replicas', value: strategy.count }],
        });
        console.log(`✓ Scaled ${deplName} → ${strategy.count} replicas`);
      } catch (e) {
        console.error('Scale failed:', e.message);
      }
    }
  }
}

// ─── AI ADVISORY GENERATION ───────────────────────────────────────────────────
async function generateAIAdvisory(node, anomalyType, timeline, metrics) {
  const id = `report-${Date.now()}`;
  const stub = { id, nodeId: node?.id, nodeName: node?.shortName || node?.name, nodeType: node?.image, experimentType: anomalyType, strategy: 'Multi-Stage V4 (K8s)', status: 'generating', timestamp: new Date().toISOString(), report: null };
  reports.unshift(stub);
  if (reports.length > 30) reports.pop();
  broadcast({ type: 'report', payload: stub });

  const resolvedLog = timeline[timeline.length - 1];
  const mttrSec = Math.round(resolvedLog.duration_ms / 1000);
  const resolved = resolvedLog.result.includes('resolved');

  if (groq) {
    try {
      const prompt = `You are an AI Site Reliability Engineer and Infrastructure Advisor.
Analyze this Kubernetes incident and return ONLY valid JSON with no markdown fences.

Incident Context:
- Anomaly: ${anomalyType}
- Pod: ${node.name} (image: ${node.image ?? 'unknown'}, namespace: sock-shop)
- Pre-incident metrics: CPU ${metrics.cpu?.toFixed(1)}%, Mem ${metrics.memory?.toFixed(1)}%
- Resolved: ${resolved} (MTTR: ${mttrSec}s)
- Pipeline timeline: ${JSON.stringify(timeline.map(t => ({ stage: t.stage, action: t.action, result: t.result, ms: t.duration_ms })))}

Return this exact JSON structure:
{
  "title": "short incident title",
  "summary": "2-sentence description of what happened and the outcome.",
  "rootCause": "Probable technical root cause",
  "impact": "Business/service impact description",
  "remediationAnalysis": "Analysis of which pipeline stage resolved it and why it worked.",
  "preventionRecommendations": ["Specific recommendation 1", "Specific recommendation 2", "Specific recommendation 3"],
  "severity": "low|medium|high|critical",
  "riskScore": <integer 1-10>,
  "estimatedMTTR": "${mttrSec}s",
  "infraRemediation": {
    "description": "1-sentence description of what this Kubernetes config change fixes",
    "dockerCompose": "Kubernetes YAML snippet (as a string) with resource limits, PDB, or HPA to prevent recurrence",
    "shellCommands": ["kubectl command if applicable"]
  }
}`;
      const completion = await groq.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2, max_tokens: 1200, response_format: { type: 'json_object' },
      });
      stub.report = JSON.parse(completion.choices[0].message.content);
    } catch (e) {
      console.error('Groq advisory error:', e.message);
      stub.report = getFallbackAdvisory(node, anomalyType, timeline, resolvedLog, mttrSec);
    }
  } else {
    stub.report = getFallbackAdvisory(node, anomalyType, timeline, resolvedLog, mttrSec);
  }

  stub.report.timeline = timeline.map(t => ({ time: `T+${Math.round(t.duration_ms/1000)}s`, event: `[Stage ${t.stage}] ${t.action} → ${t.result}` }));
  stub.status = 'ready';
  broadcast({ type: 'report', payload: stub });
}

function containerRole(node) {
  const img = (node.image ?? '').toLowerCase();
  if (img.includes('mongo') || img.includes('mysql') || img.includes('redis') || img.includes('rabbit') || img.includes('carts-db') || img.includes('user-db') || img.includes('orders-db') || img.includes('catalogue-db')) return 'database';
  if (img.includes('front-end') || img.includes('react') || img.includes('nginx')) return 'frontend';
  return 'backend';
}

function getInfraYaml(anomalyType, node) {
  const svc  = node.shortName ?? node.image;
  const role = containerRole(node);
  const T = {
    cpu_exhaustion: {
      database: `apiVersion: v1\nkind: LimitRange\nmetadata:\n  name: ${svc}-limits\n  namespace: sock-shop\nspec:\n  limits:\n  - type: Container\n    default:\n      cpu: "500m"\n    defaultRequest:\n      cpu: "250m"`,
      frontend: `apiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata:\n  name: ${svc}-hpa\n  namespace: sock-shop\nspec:\n  scaleTargetRef:\n    apiVersion: apps/v1\n    kind: Deployment\n    name: ${svc}\n  minReplicas: 2\n  maxReplicas: 6\n  metrics:\n  - type: Resource\n    resource:\n      name: cpu\n      target:\n        type: Utilization\n        averageUtilization: 70`,
      backend:  `apiVersion: autoscaling/v2\nkind: HorizontalPodAutoscaler\nmetadata:\n  name: ${svc}-hpa\n  namespace: sock-shop\nspec:\n  scaleTargetRef:\n    apiVersion: apps/v1\n    kind: Deployment\n    name: ${svc}\n  minReplicas: 2\n  maxReplicas: 10\n  metrics:\n  - type: Resource\n    resource:\n      name: cpu\n      target:\n        type: Utilization\n        averageUtilization: 70`,
    },
    memory_pressure: {
      database: `apiVersion: v1\nkind: ResourceQuota\nmetadata:\n  name: ${svc}-quota\n  namespace: sock-shop\nspec:\n  hard:\n    requests.memory: "512Mi"\n    limits.memory: "1Gi"`,
      frontend: `apiVersion: v1\nkind: LimitRange\nmetadata:\n  name: ${svc}-limits\n  namespace: sock-shop\nspec:\n  limits:\n  - type: Container\n    default:\n      memory: "256Mi"\n    defaultRequest:\n      memory: "128Mi"`,
      backend:  `apiVersion: v1\nkind: LimitRange\nmetadata:\n  name: ${svc}-limits\n  namespace: sock-shop\nspec:\n  limits:\n  - type: Container\n    default:\n      memory: "512Mi"\n    defaultRequest:\n      memory: "256Mi"`,
    },
    network_degradation: {
      database: `apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata:\n  name: ${svc}-netpol\n  namespace: sock-shop\nspec:\n  podSelector:\n    matchLabels:\n      name: ${svc}\n  policyTypes:\n  - Ingress\n  ingress:\n  - from:\n    - podSelector: {}`,
      frontend: `apiVersion: policy/v1\nkind: PodDisruptionBudget\nmetadata:\n  name: ${svc}-pdb\n  namespace: sock-shop\nspec:\n  minAvailable: 1\n  selector:\n    matchLabels:\n      name: ${svc}`,
      backend:  `apiVersion: policy/v1\nkind: PodDisruptionBudget\nmetadata:\n  name: ${svc}-pdb\n  namespace: sock-shop\nspec:\n  minAvailable: 1\n  selector:\n    matchLabels:\n      name: ${svc}`,
    },
    container_crash: {
      database: `apiVersion: policy/v1\nkind: PodDisruptionBudget\nmetadata:\n  name: ${svc}-pdb\n  namespace: sock-shop\nspec:\n  minAvailable: 1\n  selector:\n    matchLabels:\n      name: ${svc}`,
      frontend: `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: ${svc}\n  namespace: sock-shop\nspec:\n  replicas: 2\n  template:\n    spec:\n      containers:\n      - name: ${svc}\n        livenessProbe:\n          httpGet:\n            path: /health\n            port: 8080\n          initialDelaySeconds: 10\n          periodSeconds: 10`,
      backend:  `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: ${svc}\n  namespace: sock-shop\nspec:\n  replicas: 2`,
    },
    disk_pressure: {
      database: `apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata:\n  name: ${svc}-data\n  namespace: sock-shop\nspec:\n  accessModes: [ReadWriteOnce]\n  resources:\n    requests:\n      storage: 5Gi`,
      frontend: `# Add emptyDir ephemeral storage limits\napiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - name: ${svc}\n    resources:\n      limits:\n        ephemeral-storage: "500Mi"`,
      backend:  `# Add ephemeral storage limits\napiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - name: ${svc}\n    resources:\n      limits:\n        ephemeral-storage: "500Mi"`,
    },
    dns_failure: {
      database: `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: coredns-custom\n  namespace: kube-system\ndata:\n  ${svc}.server: |\n    # Force upstream DNS for ${svc}\n    ${svc}.sock-shop.svc.cluster.local:53 {\n      forward . 8.8.8.8 8.8.4.4\n    }`,
      frontend: `# Use Kubernetes DNS policy\napiVersion: v1\nkind: Pod\nspec:\n  dnsPolicy: ClusterFirst\n  dnsConfig:\n    options:\n    - name: ndots\n      value: "2"`,
      backend:  `# Use Kubernetes DNS policy\napiVersion: v1\nkind: Pod\nspec:\n  dnsPolicy: ClusterFirst\n  dnsConfig:\n    options:\n    - name: ndots\n      value: "2"`,
    },
  };
  return T[anomalyType]?.[role] ?? T[anomalyType]?.backend ?? '';
}

function getRecommendations(anomalyType, role) {
  const R = {
    cpu_exhaustion: {
      database: ['Set CPU limits on database deployment', 'Enable HPA based on CPU utilization', 'Use connection pooling to reduce CPU overhead'],
      frontend: ['Add HPA to auto-scale on CPU pressure', 'Set CPU requests/limits in Pod spec', 'Serve static assets via CDN'],
      backend:  ['Deploy HPA with CPU target 70%', 'Set CPU limits in Deployment spec', 'Profile hot code paths with pprof or async-profiler'],
    },
    memory_pressure: {
      database: ['Set memory limits matching dataset size', 'Configure LimitRange for namespace', 'Enable pod anti-affinity to spread load'],
      frontend: ['Set memory limits in Deployment', 'Enable OOMKilled restart policy', 'Monitor heap usage with metrics'],
      backend:  ['Set memory limits and requests', 'Add ResourceQuota for namespace', 'Enable OOM heap dumps for diagnosis'],
    },
    network_degradation: {
      database: ['Apply NetworkPolicy to restrict ingress', 'Use service mesh (Istio) for retry/timeout', 'Configure readiness probes'],
      frontend: ['Add PodDisruptionBudget for HA', 'Enable retry in HTTP client', 'Use Ingress with health-based routing'],
      backend:  ['Implement circuit breaker pattern', 'Add PodDisruptionBudget', 'Configure connection timeouts in service'],
    },
    disk_pressure: {
      database: ['Use PersistentVolumeClaims for data', 'Set ephemeral-storage limits', 'Enable log rotation in container'],
      frontend: ['Set ephemeral-storage limits', 'Use tmpfs for temp uploads', 'Mount logs to emptyDir with sizeLimit'],
      backend:  ['Set ephemeral-storage limits', 'Stream logs to stdout (not filesystem)', 'Use PVCs for persistent data'],
    },
    container_crash: {
      database: ['Run 2+ replicas behind StatefulSet', 'Add liveness and readiness probes', 'Configure pod disruption budget'],
      frontend: ['Set replicas: 2 in Deployment', 'Add HTTP liveness probe', 'Configure PodDisruptionBudget'],
      backend:  ['Scale to 2+ replicas', 'Add health endpoint probes', 'Set restartPolicy: Always'],
    },
    dns_failure: {
      database: ['Use ClusterFirst DNS policy', 'Add ndots:2 DNS config option', 'Pin service connections to ClusterIP'],
      frontend: ['Use service discovery via K8s DNS', 'Set dnsConfig options', 'Implement connection retry logic'],
      backend:  ['Use K8s service names not IPs', 'Set dnsPolicy: ClusterFirst', 'Add DNS retry in HTTP client'],
    },
  };
  return R[anomalyType]?.[role] ?? ['Set resource limits in Pod spec', 'Add health check probes', 'Configure PodDisruptionBudget'];
}

function calcRiskScore(anomalyType, mttrSec, resolvedLog) {
  const BASE = { container_crash: 9, memory_pressure: 7, cpu_exhaustion: 6, disk_pressure: 6, network_degradation: 5, dns_failure: 5 };
  let score = BASE[anomalyType] ?? 5;
  if (!resolvedLog.result.includes('resolved')) score = Math.min(10, score + 2);
  if (mttrSec > 120) score = Math.min(10, score + 1);
  else if (mttrSec < 15) score = Math.max(1, score - 1);
  const stage = parseInt(resolvedLog.result.match(/\d/)?.[0] ?? '1', 10);
  if (stage >= 3) score = Math.min(10, score + 1);
  return score;
}

function getFallbackAdvisory(node, anomalyType, timeline, resolvedLog, mttrSec) {
  const role  = containerRole(node);
  const yaml  = getInfraYaml(anomalyType, node);
  const recs  = getRecommendations(anomalyType, role);
  const stage = resolvedLog.result.match(/\d/)?.[0] ?? '1';
  const svc   = node.shortName ?? node.name;
  const resolved = resolvedLog.result.includes('resolved');
  const severity = anomalyType === 'container_crash' ? 'critical'
                 : ['memory_pressure','cpu_exhaustion'].includes(anomalyType) ? 'high' : 'medium';
  const riskScore = calcRiskScore(anomalyType, mttrSec, resolvedLog);

  return {
    title: `Incident: ${anomalyType.replace(/_/g,' ')} on ${svc}`,
    summary: `Kubernetes pod ${node.name} (role: ${role}) in namespace sock-shop experienced a ${anomalyType.replace(/_/g,' ')} fault. The pipeline ${resolved ? `resolved it in ${mttrSec}s at Stage ${stage}` : 'failed to fully recover after all escalation stages'}.`,
    rootCause: `Detected ${anomalyType.replace(/_/g,' ')} in a ${role} pod via metric threshold or Chaos Mesh fault injection.`,
    impact: `${svc} degraded for ~${mttrSec}s. ${role === 'database' ? 'Dependent services may have seen query timeouts.' : 'Upstream services may have experienced elevated latency.'}`,
    remediationAnalysis: `Pipeline applied targeted fix (Stage 1: ${timeline[1]?.action ?? 'targeted_fix'}) then verified recovery. ${resolved ? `Resolved at Stage ${stage}` : 'Max escalation reached without full recovery'}. Result: ${resolvedLog.result}.`,
    preventionRecommendations: recs,
    severity, riskScore, estimatedMTTR: `${mttrSec}s`,
    infraRemediation: {
      description: `Kubernetes config to prevent ${anomalyType.replace(/_/g,' ')} on ${role} pods (${svc})`,
      dockerCompose: yaml,
      shellCommands: role === 'database'
        ? [`kubectl rollout restart deployment/${svc} -n sock-shop`]
        : [`kubectl scale deployment/${svc} --replicas=2 -n sock-shop`],
    },
  };
}

// ─── METRICS POLLING LOOP ─────────────────────────────────────────────────────
async function metricsLoop() {
  let prevIds = '';
  setInterval(async () => {
    const discovered = await discoverContainers();
    const existing = {};
    nodes.forEach(n => existing[n.id] = n);

    nodes = discovered.map(d => {
      const ex = existing[d.id];
      if (!ex) return d;
      const status = activeIncidents[ex.id] ? ex.status : d.status;
      return {
        ...ex,
        name: d.name, fullId: d.fullId, image: d.image, labels: d.labels,
        shortName: d.shortName, cpuLimitNano: d.cpuLimitNano, memLimitBytes: d.memLimitBytes,
        status,
      };
    });

    const currentIds = nodes.map(n => n.id).sort().join(',');
    if (currentIds !== prevIds) {
      prevIds = currentIds;
      broadcastNodes('init', nodes);
      if (nodes.length > 0) console.log(`✓ Pods: ${nodes.map(n => n.shortName || n.name).join(', ')}`);
    }

    // Bulk metrics fetch
    await refreshMetricsCache();

    // Apply metrics to nodes (skip nodes currently being healed)
    nodes = nodes.map(n => {
      if (activeIncidents[n.id]) return n;
      if (n.status === 'stopped') return { ...n, cpu: 0, memory: 0 };

      if (!containerRunningSince[n.id]) containerRunningSince[n.id] = Date.now();

      const m = getFreshMetrics(n.name);
      if (!m) return { ...n, cpu: 0, memory: 0 }; // stale or missing = show 0

      const cpu    = Math.min(100, parseFloat(((m.cpuNano  / n.cpuLimitNano)  * 100).toFixed(1)));
      const memory = Math.min(100, parseFloat(((m.memBytes / n.memLimitBytes) * 100).toFixed(1)));
      return { ...n, cpu, memory, memoryUsed: m.memBytes, memoryLimit: n.memLimitBytes };
    });

    const now = Date.now();
    nodes.forEach(n => {
      const fe = nodeToFrontend(n);
      if (!metricsHistory[n.id]) metricsHistory[n.id] = [];
      metricsHistory[n.id].push({ ts: now, cpu: fe.cpu ?? 0, mem: fe.mem ?? 0, net_in: 0, net_out: 0, diskUsedPct: 0 });
      if (metricsHistory[n.id].length > METRICS_HISTORY_MAX) metricsHistory[n.id].shift();

      const isDown = n.status === 'failing' || n.status === 'healing' || n.status === 'stopped';
      if (isDown && !downtimeStart[n.id]) downtimeStart[n.id] = now;
      if (!isDown && downtimeStart[n.id]) {
        downtimeMs[n.id] = (downtimeMs[n.id] ?? 0) + (now - downtimeStart[n.id]);
        delete downtimeStart[n.id];
      }
    });

    detectAnomalies();
    if (nodes.length > 0) broadcastNodes('metrics', nodes);
  }, 1500);
}

// ─── API ROUTES ───────────────────────────────────────────────────────────────
app.get('/api/v1/containers', (req, res) => res.json(nodes));
app.get('/api/v1/reports', (req, res) => res.json(reports));
app.get('/api/v1/logs', (req, res) => res.json(incidentLogs));

app.post('/api/v1/nodes/reset', (req, res) => {
  const { nodeId } = req.body;
  if (nodeId) {
    const node = nodes.find(n => n.id === nodeId);
    if (!node) return res.status(404).json({ error: 'Pod not found' });
    delete activeIncidents[nodeId];
    delete cooldownUntil[nodeId];
    delete containerRunningSince[nodeId];
    nodes = nodes.map(n => n.id === nodeId ? { ...n, status: 'healthy', progress: 0, currentStep: '', _mockFault: null } : n);
    broadcastNodes('metrics', nodes);
    return res.json({ success: true, message: `Reset ${node.name} → healthy` });
  }
  let count = 0;
  nodes = nodes.map(n => {
    if (n.status === 'failing' || n.status === 'healing' || activeIncidents[n.id]) {
      delete activeIncidents[n.id];
      delete cooldownUntil[n.id];
      count++;
      return { ...n, status: 'healthy', progress: 0, currentStep: '', _mockFault: null };
    }
    return n;
  });
  broadcastNodes('metrics', nodes);
  res.json({ success: true, message: `Reset ${count} stuck node(s) → healthy` });
});

function expToAnomaly(experimentType) {
  if (['network-partition', 'network-latency', 'latency-injection', 'packet-loss'].includes(experimentType)) return 'network_degradation';
  if (experimentType === 'cpu-stress')              return 'cpu_exhaustion';
  if (experimentType === 'memory-leak')             return 'memory_pressure';
  if (experimentType === 'oom-killer')              return 'memory_pressure';
  if (experimentType === 'disk-fill')               return 'disk_pressure';
  if (['process-kill','container-kill'].includes(experimentType)) return 'container_crash';
  if (experimentType === 'dns-failure')             return 'dns_failure';
  return experimentType;
}

function performInject(nodeId, experimentId, opts = {}) {
  const canonicalId = canonicalExp(experimentId);
  const anomalyType = expToAnomaly(canonicalId);
  const nodeIdx = nodes.findIndex(n => n.id === nodeId);
  if (nodeIdx < 0) return { error: 'Pod not found' };
  if (activeIncidents[nodeId]) return { error: 'Already healing' };

  delete cooldownUntil[nodeId];
  delete lastHealedAt[nodeId];
  nodes[nodeIdx]._mockFault = anomalyType;
  setTimeout(() => { nodes = nodes.map(n => n.id === nodeId ? { ...n, _mockFault: null } : n); }, 35000);

  // Immediately spike displayed metrics so dashboard shows chaos visually
  // (Metrics Server has up to 15s lag; this ensures instant visual feedback)
  const CHAOS_SPIKE = {
    cpu_exhaustion:      { cpu: 90 },
    memory_pressure:     { memory: 88 },
    network_degradation: { cpu: 40 },
    disk_pressure:       { cpu: 35 },
    dns_failure:         { cpu: 22 },
    container_crash:     {},
  };
  const spike = CHAOS_SPIKE[anomalyType] ?? {};
  nodes[nodeIdx] = { ...nodes[nodeIdx], ...spike };

  const node = nodes[nodeIdx];
  const injectedAt = Date.now();
  chaosInjectedAt[nodeId] = injectedAt;
  const buildupMs = CHAOS_BUILDUP[anomalyType] ?? 8000;
  broadcastEvent('critical', `Chaos injected: ${experimentId} on ${node.shortName || node.name} (healing in ${buildupMs/1000}s)`, nodeId);
  broadcast({ type: 'toast', payload: { message: `⚡ ${experimentId} injected → ${node.shortName || node.name}` } });
  broadcastNodes('metrics', nodes); // push spike immediately

  injectChaos(node.fullId, canonicalId, { duration: opts.duration, intensity: opts.intensity }).catch(console.error);
  setTimeout(() => {
    const liveNode = nodes.find(n => n.id === nodeId) ?? node;
    triggerHealingPipeline(liveNode, anomalyType, injectedAt).catch(console.error);
  }, buildupMs);

  return { success: true, message: `${experimentId} on ${node.shortName || node.name}` };
}

app.post('/api/v1/chaos/inject', (req, res) => {
  const { nodeId, nodeIds, experimentType: rawExp, experimentId, duration, intensity } = req.body;
  const expId = canonicalExp(rawExp ?? experimentId);
  if (!expId) return res.status(400).json({ error: 'experimentType or experimentId required' });
  const targets = nodeIds ?? [nodeId];
  const results = [];
  for (const nid of targets) {
    if (!nid) continue;
    results.push({ nodeId: nid, ...performInject(nid, expId, { duration, intensity }) });
  }
  const ok = results.some(r => r.success);
  res.status(ok ? 200 : 409).json({ results });
});

app.get('/api/v1/session/summary', (req, res) => {
  const experiments = reports.filter(r => r.status === 'ready' && r.report);
  const passed = experiments.filter(r => !r.report.summary?.includes('failed'));
  const avgMttr = passed.length
    ? Math.round(passed.reduce((s, r) => s + parseInt(r.report.estimatedMTTR || '0'), 0) / passed.length)
    : 0;
  let score = 100;
  experiments.forEach(r => {
    if (r.report.summary?.includes('failed')) score -= 15;
    else {
      const mttr = parseInt(r.report.estimatedMTTR || '0');
      if (mttr > 30) score -= 3;
    }
  });
  score = Math.max(0, Math.min(100, score));
  res.json({
    sessionStart: SESSION_START, totalExperiments: experiments.length,
    passed: passed.length, failed: experiments.length - passed.length,
    avgMttrSec: avgMttr, resilienceScore: score,
    experiments: experiments.map(r => ({
      nodeName: r.nodeName, experimentType: r.experimentType,
      severity: r.report.severity, mttr: r.report.estimatedMTTR,
      result: r.report.summary?.includes('failed') ? 'failed' : 'healed',
      riskScore: r.report.riskScore, timestamp: r.timestamp,
    })),
  });
});

app.post('/api/v1/scheduler/start', (req, res) => {
  const { nodeId, experimentId, intervalSec = 300, duration, intensity } = req.body;
  if (!nodeId || !experimentId) return res.status(400).json({ error: 'nodeId + experimentId required' });
  const jobId = `sched-${Date.now()}`;
  const intervalId = setInterval(() => performInject(nodeId, experimentId, { duration, intensity }), intervalSec * 1000);
  schedulerJobs[jobId] = { intervalId, nodeId, experimentId, intervalSec, duration, intensity, createdAt: new Date().toISOString() };
  broadcast({ type: 'scheduler', payload: { jobs: getSchedulerState() } });
  res.json({ success: true, jobId });
});
app.post('/api/v1/scheduler/stop', (req, res) => {
  const { jobId } = req.body;
  if (jobId && schedulerJobs[jobId]) { clearInterval(schedulerJobs[jobId].intervalId); delete schedulerJobs[jobId]; }
  else { Object.keys(schedulerJobs).forEach(k => { clearInterval(schedulerJobs[k].intervalId); delete schedulerJobs[k]; }); }
  broadcast({ type: 'scheduler', payload: { jobs: getSchedulerState() } });
  res.json({ success: true });
});
app.get('/api/v1/scheduler', (req, res) => res.json({ jobs: getSchedulerState() }));
function getSchedulerState() {
  return Object.entries(schedulerJobs).map(([id, j]) => ({
    id, nodeId: j.nodeId, experimentId: j.experimentId, intervalSec: j.intervalSec, createdAt: j.createdAt,
  }));
}

app.get('/api/v1/topology', async (req, res) => {
  try {
    const svcRes = await k8sCoreApi.listNamespacedService({ namespace: NAMESPACE });
    const svcs = svcRes.items;
    const edges = [];

    for (const svc of svcs) {
      const sel = svc.spec.selector;
      if (!sel || Object.keys(sel).length === 0) continue;
      const targets = nodes.filter(n =>
        n.labels && Object.keys(sel).every(k => n.labels[k] === sel[k])
      );
      for (const t of targets) {
        edges.push({ from: svc.metadata.name, to: t.name, network: NAMESPACE });
      }
    }

    res.json({
      nodes: nodes.map(n => ({ id: n.id, name: n.shortName || n.name, status: n.status, image: n.image, networks: [NAMESPACE] })),
      edges,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/v1/metrics/history/:nodeId', (req, res) => {
  res.json({ nodeId: req.params.nodeId, data: metricsHistory[req.params.nodeId] ?? [] });
});

app.get('/api/v1/resilience', (req, res) => {
  const scores = {};
  nodes.forEach(n => {
    const results = resilienceResults[n.id] ?? {};
    let score = 0, tested = 0;
    Object.values(results).forEach(r => {
      tested++;
      score += r.passed ? (r.stage === 1 ? 15 : r.stage === 2 ? 10 : 5) : 2;
    });
    scores[n.id] = { name: n.shortName || n.name, score: Math.round((score / (8*15)) * 100), tested, total: 8, experiments: results };
  });
  res.json(scores);
});

app.post('/api/v1/playbook/run', async (req, res) => {
  const { name, steps } = req.body;
  if (!steps?.length) return res.status(400).json({ error: 'steps required' });
  broadcast({ type: 'toast', payload: { message: `📋 Playbook "${name ?? 'unnamed'}" started (${steps.length} steps)` } });
  res.json({ success: true, message: `Playbook started: ${steps.length} steps` });
  for (const step of steps) {
    if (step.type === 'inject') performInject(step.nodeId, step.experimentId, { duration: step.duration, intensity: step.intensity });
    else if (step.type === 'wait' || step.type === 'observe') await sleep((step.seconds ?? 5) * 1000);
  }
  broadcast({ type: 'toast', payload: { message: `📋 Playbook "${name ?? 'unnamed'}" completed` } });
});

app.get('/api/v1/slo', (req, res) => {
  const now = Date.now();
  const dur = now - SESSION_START;
  const slo = {};
  nodes.forEach(n => {
    let down = downtimeMs[n.id] ?? 0;
    if (downtimeStart[n.id]) down += (now - downtimeStart[n.id]);
    const uptime = dur > 0 ? ((dur - down) / dur) : 1;
    const target = 0.99;
    slo[n.id] = {
      name: n.shortName || n.name, target, current: parseFloat(uptime.toFixed(4)),
      errorBudget: parseFloat((Math.max(0, 1 - ((1 - uptime) / (1 - target)))).toFixed(3)),
      downtimeMs: Math.round(down), breached: uptime < target,
    };
  });
  res.json({ sessionStart: SESSION_START, sessionDurationMs: dur, slo });
});

// Catch-all: serve React app for any non-API route
app.get('*', (req, res) => {
  res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
});

// ─── WEBSOCKET ────────────────────────────────────────────────────────────────
wss.on('connection', ws => {
  ws.send(JSON.stringify({ type: 'init', payload: { nodes: nodes.map(nodeToFrontend) } }));
  ws.send(JSON.stringify({ type: 'reports', payload: { reports } }));
  ws.send(JSON.stringify({ type: 'history', payload: { logs: incidentLogs.slice(0, 50) } }));
  ws.send(JSON.stringify({ type: 'scheduler', payload: { jobs: getSchedulerState() } }));

  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'inject') {
        const { nodeId, nodeIds, experimentId, duration, intensity } = msg.payload ?? {};
        (nodeIds ?? [nodeId]).forEach(nid => { if (nid) performInject(nid, experimentId, { duration, intensity }); });
      } else if (msg.type === 'scheduler-start') {
        const { nodeId, experimentId, intervalSec = 300, duration, intensity } = msg.payload ?? {};
        if (!nodeId || !experimentId) return;
        const jobId = `sched-${Date.now()}`;
        schedulerJobs[jobId] = {
          intervalId: setInterval(() => performInject(nodeId, experimentId, { duration, intensity }), intervalSec * 1000),
          nodeId, experimentId, intervalSec, duration, intensity, createdAt: new Date().toISOString(),
        };
        broadcast({ type: 'scheduler', payload: { jobs: getSchedulerState() } });
      } else if (msg.type === 'scheduler-stop') {
        const { jobId } = msg.payload ?? {};
        if (jobId && schedulerJobs[jobId]) { clearInterval(schedulerJobs[jobId].intervalId); delete schedulerJobs[jobId]; }
        else { Object.keys(schedulerJobs).forEach(k => { clearInterval(schedulerJobs[k].intervalId); delete schedulerJobs[k]; }); }
        broadcast({ type: 'scheduler', payload: { jobs: getSchedulerState() } });
      }
    } catch (err) { console.error('WS error:', err.message); }
  });
});

// ─── START ────────────────────────────────────────────────────────────────────
server.listen(8080, async () => {
  console.log('Self-Healing Platform V4 (Kubernetes) → http://localhost:8080');
  // Start the metrics loop immediately — it handles connection errors gracefully
  metricsLoop();
  // Non-blocking connectivity check
  k8sCoreApi.listNamespacedPod({ namespace: NAMESPACE })
    .then(r => console.log(`✓ Kubernetes connected — ${r.items.length} pods in ${NAMESPACE}`))
    .catch(e => console.warn(`⚠ Initial K8s check failed (will retry in loop): ${e.message?.slice(0, 60)}`));
});
