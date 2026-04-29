import { useState, useEffect, useRef, useCallback } from 'react';
import './index.css';

/* ─── CONSTANTS ────────────────────────────────────────────────────────────── */
const WS_URL = (window.location.protocol === 'https:' ? 'wss://' : 'ws://') + window.location.host;
const MAX_PROTO = 200;
const MAX_EVENTS = 100;
const SPARKLINE_MAX = 20;

const EXPERIMENTS = [
  { id: 'cpu-stress',        icon: '🔥', label: 'CPU Stress',       color: '#ef4444', desc: 'Pegs CPU at 100% using stress-ng. Triggers throttling and OOM risk in constrained containers.' },
  { id: 'memory-leak',       icon: '🧠', label: 'Memory Leak',      color: '#f97316', desc: 'Allocates memory in a tight loop, simulating a runaway leak until OOM is triggered.' },
  { id: 'network-partition', icon: '🌐', label: 'Net Partition',     color: '#eab308', desc: 'Drops all inbound/outbound traffic using iptables rules, simulating a split-brain scenario.' },
  { id: 'disk-fill',         icon: '💾', label: 'Disk Fill',         color: '#a855f7', desc: 'Writes random data until 95% capacity, simulating storage exhaustion.' },
  { id: 'container-kill',    icon: '💀', label: 'Container Kill',    color: '#ec4899', desc: 'Sends SIGKILL to the main process, testing container restart policies end-to-end.' },
  { id: 'network-latency',   icon: '⏱',  label: 'Net Latency',       color: '#06b6d4', desc: 'Injects 500ms latency + 10% packet loss via tc netem. Surfaces timeout misconfigurations.' },
  { id: 'dns-failure',       icon: '🔍', label: 'DNS Failure',       color: '#3b82f6', desc: 'Corrupts /etc/resolv.conf so all DNS lookups fail, testing service-discovery resilience.' },
  { id: 'oom-killer',        icon: '☠️',  label: 'OOM Killer',        color: '#10b981', desc: 'Exhausts all available memory to trigger the Linux OOM killer on this container.' },
];

const SEV_CONFIG = {
  critical: { label: 'CRITICAL', color: '#ef4444', bg: 'rgba(239,68,68,.1)',   border: 'rgba(239,68,68,.3)'   },
  high:     { label: 'HIGH',     color: '#f97316', bg: 'rgba(249,115,22,.1)',  border: 'rgba(249,115,22,.3)'  },
  medium:   { label: 'MEDIUM',   color: '#eab308', bg: 'rgba(234,179,8,.1)',   border: 'rgba(234,179,8,.3)'   },
  low:      { label: 'LOW',      color: '#10b981', bg: 'rgba(16,185,129,.1)',  border: 'rgba(16,185,129,.3)'  },
};

/* ─── UTILITIES ────────────────────────────────────────────────────────────── */
function statusColor(s) {
  return s === 'healthy' ? '#10b981' : s === 'failing' ? '#ef4444' : '#3b82f6';
}

function metricColor(v) {
  return v > 80 ? '#ef4444' : v > 50 ? '#eab308' : '#10b981';
}

// Backend sends net in KB/s — show KB or MB adaptively
function formatNet(kbps) {
  if (!kbps || kbps === 0) return '0 KB/s';
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(2)} MB/s`;
  if (kbps >= 1)    return `${kbps.toFixed(1)} KB/s`;
  return `${kbps.toFixed(2)} KB/s`;
}
function netBarPct(kbps) { return Math.min(100, (kbps / 1024) * 100); } // 100% = 1 MB/s

function fmt(d) {
  return new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function downloadReport(report) {
  const r = report.report;
  const md = `# ${r.title}\n\n**Severity:** ${r.severity}\n**Risk Score:** ${r.riskScore}/10\n**MTTR:** ${r.estimatedMTTR}\n\n## Summary\n${r.summary}\n\n## Root Cause\n${r.rootCause}\n\n## Impact\n${r.impact}\n\n## Remediation\n${r.remediationAnalysis}\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
  a.download = `${report.experimentType}-${report.nodeName}-${Date.now()}.md`;
  a.click();
}

function downloadReportPDF(report) {
  const r = report.report;
  const html = `<!DOCTYPE html><html><head><title>${r.title}</title><style>
    body{font-family:sans-serif;max-width:860px;margin:40px auto;color:#111}
    h1{color:#1e40af}h2{color:#374151;border-bottom:1px solid #e5e7eb;padding-bottom:4px}
    pre{background:#f3f4f6;padding:12px;border-radius:6px;overflow-x:auto;font-size:0.85em}
    .kpi{display:flex;gap:32px;margin:16px 0}.kpi-item{text-align:center}
    .kpi-val{font-size:1.5em;font-weight:700;color:#1e40af}.kpi-lbl{font-size:0.8em;color:#6b7280}
    ul{padding-left:20px}li{margin:4px 0}
  </style></head><body>
    <h1>${r.title}</h1>
    <div class="kpi">
      <div class="kpi-item"><div class="kpi-val">${r.riskScore}/10</div><div class="kpi-lbl">Risk Score</div></div>
      <div class="kpi-item"><div class="kpi-val">${r.estimatedMTTR}</div><div class="kpi-lbl">MTTR</div></div>
      <div class="kpi-item"><div class="kpi-val">${r.severity?.toUpperCase()}</div><div class="kpi-lbl">Severity</div></div>
    </div>
    <h2>Summary</h2><p>${r.summary ?? '—'}</p>
    <h2>Root Cause</h2><p>${r.rootCause ?? '—'}</p>
    <h2>Impact</h2><p>${r.impact ?? '—'}</p>
    <h2>Remediation Analysis</h2><p>${r.remediationAnalysis ?? '—'}</p>
    ${r.preventionRecommendations?.length ? `<h2>Prevention</h2><ul>${r.preventionRecommendations.map(p => `<li>${p}</li>`).join('')}</ul>` : ''}
    ${r.infraRemediation?.dockerCompose ? `<h2>Infrastructure Remediation</h2><p>${r.infraRemediation.description}</p><pre>${r.infraRemediation.dockerCompose}</pre>` : ''}
  </body></html>`;
  const win = window.open('', '_blank');
  if (!win) return;
  win.document.write(html);
  win.document.close();
  win.focus();
  setTimeout(() => { win.print(); win.close(); }, 300);
}

function copyReport(report, setCopied) {
  const r = report.report;
  const md = `# ${r.title}\n\n**Severity:** ${r.severity}\n**Risk Score:** ${r.riskScore}/10\n**MTTR:** ${r.estimatedMTTR}\n\n## Summary\n${r.summary}\n`;
  navigator.clipboard.writeText(md).then(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  });
}

/* ─── SPARKLINE ────────────────────────────────────────────────────────────── */
function Sparkline({ data, width = 88, height = 26 }) {
  if (!data || data.length < 2) return null;
  const pts = data.map((v, i) => {
    const x = (i / (data.length - 1)) * width;
    const y = height - (Math.min(Math.max(v, 0), 100) / 100) * height;
    return [x, y];
  });
  const last = data[data.length - 1];
  const stroke = last > 80 ? '#ef4444' : last > 50 ? '#eab308' : '#10b981';
  const linePath = 'M ' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' L ');
  const areaPath = `M 0,${height} L ` + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' L ') + ` L ${width},${height} Z`;
  const gradId = `sg${stroke.replace('#', '')}`;
  return (
    <svg width={width} height={height} style={{ display: 'block', flexShrink: 0 }}>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.28" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path d={linePath} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r="2.5" fill={stroke} />
    </svg>
  );
}

/* ─── NODE CARD ────────────────────────────────────────────────────────────── */
function NodeCard({ node, selected, onClick }) {
  const accent = statusColor(node.status);
  const cardClass = ['node-card',
    selected        ? 'node-selected' : '',
    node.status === 'failing' ? 'node-failing' : '',
    node.status === 'healing' ? 'node-healing' : '',
  ].filter(Boolean).join(' ');

  const netOut = node.net_out ?? 0; // KB/s
  const netIn  = node.net_in  ?? 0; // KB/s
  const diskW  = node.diskWriteRate ?? 0; // MB/s

  const rows = [
    { lbl: 'CPU',   pct: node.cpu ?? 0,             label: `${(node.cpu  ?? 0).toFixed(1)}%`,   color: metricColor(node.cpu ?? 0)  },
    { lbl: 'MEM',   pct: node.mem ?? 0,             label: `${(node.mem  ?? 0).toFixed(1)}%`,   color: metricColor(node.mem ?? 0)  },
    { lbl: 'DISK',  pct: node.diskUsedPct ?? 0,     label: `${(node.diskUsedPct ?? 0).toFixed(0)}%`, color: metricColor(node.diskUsedPct ?? 0) },
    { lbl: 'DSK W', pct: Math.min(100, diskW * 50), label: `${diskW.toFixed(1)} MB/s`,           color: '#3b82f6' },
    { lbl: 'NET↑',  pct: netBarPct(netOut),          label: formatNet(netOut),                   color: '#06b6d4' },
    { lbl: 'NET↓',  pct: netBarPct(netIn),           label: formatNet(netIn),                    color: '#06b6d4' },
  ];

  return (
    <div className={cardClass} style={{ '--nc-accent': accent }} onClick={onClick}>
      <div className="node-top">
        <div>
          <div className="node-name">{node.name}</div>
          <div className="node-pills">
            <span className="pill-docker">docker</span>
            {node.ports?.map(p => <span key={p} className="pill-port">{p}</span>)}
          </div>
        </div>
        <div className="node-badges">
          {node.status === 'healing' && <span className="spin">⚙</span>}
          {node.heals > 0 && <span className="heals-badge" title="Heals">×{node.heals}</span>}
          {node.resilienceScore != null && <span className="res-badge" title="Resilience Score">🛡 {node.resilienceScore}</span>}
          <span className={`sbadge sb-${node.status}`}>{node.status}</span>
        </div>
      </div>

      <div className="node-metrics">
        {rows.map(({ lbl, pct, label, color }) => (
          <div className="metric-row" key={lbl}>
            <span className="metric-lbl">{lbl}</span>
            <div className="metric-track">
              <div className="metric-fill" style={{ width: pct > 0 ? `max(3px,${pct}%)` : '0', background: color }} />
            </div>
            <span className="metric-num" style={{ color }}>{label}</span>
          </div>
        ))}
      </div>

      <div className="sparkline-row" onClick={(e) => { e.stopPropagation(); onClick('expandChart'); }} style={{ cursor: 'pointer' }}>
        <span className="sparkline-lbl">CPU 20s ⤢</span>
        <Sparkline data={node.cpuHistory ?? []} />
      </div>

      {node.status === 'healing' && node.healProgress != null && (
        <div className="heal-progress">
          <div className="heal-bar-wrap">
            <div className="heal-bar" style={{ width: `${node.healProgress}%` }} />
          </div>
          <div className="heal-step-row">
            <span className="heal-step-txt">{node.healStep ?? 'Healing…'}</span>
            <span className="heal-pct">{node.healProgress}%</span>
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── CHAOS OVERLAY ─────────────────────────────────────────────────────────── */
function ChaosOverlay({ overlay, onClose }) {
  const [visible, setVisible] = useState([]);

  useEffect(() => {
    if (!overlay) return;
    setVisible([]);
    overlay.steps.forEach((_, i) => {
      setTimeout(() => setVisible(v => [...v, i]), i * 520);
    });
  }, [overlay]);

  if (!overlay) return null;

  const done = overlay.currentStep >= overlay.steps.length;
  const pct  = done ? 100 : Math.round((overlay.currentStep / overlay.steps.length) * 100);

  return (
    <div className="chaos-overlay" onClick={e => e.target === e.currentTarget && done && onClose()}>
      <div className="chaos-modal">
        <div className="cm-header">
          <div className="cm-title-row">
            <span className="cm-icon">{overlay.icon}</span>
            <div>
              <div className="cm-title">{overlay.label}</div>
              <div className="cm-sub">Target: <strong>{overlay.nodeName}</strong></div>
            </div>
          </div>
          {done && (
            <button className="cm-close" onClick={onClose}>✕ Close</button>
          )}
        </div>

        <div className="cm-steps">
          {overlay.steps.map((step, i) => {
            const isVis = visible.includes(i);
            const isDone = i < overlay.currentStep;
            const isRun  = i === overlay.currentStep && !done;
            const stepState = isDone ? 'done' : isRun ? 'running' : 'pending';
            return (
              <div key={i} className={`cm-step ${isVis ? 'visible' : ''}`}>
                <div className={`cm-step-icon step-${stepState}`}>
                  {stepState === 'done' ? '✓' : stepState === 'running' ? '⟳' : `${i + 1}`}
                </div>
                <div className="cm-step-body">
                  <div className="cm-step-label">{step.label}</div>
                  <div className="cm-step-detail">{step.detail}</div>
                </div>
                {step.timestamp && (
                  <div className="cm-step-time">{step.timestamp}</div>
                )}
              </div>
            );
          })}
        </div>

        <div className="cm-progress">
          <div className="cm-progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="cm-status-row">
          <span className={`cm-status-txt ${done ? 'cm-healed' : ''}`}>
            {done ? '✓ Healed successfully' : overlay.steps[overlay.currentStep]?.label ?? 'Initializing…'}
          </span>
          <span className="cm-status-pct">{pct}%</span>
        </div>
      </div>
    </div>
  );
}

/* ─── REPORT CARD ────────────────────────────────────────────────────────────── */
function ReportCard({ report }) {
  const [open, setOpen]     = useState(false);
  const [copied, setCopied] = useState(false);
  const sev  = SEV_CONFIG[report.report?.severity] || SEV_CONFIG.high;
  const time = fmt(report.timestamp);

  return (
    <div
      className="report-card"
      style={{ '--rc-accent': sev.color }}
    >
      <div
        className="report-head"
        onClick={() => report.status === 'ready' && setOpen(o => !o)}
      >
        <div className="report-head-left">
          {report.status === 'generating' ? (
            <span className="gen-badge"><span className="gen-spin"></span>AI Analyzing…</span>
          ) : (
            <span className="sev-badge" style={{ color: sev.color, background: sev.bg, borderColor: sev.border }}>
              {sev.label}
            </span>
          )}
          <div className="r-title-block">
            <div className="r-title">
              {report.status === 'generating'
                ? `Analyzing: ${report.experimentType.replace(/-/g, ' ')} on ${report.nodeName}`
                : (report.report?.title || report.experimentType)}
            </div>
            <div className="r-meta">{report.nodeName} · {time}</div>
          </div>
        </div>

        {report.status === 'ready' && report.report && (
          <div className="r-head-right">
            <div className="report-kpi-preview">
              <div className="rkpi-item">
                <span className="rkpi-val" style={{ color: sev.color }}>{report.report.riskScore}/10</span>
                <span className="rkpi-lbl">Risk</span>
              </div>
              <div className="rkpi-div"></div>
              <div className="rkpi-item">
                <span className="rkpi-val">{report.report.estimatedMTTR}</span>
                <span className="rkpi-lbl">MTTR</span>
              </div>
            </div>
            <div className="r-head-actions" onClick={e => e.stopPropagation()}>
              <button className="r-action-btn" title="Copy markdown" onClick={() => copyReport(report, setCopied)}>
                {copied ? '✓' : '⎘'}
              </button>
              <button className="r-action-btn" title="Download .md" onClick={() => downloadReport(report)}>
                ↓ MD
              </button>
              <button className="r-action-btn r-dl-btn" title="Download PDF" onClick={() => downloadReportPDF(report)}>
                ↓ PDF
              </button>
            </div>
            <span className={`r-chevron ${open ? 'open' : ''}`}>▼</span>
          </div>
        )}
      </div>

      <div className={`report-body-wrap ${open ? 'open' : ''}`}>
        {report.status === 'ready' && report.report && (
          <div className="report-body">
            <div className="r-kpis">
              <div className="r-kpi">
                <span className="r-kpi-val" style={{ color: sev.color }}>{report.report.riskScore}/10</span>
                <span className="r-kpi-lbl">Risk Score</span>
              </div>
              <div className="r-kpi">
                <span className="r-kpi-val">{report.report.estimatedMTTR}</span>
                <span className="r-kpi-lbl">MTTR</span>
              </div>
              <div className="r-kpi">
                <span className="r-kpi-val">{report.strategy?.split(' ')[0] || '—'}</span>
                <span className="r-kpi-lbl">Strategy</span>
              </div>
            </div>

            <ReportSection title="📋 Summary"             content={report.report.summary} />
            <ReportSection title="🔍 Root Cause"           content={report.report.rootCause} />
            <ReportSection title="💥 Impact"               content={report.report.impact} />
            <ReportSection title="🔧 Remediation Analysis" content={report.report.remediationAnalysis} />

            {report.report.timeline?.length > 0 && (
              <div className="r-section">
                <h4>⏱ Incident Timeline</h4>
                <div className="r-timeline">
                  {report.report.timeline.map((t, i) => (
                    <div key={i} className="r-tl-entry">
                      <span className="r-tl-time">{t.time}</span>
                      <span className="r-tl-dot"></span>
                      <span className="r-tl-ev">{t.event}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {report.report.remediationTaken?.length > 0 && (
              <div className="r-section">
                <h4>✅ Remediation Steps Taken</h4>
                <ul className="r-check-list">
                  {report.report.remediationTaken.map((s, i) => (
                    <li key={i}><span className="check-icon">✓</span>{s}</li>
                  ))}
                </ul>
              </div>
            )}

            {report.report.preventionRecommendations?.length > 0 && (
              <div className="r-section">
                <h4>🛡 Prevention Recommendations</h4>
                <ul className="r-arrow-list">
                  {report.report.preventionRecommendations.map((rec, i) => (
                    <li key={i}><span className="arrow-icon">→</span>{rec}</li>
                  ))}
                </ul>
              </div>
            )}

            {report.report.infraRemediation && (
              <div className="r-section r-infra-section">
                <h4>🏗 Infrastructure Remediation (Advisory Only)</h4>
                <p className="r-infra-desc">{report.report.infraRemediation.description}</p>
                {report.report.infraRemediation.dockerCompose && (
                  <pre className="r-yaml-block">{report.report.infraRemediation.dockerCompose}</pre>
                )}
                {report.report.infraRemediation.shellCommands?.length > 0 && (
                  <div className="r-shell-cmds">
                    {report.report.infraRemediation.shellCommands.map((cmd, i) => (
                      <code key={i} className="r-shell-line">$ {cmd}</code>
                    ))}
                  </div>
                )}
                <p className="r-infra-warn">⚠ Advisory only — do NOT auto-apply. Review before executing.</p>
              </div>
            )}

            <div className="r-footer">
              <span className="r-footer-lbl">🤖 Groq AI · llama-3.3-70b-versatile</span>
              <div className="r-footer-actions">
                <button className="r-action-btn" onClick={e => { e.stopPropagation(); copyReport(report, setCopied); }}>
                  {copied ? '✓ Copied' : '⎘ Copy'}
                </button>
                <button className="r-action-btn r-dl-btn" onClick={e => { e.stopPropagation(); downloadReport(report); }}>
                  ↓ Download
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ReportSection({ title, content }) {
  if (!content) return null;
  return (
    <div className="r-section">
      <h4>{title}</h4>
      <p>{content}</p>
    </div>
  );
}

/* ─── CHAOS LAB ──────────────────────────────────────────────────────────────── */
function ChaosLab({ nodes, selectedNode, setSelectedNode, onInject, injecting, schedulerJobs, onSchedulerStart, onSchedulerStop }) {
  const [expId, setExpId] = useState(EXPERIMENTS[0].id);
  const [duration, setDuration] = useState(30);
  const [intensity, setIntensity] = useState('high');
  const [multiTarget, setMultiTarget] = useState(false);
  const [checkedNodes, setCheckedNodes] = useState({});
  const [schedInterval, setSchedInterval] = useState(300);
  const exp = EXPERIMENTS.find(e => e.id === expId);

  const targetNodeIds = multiTarget
    ? Object.entries(checkedNodes).filter(([, v]) => v).map(([k]) => k)
    : selectedNode ? [selectedNode] : [];

  return (
    <div className="panel">
      <div className="chaos-lab-head">
        <h2>⚡ Chaos Lab</h2>
        <span className="ready-badge">V3</span>
      </div>

      {/* Target */}
      <div className="form-group">
        <label className="form-lbl">Target Container</label>
        <div className="target-row">
          <select
            value={selectedNode ?? ''}
            onChange={e => setSelectedNode(e.target.value)}
            disabled={multiTarget}
          >
            {nodes.length === 0 && <option value="">No pods</option>}
            {nodes.map(n => (
              <option key={n.id} value={n.id}>{n.shortName || n.name} ({n.status})</option>
            ))}
          </select>
          <label className="multi-check">
            <input 
              type="checkbox" 
              checked={multiTarget} 
              onChange={e => {
                const isChecked = e.target.checked;
                setMultiTarget(isChecked);
                if (isChecked) {
                  const allNodes = {};
                  nodes.forEach(n => allNodes[n.id] = true);
                  setCheckedNodes(allNodes);
                } else {
                  setCheckedNodes({});
                }
              }} 
            />
            <span>All</span>
          </label>
        </div>
        {multiTarget && (
          <div className="multi-nodes">
            {nodes.map(n => (
              <label key={n.id} className="node-checkbox">
                <input
                  type="checkbox"
                  checked={!!checkedNodes[n.id]}
                  onChange={e => setCheckedNodes(prev => ({ ...prev, [n.id]: e.target.checked }))}
                />
                <span>{n.shortName || n.name}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {/* Experiment type */}
      <div className="form-group">
        <div className="exp-label-row">
          <label className="form-lbl">Experiment Type</label>
        </div>
        <div className="exp-grid">
          {EXPERIMENTS.map(e => (
            <button
              key={e.id}
              className={`exp-chip ${expId === e.id ? 'exp-active' : ''}`}
              style={expId === e.id ? { borderColor: e.color, color: e.color, background: `${e.color}14` } : {}}
              onClick={() => setExpId(e.id)}
            >
              <span className="exp-icon">{e.icon}</span>
              {e.label}
            </button>
          ))}
        </div>
      </div>

      {/* Duration slider */}
      <div className="form-group">
        <label className="form-lbl">Duration: <strong>{duration}s</strong></label>
        <input
          type="range" min="10" max="120" step="5" value={duration}
          onChange={e => setDuration(Number(e.target.value))}
          className="chaos-slider"
        />
        <div className="slider-labels"><span>10s</span><span>120s</span></div>
      </div>

      {/* Intensity */}
      <div className="form-group">
        <label className="form-lbl">Intensity</label>
        <div className="intensity-row">
          {['low', 'medium', 'high'].map(v => (
            <button
              key={v}
              className={`intensity-btn ${intensity === v ? 'intensity-active' : ''}`}
              onClick={() => setIntensity(v)}
            >
              {v === 'low' ? '🟢' : v === 'medium' ? '🟡' : '🔴'} {v.charAt(0).toUpperCase() + v.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* Preview + inject */}
      {exp && (
        <div className="exp-preview">
          <div className="exp-desc-box">
            <span className="exp-desc-icon">{exp.icon}</span>
            <span className="exp-desc-txt">{exp.desc}</span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="inject-btn"
              style={!injecting && targetNodeIds.length > 0 ? {
                flex: 1,
                background: `linear-gradient(135deg, ${exp.color}, ${exp.color}bb)`,
                boxShadow: `0 4px 20px ${exp.color}40`,
              } : { flex: 1 }}
              disabled={injecting || targetNodeIds.length === 0}
              onClick={() => onInject(targetNodeIds, expId, { duration, intensity })}
            >
              {injecting ? (
                <><span className="btn-spinner"></span>Injecting…</>
              ) : (
                <>⚡ Inject {exp.label}{targetNodeIds.length > 1 ? ` (${targetNodeIds.length})` : ''}</>
              )}
            </button>
            <button
              className="inject-btn"
              style={{ flex: 0, padding: '0 12px', background: 'var(--card)', color: 'var(--text)', border: '1px solid var(--border)' }}
              title="Generate Chaos Mesh YAML"
              onClick={() => {
                const kind = expId.includes('network') || expId.includes('latency') || expId.includes('packet') ? 'NetworkChaos'
                  : expId.includes('cpu') || expId.includes('memory') || expId.includes('disk') ? 'StressChaos'
                  : expId.includes('dns') ? 'DNSChaos' : 'PodChaos';
                const targetPod = nodes.find(n => n.id === selectedNode)?.name || '';
                const yaml = `apiVersion: chaos-mesh.org/v1alpha1
kind: ${kind}
metadata:
  name: ${expId}-experiment
  namespace: sock-shop
spec:
  mode: one
  selector:
    pods:
      sock-shop:
        - ${targetPod || '<pod-name>'}
  duration: '${duration}s'
`;
                const a = document.createElement('a');
                a.href = URL.createObjectURL(new Blob([yaml], { type: 'text/yaml' }));
                a.download = `chaos-mesh-${expId}.yaml`;
                a.click();
              }}
            >
              ⎈
            </button>
          </div>
        </div>
      )}

      {/* Scheduler */}
      <div className="scheduler-section">
        <div className="form-lbl sched-head">🕐 Scheduler</div>
        <div className="sched-row">
          <label className="sched-lbl">Every</label>
          <input type="number" min="30" max="3600" step="30" value={schedInterval}
            onChange={e => setSchedInterval(Number(e.target.value))} className="sched-input" />
          <span className="sched-lbl">sec</span>
          <button className="sched-btn sched-start" disabled={targetNodeIds.length !== 1}
            onClick={() => onSchedulerStart(targetNodeIds[0], expId, schedInterval, { duration, intensity })}>
            ▶ Start
          </button>
          <button className="sched-btn sched-stop" onClick={() => onSchedulerStop()}>
            ■ Stop All
          </button>
        </div>
        {schedulerJobs.length > 0 && (
          <div className="sched-jobs">
            {schedulerJobs.map(j => (
              <div key={j.id} className="sched-job">
                <span className="sched-job-dot">●</span>
                <span>{j.experimentId} → {j.nodeId} every {j.intervalSec}s</span>
                <button className="sched-job-stop" onClick={() => onSchedulerStop(j.id)}>✕</button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Playbooks */}
      <div className="scheduler-section" style={{ marginTop: 24, borderTop: 'none', background: 'rgba(255,255,255,0.03)', padding: 12, borderRadius: 8 }}>
        <div className="form-lbl sched-head">📋 Chaos Playbooks</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <button className="sched-btn" onClick={() => {
            fetch('/api/v1/playbook/run', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: 'Cascading Failure',
                steps: [
                  { type: 'inject', nodeId: (nodes.find(n => n.shortName === 'front-end') || nodes[0])?.id, experimentId: 'cpu-stress', duration: 30, intensity: 'high' },
                  { type: 'wait', seconds: 15 },
                  { type: 'inject', nodeId: (nodes.find(n => n.shortName === 'orders') || nodes[1])?.id, experimentId: 'network-latency', duration: 45, intensity: 'medium' }
                ]
              })
            });
          }}>▶ Run: Cascading Failure</button>
          <button className="sched-btn" onClick={() => {
            fetch('/api/v1/playbook/run', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: 'Data Layer Outage',
                steps: [
                  { type: 'inject', nodeId: (nodes.find(n => n.shortName?.includes('db')) || nodes[nodes.length-1])?.id, experimentId: 'network-partition', duration: 60, intensity: 'high' }
                ]
              })
            });
          }}>▶ Run: Data Layer Outage</button>
        </div>
      </div>
    </div>
  );
}

/* ─── EVENT LOG ──────────────────────────────────────────────────────────────── */
function EventLog({ events, onClear }) {
  const listRef = useRef(null);
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [events.length]);

  return (
    <div>
      <div className="ev-header">
        <h2 style={{ fontSize: '0.88rem', fontWeight: 700 }}>📡 Event Log</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: '0.65rem', color: 'var(--muted)' }}>{events.length} events</span>
          <button className="clear-btn" onClick={onClear}>Clear</button>
        </div>
      </div>

      {events.length === 0 ? (
        <div className="empty">
          <div className="empty-icon">📭</div>
          <div className="empty-title">No events yet</div>
          <div className="empty-sub">Events will appear as containers report activity</div>
        </div>
      ) : (
        <ul className="ev-list" ref={listRef}>
          {events.map((ev, i) => (
            <li key={i} className="ev-item">
              <span className="ev-time">{fmt(ev.timestamp)}</span>
              <span className={`ev-dot dot-${ev.severity}`}></span>
              <span className={`ev-msg txt-${ev.severity}`}>{ev.message}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ─── PROTOCOL MONITOR ───────────────────────────────────────────────────────── */
function ProtocolMonitor({ log, connected }) {
  const logRef = useRef(null);
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = 0;
  }, [log.length]);

  const typeColors = {
    init:             { color: '#10b981', bg: 'rgba(16,185,129,.12)', border: 'rgba(16,185,129,.25)' },
    metrics:          { color: '#3b82f6', bg: 'rgba(59,130,246,.1)',  border: 'rgba(59,130,246,.2)'  },
    'healing-progress':{ color: '#a855f7', bg: 'rgba(168,85,247,.1)', border: 'rgba(168,85,247,.2)'  },
    healed:           { color: '#10b981', bg: 'rgba(16,185,129,.12)', border: 'rgba(16,185,129,.25)' },
    event:            { color: '#eab308', bg: 'rgba(234,179,8,.1)',   border: 'rgba(234,179,8,.2)'   },
    toast:            { color: '#06b6d4', bg: 'rgba(6,182,212,.1)',   border: 'rgba(6,182,212,.2)'   },
    report:           { color: '#ec4899', bg: 'rgba(236,72,153,.1)',  border: 'rgba(236,72,153,.2)'  },
  };

  return (
    <div className="proto-panel">
      <div className="proto-head">
        <span className="live-dot"></span>
        <span className="proto-live">LIVE</span>
        <span className="proto-ct">{log.length} messages</span>
      </div>
      {log.length === 0 ? (
        <div className="empty" style={{ padding: '32px 16px' }}>
          <div className="empty-icon">📡</div>
          <div className="empty-title">Awaiting WebSocket</div>
          <div className="empty-code">ws://localhost:8080</div>
        </div>
      ) : (
        <div className="proto-log" ref={logRef}>
          {log.map((entry, i) => {
            const tc = typeColors[entry.type] ?? { color: '#94a3b8', bg: 'rgba(148,163,184,.1)', border: 'rgba(148,163,184,.2)' };
            return (
              <div key={i} className="proto-entry">
                <span className="p-time">{fmt(entry.ts)}</span>
                <span className="p-badge" style={{ color: tc.color, background: tc.bg, borderColor: tc.border }}>
                  {entry.type.toUpperCase().slice(0, 7)}
                </span>
                <span className="p-detail">{entry.detail}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ─── HEADER ─────────────────────────────────────────────────────────────────── */
function AppHeader({ nodes, totalHeals, prevHeals, connected, onToggleWS }) {
  const [bump, setBump] = useState(false);
  useEffect(() => {
    if (totalHeals > prevHeals.current) {
      setBump(true);
      setTimeout(() => setBump(false), 450);
    }
    prevHeals.current = totalHeals;
  }, [totalHeals]);

  const healthy  = nodes.filter(n => n.status === 'healthy').length;
  const failing  = nodes.filter(n => n.status === 'failing').length;
  const healing  = nodes.filter(n => n.status === 'healing').length;
  const avgCpu   = nodes.length ? (nodes.reduce((s, n) => s + (n.cpu ?? 0), 0) / nodes.length).toFixed(1) : '—';

  return (
    <header className="app-header">
      <div className="header-brand">
        <div className="brand-logo">⚡</div>
        <div>
          <div className="brand-name">Chaos</div>
          <div className="brand-sub">SRE Mission Control</div>
        </div>
      </div>

      <div className="header-stats">
        <div className="hstat hs-green">
          <span className="hstat-val">{healthy}</span>
          <span className="hstat-sep">/</span>
          <span className="hstat-val">{nodes.length}</span>
          <span className="hstat-lbl">healthy</span>
        </div>
        {failing > 0 && (
          <div className="hstat hs-red hs-pulse">
            <span className="hstat-val">{failing}</span>
            <span className="hstat-lbl">failing</span>
          </div>
        )}
        {healing > 0 && (
          <div className="hstat hs-blue hs-pulse">
            <span className="hstat-val">{healing}</span>
            <span className="hstat-lbl">healing</span>
          </div>
        )}
        <div className="hstat hs-purple">
          <span className="hstat-val">{avgCpu}%</span>
          <span className="hstat-lbl">avg CPU</span>
        </div>
        <div className="hstat hs-pink">
          <span className={`hstat-val ${bump ? 'counter-bump' : ''}`}>{totalHeals}</span>
          <span className="hstat-lbl">heals today</span>
        </div>
      </div>

      <div className="header-right">
        <div className={`conn-pill ${connected ? 'conn-ok' : 'conn-off'}`}>
          <span className="conn-dot"></span>
          {connected ? 'Connected' : 'Offline'}
        </div>
        <button className="ws-btn" onClick={onToggleWS}>
          {connected ? 'Disconnect' : 'Connect'}
        </button>
      </div>
    </header>
  );
}

/* ─── SIMULATE HEALING LOCALLY ───────────────────────────────────────────────── */
function simulateHealingLocally(nodeId, experimentId, setNodes, setEvents, setProtoLog, setReports, setTotalHeals, setOverlay) {
  const exp = EXPERIMENTS.find(e => e.id === experimentId);
  const steps = [
    { label: 'Anomaly detected',       detail: `High ${experimentId.includes('cpu') ? 'CPU' : experimentId.includes('mem') ? 'memory' : 'resource'} usage detected` },
    { label: 'Diagnosis running',      detail: 'Scanning container metrics and logs…' },
    { label: 'Remediation selected',   detail: `Strategy: ${exp?.label ?? experimentId} mitigation` },
    { label: 'Applying fix',           detail: 'Executing remediation playbook…' },
    { label: 'Verifying health',       detail: 'Waiting for container to stabilise…' },
    { label: 'Incident closed',        detail: 'Container returned to healthy state' },
  ];

  const ts = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  setNodes(prev => prev.map(n =>
    n.id === nodeId ? { ...n, status: 'failing', cpu: 92, mem: 88 } : n
  ));

  setEvents(prev => [{ timestamp: Date.now(), severity: 'critical', message: `Chaos injected: ${exp?.label} on ${nodeId}` }, ...prev].slice(0, MAX_EVENTS));
  setProtoLog(prev => [{ type: 'event', ts: Date.now(), detail: `chaos:${experimentId} → ${nodeId}` }, ...prev].slice(0, MAX_PROTO));

  setOverlay({ icon: exp?.icon ?? '⚡', label: exp?.label ?? experimentId, nodeName: nodeId, steps: steps.map(s => ({ ...s, timestamp: null })), currentStep: 0 });

  steps.forEach((step, i) => {
    setTimeout(() => {
      setOverlay(ov => ov ? { ...ov, currentStep: i + 1, steps: ov.steps.map((s, si) => si === i ? { ...s, timestamp: ts() } : s) } : ov);
      setNodes(prev => prev.map(n =>
        n.id === nodeId ? { ...n, status: 'healing', healProgress: Math.round(((i + 1) / steps.length) * 100), healStep: step.label } : n
      ));
      setProtoLog(prev => [{ type: 'healing-progress', ts: Date.now(), detail: step.label }, ...prev].slice(0, MAX_PROTO));

      if (i === steps.length - 1) {
        setTimeout(() => {
          setNodes(prev => prev.map(n =>
            n.id === nodeId ? { ...n, status: 'healthy', cpu: 18, mem: 42, healProgress: null, healStep: null, heals: (n.heals || 0) + 1 } : n
          ));
          setTotalHeals(h => h + 1);
          setEvents(prev => [{ timestamp: Date.now(), severity: 'success', message: `Self-healed: ${exp?.label} on ${nodeId} resolved` }, ...prev].slice(0, MAX_EVENTS));
          setProtoLog(prev => [{ type: 'healed', ts: Date.now(), detail: `${nodeId} → healthy` }, ...prev].slice(0, MAX_PROTO));
          setReports(prev => [{
            id: Date.now(), timestamp: Date.now(), nodeName: nodeId, experimentType: experimentId,
            strategy: exp?.label, status: 'ready',
            report: {
              title: `${exp?.label ?? experimentId} Incident — ${nodeId}`,
              severity: 'high', riskScore: 7, estimatedMTTR: '2m 30s',
              summary: `A ${exp?.label} chaos experiment was injected into ${nodeId}. The self-healing system detected the anomaly and resolved it autonomously.`,
              rootCause: `Injected ${exp?.label} experiment caused degraded container performance beyond acceptable thresholds.`,
              impact: 'Container temporarily unavailable; downstream services may have experienced elevated latency.',
              remediationAnalysis: 'Automated remediation playbook executed successfully within SLO.',
              timeline: steps.map((s, si) => ({ time: `+${si * 30}s`, event: s.label })),
              remediationTaken: steps.map(s => s.label),
              preventionRecommendations: ['Add resource limits to container spec', 'Configure alerting at 70% threshold', 'Implement circuit breaker pattern'],
            },
          }, ...prev]);
        }, 600);
      }
    }, (i + 1) * 1400);
  });
}

/* ─── TOPOLOGY GRAPH ───────────────────────────────────────────────────────── */
function TopologyGraph({ data }) {
  if (!data?.nodes?.length) return <div className="empty">No topology data</div>;
  
  // Group by network
  const nets = {};
  data.nodes.forEach(n => {
    (n.networks || []).forEach(net => {
      if (!nets[net]) nets[net] = [];
      nets[net].push(n);
    });
  });

  return (
    <div className="topology-graph" style={{ padding: '20px' }}>
      <h3 style={{ marginBottom: 16 }}>Network Topology</h3>
      <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
        {Object.entries(nets).map(([netName, members]) => (
          <div key={netName} style={{ background: 'var(--card)', padding: 16, borderRadius: 8, border: '1px solid var(--border)', minWidth: 200 }}>
            <div style={{ fontSize: '0.8rem', color: 'var(--muted)', marginBottom: 8 }}>Network</div>
            <div style={{ fontWeight: 'bold', color: '#a5b4fc', marginBottom: 12 }}>{netName}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {members.map(m => (
                <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.75rem' }}>
                  <div style={{ width: 8, height: 8, borderRadius: '50%', background: statusColor(m.status) }}></div>
                  {m.name}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ─── SLO DASHBOARD ────────────────────────────────────────────────────────── */
function SLODashboard({ sloData }) {
  if (!sloData?.slo) return null;
  return (
    <div className="panel" style={{ marginTop: 16 }}>
      <div className="reports-bottom-head">
        <h2 style={{ fontSize: '0.9rem', fontWeight: 700 }}>📊 SLO Dashboard (99% Target)</h2>
        <span style={{ fontSize: '0.65rem', color: 'var(--muted)' }}>Uptime & Error Budgets</span>
      </div>
      <div style={{ display: 'flex', gap: 16, overflowX: 'auto', padding: '16px 24px' }}>
        {Object.values(sloData.slo).map(s => (
          <div key={s.name} style={{ background: 'var(--bg)', padding: 12, borderRadius: 6, border: `1px solid ${s.breached ? '#ef4444' : 'var(--border)'}`, minWidth: 160 }}>
            <div style={{ fontSize: '0.75rem', fontWeight: 600, marginBottom: 8 }}>{s.name}</div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: 'var(--muted)' }}>
              <span>Uptime:</span>
              <span style={{ color: s.breached ? '#ef4444' : '#10b981' }}>{(s.current * 100).toFixed(2)}%</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: 'var(--muted)', marginTop: 4 }}>
              <span>Err Budget:</span>
              <span>{(s.errorBudget * 100).toFixed(1)}%</span>
            </div>
            <div style={{ marginTop: 8, height: 4, background: 'rgba(255,255,255,0.1)', borderRadius: 2, overflow: 'hidden' }}>
              <div style={{ width: `${s.errorBudget * 100}%`, height: '100%', background: s.errorBudget > 0.5 ? '#10b981' : s.errorBudget > 0 ? '#eab308' : '#ef4444' }}></div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ─── EXPANDED CHART ───────────────────────────────────────────────────────── */
function ExpandedChart({ nodeId, onClose }) {
  const [history, setHistory] = useState([]);
  useEffect(() => {
    fetch(`/api/v1/metrics/history/${nodeId}`)
      .then(r => r.json())
      .then(d => setHistory(d.data || []))
      .catch(() => {});
  }, [nodeId]);

  return (
    <div className="overlay" onClick={onClose}>
      <div className="overlay-box" style={{ maxWidth: 800, width: '90%' }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3>Metrics History (10 min) - {nodeId}</h3>
          <button onClick={onClose} style={{ background: 'transparent', border: 'none', color: '#fca5a5', cursor: 'pointer', fontSize: '1.2rem' }}>✕</button>
        </div>
        {history.length === 0 ? <p>Loading...</p> : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 20, marginTop: 20 }}>
            <div>
              <div style={{ fontSize: '0.7rem', color: 'var(--muted)', marginBottom: 4 }}>CPU Usage (%)</div>
              <Sparkline data={history.map(h => h.cpu)} width={700} height={60} />
            </div>
            <div>
              <div style={{ fontSize: '0.7rem', color: 'var(--muted)', marginBottom: 4 }}>Memory Usage (%)</div>
              <Sparkline data={history.map(h => h.mem)} width={700} height={60} />
            </div>
            <div>
              <div style={{ fontSize: '0.7rem', color: 'var(--muted)', marginBottom: 4 }}>Network In (KB/s)</div>
              <Sparkline data={history.map(h => h.net_in)} width={700} height={60} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ─── APP ────────────────────────────────────────────────────────────────────── */
export default function App() {
  const [nodes,          setNodes]          = useState([]);
  const [selectedNode,   setSelectedNode]   = useState(null);
  const [events,         setEvents]         = useState([]);
  const [protoLog,       setProtoLog]       = useState([]);
  const [reports,        setReports]        = useState([]);
  const [toasts,         setToasts]         = useState([]);
  const [totalHeals,     setTotalHeals]     = useState(0);
  const [connected,      setConnected]      = useState(false);
  const [injecting,      setInjecting]      = useState(false);
  const [activeTab,      setActiveTab]      = useState('topology');
  const [overlay,        setOverlay]        = useState(null);
  const [schedulerJobs,  setSchedulerJobs]  = useState([]);
  const [resilienceScores, setResilienceScores] = useState({});
  const [sloData,        setSloData]        = useState(null);
  const [expandedChart,  setExpandedChart]  = useState(null);
  const [graphData,      setGraphData]      = useState({ nodes: [], edges: [] });

  const wsRef     = useRef(null);
  const prevHeals = useRef(0);

  /* Update node metrics, preserving healing state and carrying all known fields */
  const applyMetrics = useCallback(metrics => {
    setNodes(prev => prev.map(n => {
      const m = metrics[n.id];
      if (!m) return n;
      const cpu    = m.cpu    ?? n.cpu    ?? 0;
      const mem    = m.mem    ?? m.memory ?? n.mem ?? 0;
      const net_in  = m.net_in  ?? n.net_in  ?? 0;
      const net_out = m.net_out ?? n.net_out ?? 0;
      // Preserve healing UI fields — backend sends them via metrics too
      const status      = m.status      ?? n.status;
      const healProgress = m.healProgress != null ? m.healProgress : n.healProgress;
      const healStep     = m.healStep    ?? n.healStep;
      const history = [...(n.cpuHistory ?? []), cpu].slice(-SPARKLINE_MAX);
      return {
        ...n,
        cpu, mem, net_in, net_out,
        status, healProgress, healStep,
        memoryUsed:    m.memoryUsed    ?? n.memoryUsed    ?? 0,
        memoryLimit:   m.memoryLimit   ?? n.memoryLimit   ?? 0,
        heals:         m.heals         ?? n.heals         ?? 0,
        diskUsedPct:   m.diskUsedPct   ?? n.diskUsedPct   ?? 0,
        diskWriteRate: m.diskWriteRate ?? n.diskWriteRate ?? 0,
        diskReadRate:  m.diskReadRate  ?? n.diskReadRate  ?? 0,
        cpuHistory: history,
      };
    }));
  }, []);

  const connect = useCallback(() => {
    if (wsRef.current) wsRef.current.close();
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.onopen  = () => setConnected(true);
    ws.onclose = () => setConnected(false);
    ws.onerror = () => setConnected(false);

    ws.onmessage = ({ data }) => {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      const { type, payload } = msg;

      setProtoLog(prev => [{
        type, ts: Date.now(),
        detail: payload?.nodeName ?? payload?.id ?? JSON.stringify(payload).slice(0, 60),
      }, ...prev].slice(0, MAX_PROTO));

      switch (type) {
        case 'init': {
          const incoming = payload.nodes ?? [];
          setNodes(incoming.map(n => ({ ...n, cpuHistory: [n.cpu ?? 0] })));
          setSelectedNode(prev => prev ?? incoming[0]?.id ?? null);
          break;
        }
        case 'metrics':
          applyMetrics(payload.metrics ?? {});
          break;
        case 'healing-progress':
          setNodes(prev => prev.map(n =>
            n.id === payload.nodeId
              ? { ...n, status: 'healing', healProgress: payload.progress, healStep: payload.step }
              : n
          ));
          setOverlay(ov => ov ? { ...ov, currentStep: Math.round((payload.progress / 100) * (ov.steps?.length ?? 6)) } : ov);
          break;
        case 'healed':
          setNodes(prev => prev.map(n =>
            n.id === payload.nodeId
              ? { ...n, status: 'healthy', healProgress: null, healStep: null, heals: (n.heals || 0) + 1 }
              : n
          ));
          setTotalHeals(h => h + 1);
          setInjecting(false);
          setOverlay(ov => ov ? { ...ov, currentStep: ov.steps?.length ?? 6 } : ov);
          break;
        case 'healing-failed':
          setInjecting(false);
          setOverlay(null);
          break;
        case 'event':
          setEvents(prev => [{ ...payload, timestamp: payload.timestamp ?? Date.now() }, ...prev].slice(0, MAX_EVENTS));
          break;
        case 'toast': {
          const toastId = Date.now();
          setToasts(prev => [{ id: toastId, message: payload.message }, ...prev].slice(0, 5));
          setTimeout(() => setToasts(prev => prev.filter(t => t.id !== toastId)), 4600);
          break;
        }
        case 'report':
        case 'reports':
          if (type === 'reports') setReports(payload.reports ?? []);
          else setReports(prev => {
            const idx = prev.findIndex(r => r.id === payload.id);
            return idx >= 0 ? prev.map((r, i) => i === idx ? { ...r, ...payload } : r) : [payload, ...prev];
          });
          break;
        case 'incident-log':
          setEvents(prev => [{
            timestamp: Date.now(),
            severity: payload.stage === 'detect' ? 'critical'
                    : payload.result?.includes('failed') ? 'warning' : 'info',
            message: `[Stage ${payload.stage}] ${payload.action}: ${payload.result} (${payload.duration_ms}ms)`,
            nodeId: payload.container,
          }, ...prev].slice(0, MAX_EVENTS));
          break;
        case 'history':
          // Feature 4: Replay incident logs on reconnect
          if (payload.logs?.length) {
            setEvents(prev => {
              const newEvs = payload.logs.map(log => ({
                timestamp: log.timestamp ?? Date.now(),
                severity: log.stage === 'detect' ? 'critical' : log.result?.includes('failed') ? 'warning' : 'info',
                message: `[Stage ${log.stage}] ${log.action}: ${log.result}`,
                nodeId: log.container,
              }));
              return [...newEvs, ...prev].slice(0, MAX_EVENTS);
            });
          }
          break;
        case 'scheduler':
          setSchedulerJobs(payload.jobs ?? []);
          break;
        default: break;
      }
    };
  }, [applyMetrics]);

  const disconnect = useCallback(() => {
    wsRef.current?.close();
    wsRef.current = null;
    setConnected(false);
  }, []);

  useEffect(() => { connect(); return () => wsRef.current?.close(); }, []);

  const handleInject = useCallback((nodeIds, experimentId, opts = {}) => {
    if (!nodeIds?.length || injecting) return;
    setInjecting(true);
    const firstNode = nodes.find(n => n.id === nodeIds[0]);
    const exp  = EXPERIMENTS.find(e => e.id === experimentId);
    const nodeName = nodeIds.length > 1 ? `${nodeIds.length} containers` : (firstNode?.name ?? nodeIds[0]);
    if (connected && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'inject',
        payload: { nodeIds, experimentId, duration: opts.duration, intensity: opts.intensity },
      }));
      setOverlay({
        icon: exp?.icon ?? '⚡', label: exp?.label ?? experimentId, nodeName,
        steps: [
          { label: 'Anomaly detected',       detail: `Classifying ${exp?.label ?? experimentId} fault…` },
          { label: 'Stage 1 — Targeted fix',  detail: 'Killing injected processes / restoring config…' },
          { label: 'Stage 1 — Verify',        detail: 'Polling metrics to confirm fix worked…' },
          { label: 'Stage 2 — Soft recovery', detail: 'Restarting container gracefully…' },
          { label: 'Stage 2 — Verify',        detail: 'Waiting for container to stabilise…' },
          { label: 'Incident closed',         detail: 'Container returned to healthy state' },
        ].map(s => ({ ...s, timestamp: null })),
        currentStep: 0,
      });
    } else {
      simulateHealingLocally(nodeIds[0], experimentId, setNodes, setEvents, setProtoLog, setReports, setTotalHeals, setOverlay);
    }
    setTimeout(() => setInjecting(false), 60000);
  }, [connected, injecting, nodes]);

  // Feature 5: Scheduler controls via WS
  const handleSchedulerStart = useCallback((nodeId, experimentId, intervalSec, opts = {}) => {
    if (!connected || !wsRef.current) return;
    wsRef.current.send(JSON.stringify({
      type: 'scheduler-start',
      payload: { nodeId, experimentId, intervalSec, duration: opts.duration, intensity: opts.intensity },
    }));
  }, [connected]);

  const handleSchedulerStop = useCallback((jobId) => {
    if (!connected || !wsRef.current) return;
    wsRef.current.send(JSON.stringify({ type: 'scheduler-stop', payload: { jobId } }));
  }, [connected]);

  // Feature 3: Session summary download
  const downloadSessionSummary = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/session/summary');
      const data = await res.json();
      const lines = [
        `# Session Summary — ${new Date(data.sessionStart).toLocaleDateString()}`,
        `\n**Experiments:** ${data.totalExperiments}  |  **Passed:** ${data.passed}  |  **Failed:** ${data.failed}`,
        `**Avg MTTR:** ${data.avgMttrSec}s  |  **Resilience Score:** ${data.resilienceScore}/100\n`,
        `## Experiment Results\n`,
        ...data.experiments.map((e, i) =>
          `${i + 1}. ${e.nodeName} — ${e.experimentType} → ${e.result === 'healed' ? '✓' : '✗'} ${e.result} (${e.mttr})`
        ),
      ];
      const md = lines.join('\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
      a.download = `session-summary-${Date.now()}.md`;
      a.click();
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (!connected) return;
    const intv = setInterval(async () => {
      try {
        const [resRes, sloRes, graphRes] = await Promise.all([
          fetch('/api/v1/resilience').then(r => r.json()),
          fetch('/api/v1/slo').then(r => r.json()),
          fetch('/api/v1/topology').then(r => r.json())
        ]);
        setResilienceScores(resRes);
        setSloData(sloRes);
        setGraphData(graphRes);
      } catch (e) { /* ignore */ }
    }, 2000);
    return () => clearInterval(intv);
  }, [connected]);

  // Combine metrics to nodes
  const nodesWithStats = nodes.map(n => ({
    ...n,
    resilienceScore: resilienceScores[n.id]?.score
  }));

  /* Auto-select first node */
  useEffect(() => {
    if (!selectedNode && nodes.length > 0) setSelectedNode(nodes[0].id);
  }, [nodes, selectedNode]);

  const tabs = [
    { id: 'topology', label: '🖧 Topology',  count: nodes.length },
    { id: 'graph',    label: '🕸 Graph',     count: graphData.edges.length },
    { id: 'events',   label: '📡 Events',    badge: events.filter(e => e.severity === 'critical').length || null },
    { id: 'protocol', label: '🔌 Protocol',  count: protoLog.length },
  ];

  return (
    <div className="app-wrap">
      <AppHeader
        nodes={nodes}
        totalHeals={totalHeals}
        prevHeals={prevHeals}
        connected={connected}
        onToggleWS={connected ? disconnect : connect}
      />

      <div className="dashboard-grid">
        {/* ── Left column ── */}
        <div className="left-col">
          <div className="tab-bar">
            {tabs.map(t => (
              <button
                key={t.id}
                className={`tab ${activeTab === t.id ? 'tab-active' : ''}`}
                onClick={() => setActiveTab(t.id)}
              >
                {t.label}
                {t.count != null && <span className="tab-count">{t.count}</span>}
                {t.badge > 0 && <span className="tab-badge">{t.badge}</span>}
              </button>
            ))}
          </div>

          <div className="panel tab-panel">
            {activeTab === 'topology' && (
              nodesWithStats.length === 0 ? (
                <div className="empty">
                  <div className="empty-icon">🐳</div>
                  <div className="empty-title">No containers detected</div>
                  <div className="empty-sub">Start your Docker environment and connect to the WebSocket backend</div>
                  <div className="empty-code">docker compose up</div>
                </div>
              ) : (
                <div className="nodes-grid">
                  {nodesWithStats.map(n => (
                    <NodeCard
                      key={n.id}
                      node={n}
                      selected={selectedNode === n.id}
                      onClick={(action) => {
                        if (action === 'expandChart') setExpandedChart(n.id);
                        else setSelectedNode(n.id);
                      }}
                    />
                  ))}
                </div>
              )
            )}

            {activeTab === 'graph' && (
              <TopologyGraph data={graphData} />
            )}

            {activeTab === 'events' && (
              <EventLog events={events} onClear={() => setEvents([])} />
            )}

            {activeTab === 'protocol' && (
              <ProtocolMonitor log={protoLog} connected={connected} />
            )}
          </div>
          
          {/* Chaos overlay (shifted here) */}
          <ChaosOverlay overlay={overlay} onClose={() => setOverlay(null)} />
        </div>

        {/* ── Right column ── */}
        <div className="right-col">
          <ChaosLab
            nodes={nodes}
            selectedNode={selectedNode}
            setSelectedNode={setSelectedNode}
            onInject={handleInject}
            injecting={injecting}
            schedulerJobs={schedulerJobs}
            onSchedulerStart={handleSchedulerStart}
            onSchedulerStop={handleSchedulerStop}
          />
        </div>
      </div>

      {/* ── AI Reports — full-width bottom panel ── */}
      <div className="panel reports-bottom-panel">
        <div className="reports-bottom-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h2 style={{ fontSize: '0.9rem', fontWeight: 700 }}>🤖 AI Reports</h2>
            {reports.filter(r => r.status === 'generating').length > 0 && (
              <span className="gen-badge"><span className="gen-spin"></span>{reports.filter(r => r.status === 'generating').length} analyzing…</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: '0.65rem', color: 'var(--muted)' }}>{reports.length} reports</span>
            {reports.length > 0 && (
              <button className="session-btn" onClick={downloadSessionSummary}>📋 Session Summary</button>
            )}
          </div>
        </div>
        {reports.length === 0 ? (
          <div className="empty" style={{ padding: '32px 24px' }}>
            <div className="empty-icon">📄</div>
            <div className="empty-title">No reports yet</div>
            <div className="empty-sub">AI post-incident reports appear here after a chaos experiment completes</div>
          </div>
        ) : (
          <div className="reports-scroll">
            {reports.map(r => <ReportCard key={r.id} report={r} />)}
          </div>
        )}
      </div>

      {/* ── SLO Dashboard ── */}
      <SLODashboard sloData={sloData} />

      {/* Expanded Chart */}
      {expandedChart && <ExpandedChart nodeId={expandedChart} onClose={() => setExpandedChart(null)} />}

      {/* Toasts */}
      <div className="toast-container">
        {toasts.map(t => <div key={t.id} className="toast">{t.message}</div>)}
      </div>
    </div>
  );
}
