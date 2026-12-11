'use strict';

const fs = require('fs');
const path = require('path');

// Workflow step ids, in execution order
const STAGES = [
  'setup',
  'scaffold',
  'install',
  'prepare',
  'typecheck',
  'native-deps',
  'build',
  'verify',
];

// `uses:` setup actions folded into `setup`, checked before the `setup` step itself
const SETUP_ACTIONS = ['setup-node', 'setup-xcode', 'setup-java'];
// Control skips the SDK download by design, so it folds into `setup` for adapty only
const ADAPTY_SETUP_ACTIONS = [...SETUP_ACTIONS, 'download-sdk'];

// Failures here say nothing about RN or the SDK
const SETUP_STAGES = ['setup', 'scaffold'];

const PAIR = ['control', 'adapty'];

// Summary rows in order. `label` tells apart rows of the same mode built
// another way; `variants` lists the jobs a row expects (no control → `—`);
// `jobTag` is the job name suffix when it differs from the label; `title`
// replaces the default `platform/mode (label)` target text.
const ROWS = [
  { platform: 'ios', mode: 'pods-spm', label: null, variants: PAIR },
  { platform: 'ios', mode: 'pods-spm', label: 'xcode-26', variants: PAIR },
  { platform: 'ios', mode: 'pods-spm', label: 'debug', variants: ['adapty'] },
  {
    platform: 'ios',
    mode: 'pods-spm',
    label: 'xcode-26-debug',
    jobTag: 'xcode-26, debug',
    variants: ['adapty'],
  },
  // Its control would be the pods control build: the same untouched template
  {
    platform: 'ios',
    mode: 'pods-spm-static',
    label: null,
    variants: ['adapty'],
  },
  { platform: 'ios', mode: 'pods', label: null, variants: PAIR },
  { platform: 'ios', mode: 'spm', label: null, variants: PAIR },
  { platform: 'ios', mode: 'spm', label: 'xcode-26', variants: PAIR },
  { platform: 'ios', mode: 'spm', label: 'debug', variants: PAIR },
  {
    platform: 'android',
    mode: 'default',
    label: 'release',
    title: 'android/release',
    variants: PAIR,
  },
  {
    platform: 'android',
    mode: 'default',
    label: 'debug',
    title: 'android/debug',
    variants: PAIR,
  },
  {
    platform: 'android',
    mode: 'default',
    label: 'debug-macos',
    jobTag: 'debug, macos',
    title: 'android/debug (macos)',
    variants: ['adapty'],
  },
];

const LABEL_RE = /^[a-z0-9-]+$/;

const RESULT_BY_OUTCOME = {
  failure: 'failed',
  cancelled: 'cancelled',
  skipped: 'skipped',
};

function requiredStages(platform, variant) {
  return STAGES.filter(
    s =>
      !(variant === 'control' && (s === 'install' || s === 'verify')) &&
      !(platform === 'android' && s === 'native-deps'),
  );
}

function outcomeOf(steps, id) {
  const step = steps[id];
  return step && typeof step.outcome === 'string' ? step.outcome : 'skipped';
}

function stageOutcome(steps, stage, variant) {
  if (stage === 'setup') {
    const ids = variant === 'adapty' ? ADAPTY_SETUP_ACTIONS : SETUP_ACTIONS;
    for (const id of ids) {
      if (id in steps && outcomeOf(steps, id) !== 'success') {
        return outcomeOf(steps, id);
      }
    }
  }
  return outcomeOf(steps, stage);
}

function buildReport({
  platform,
  mode,
  variant,
  label,
  steps,
  drift,
  notes,
  versions,
  runAttempt,
}) {
  const s = steps && typeof steps === 'object' ? steps : {};
  let stage = null;
  let outcome = 'success';
  for (const id of requiredStages(platform, variant)) {
    outcome = stageOutcome(s, id, variant);
    if (outcome !== 'success') {
      stage = id;
      break;
    }
  }
  let result = 'ok';
  if (drift) result = 'drift';
  else if (stage) result = RESULT_BY_OUTCOME[outcome] || 'failed';
  return {
    platform,
    mode,
    variant,
    // Omitted when unlabelled, so older reports read the same
    ...(label ? { label } : {}),
    result,
    stage,
    notes: notes || [],
    versions: versions || {},
    // Lets the summary drop reports of earlier attempts
    runAttempt: runAttempt ?? null,
  };
}

// Verdict shared by every row kind, or null; `entries` are [variant, cell]
function commonVerdict(entries) {
  const all = entries.map(([, c]) => c);
  if (all.some(c => c.result === 'drift')) return 'canary script outdated';
  if (
    all.some(
      c => c.missing || c.result === 'cancelled' || c.result === 'skipped',
    )
  ) {
    return 'canary did not run';
  }
  // Setup / scaffold failures cannot tell infrastructure from the RN template
  const early = entries.filter(
    ([, c]) => c.result === 'failed' && SETUP_STAGES.includes(c.stage),
  );
  if (early.length) {
    const where = early.map(([v, c]) => `${v}: ${c.stage}`).join(', ');
    return `setup failed at ${where} (infrastructure or RN template)`;
  }
  return null;
}

function verdict(control, adapty) {
  const common = commonVerdict([
    ['control', control],
    ['adapty', adapty],
  ]);
  if (common) return common;
  if (control.result === 'failed') {
    return 'RN / toolchain broken (Adapty result inconclusive)';
  }
  if (adapty.result === 'failed') {
    return `fails with Adapty at stage ${adapty.stage}`;
  }
  return 'green';
}

// Row without a control build: a failure cannot be blamed on RN or Adapty
function singleVerdict(adapty) {
  const common = commonVerdict([['adapty', adapty]]);
  if (common) return common;
  if (adapty.result === 'failed') {
    return `fails with Adapty at stage ${adapty.stage} (no control build)`;
  }
  return 'green';
}

// Keeps interpolated text inside a single table cell
function esc(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function jobName(platform, mode, variant, tag) {
  if (platform === 'android') {
    return tag ? `android (${variant}, ${tag})` : `android (${variant})`;
  }
  return tag
    ? `${platform} (${mode}, ${variant}, ${tag})`
    : `${platform} (${mode}, ${variant})`;
}

function labelOf(r) {
  return typeof r.label === 'string' && r.label ? r.label : null;
}

function cellText(cell) {
  if (!cell) return '—'; // variant the row does not expect
  if (cell.missing) {
    const step = cell.lastStep ? `, last step: ${cell.lastStep}` : '';
    return `no report (${cell.jobConclusion || 'not found'}${step})`;
  }
  if (cell.result === 'ok' || cell.result === 'drift') return cell.result;
  return `${cell.result} at ${cell.stage}`;
}

function toolsText(control, adapty) {
  const src = [adapty, control].find(
    c => c && !c.missing && Object.keys(c.versions || {}).length,
  );
  if (!src) return '';
  return Object.entries(src.versions)
    .map(([k, v]) => `${k}=${v}`)
    .join(' · ');
}

function notesText(control, adapty) {
  const notes = [control, adapty].flatMap(c =>
    !c || c.missing ? [] : c.notes,
  );
  return [...new Set(notes)].join('; ');
}

// Positive integer (number or digit string) attempt, or null; null never matches
function attemptOf(value) {
  let n = NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d+$/.test(value)) n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// Epoch ms of an ISO string, or NaN for anything else (never throws)
function timeOf(value) {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

// Picks a pair's newest report; it counts only if written during the job's
// latest execution, or (no job start time) if it is of this run attempt
function pickReport(candidates, job, currentAttempt) {
  const rank = r => attemptOf(r.runAttempt) ?? 0;
  const latest = candidates.reduce(
    (best, r) => (!best || rank(r) > rank(best) ? r : best),
    null,
  );
  const missing = jobConclusion => ({
    missing: true,
    jobConclusion,
    lastStep: (job && job.lastStep) || null,
  });
  const jobConclusion = (job && job.conclusion) || null;
  if (!latest) return missing(jobConclusion);
  const startedAt = job ? timeOf(job.started_at) : NaN;
  if (Number.isFinite(startedAt)) {
    const generatedAt = timeOf(latest.generatedAt);
    const fresh = Number.isFinite(generatedAt) && generatedAt >= startedAt;
    return fresh ? latest : missing(jobConclusion);
  }
  const current = attemptOf(currentAttempt);
  if (current !== null && attemptOf(latest.runAttempt) === current) {
    return latest;
  }
  return missing('job status unavailable');
}

function renderSummary({ reports, jobs, needs, versions, currentAttempt }) {
  const jobsByName = new Map();
  for (const job of jobs || []) {
    if (job && typeof job.name === 'string') jobsByName.set(job.name, job);
  }
  const cell = ({ platform, mode, label, jobTag = label }, variant) =>
    pickReport(
      reports.filter(
        r =>
          r.platform === platform &&
          r.mode === mode &&
          r.variant === variant &&
          labelOf(r) === label,
      ),
      jobsByName.get(jobName(platform, mode, variant, jobTag)),
      currentAttempt,
    );

  const lines = [
    '## Newest RN Compatibility',
    '',
    `React Native \`${esc(versions.rn)}\` · CLI \`${esc(versions.cli)}\``,
    '',
  ];
  const needEntries = Object.entries(needs || {});
  for (const [job, info] of needEntries) {
    lines.push(`- ${esc(job)}: ${esc((info && info.result) || 'unknown')}`);
  }
  if (needEntries.length) lines.push('');
  lines.push(
    '| target | tools | control | adapty | verdict | notes |',
    '| --- | --- | --- | --- | --- | --- |',
  );
  for (const r of ROWS) {
    const { platform, mode, label, variants } = r;
    const [control, adapty] = PAIR.map(v =>
      variants.includes(v) ? cell(r, v) : null,
    );
    const cols = [
      r.title ||
        (label ? `${platform}/${mode} (${label})` : `${platform}/${mode}`),
      toolsText(control, adapty),
      cellText(control),
      cellText(adapty),
      control ? verdict(control, adapty) : singleVerdict(adapty),
      notesText(control, adapty),
    ];
    lines.push(`| ${cols.map(esc).join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

// CLI helpers

function parseJson(text, fallback) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function readOptional(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function parseVersions(text) {
  const out = {};
  for (const line of (text || '').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function writeReport({
  out,
  platform,
  mode,
  variant,
  label,
  stateDir,
  env,
  now = () => new Date(),
}) {
  const steps = parseJson(env.STEPS_JSON, {});
  const drift = readOptional(path.join(stateDir, 'drift'));
  const notes = (readOptional(path.join(stateDir, 'notes.txt')) || '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const versions = parseVersions(
    readOptional(path.join(stateDir, 'versions.txt')),
  );
  const report = buildReport({
    platform,
    mode,
    variant,
    label,
    steps,
    drift: drift && drift.trim() ? drift : null,
    notes,
    versions,
    runAttempt: attemptOf(env.GITHUB_RUN_ATTEMPT),
  });
  // Lets the summary drop reports written before the job's latest execution
  report.generatedAt = now().toISOString();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

function isReport(r) {
  return (
    r &&
    typeof r === 'object' &&
    ['platform', 'mode', 'variant', 'result'].every(
      k => typeof r[k] === 'string',
    )
  );
}

// Reads every *.json under dir; returns unreadable files as warnings
function readReports(dir) {
  const reports = [];
  const warnings = [];
  const walk = d => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.json')) {
        const r = parseJson(fs.readFileSync(p, 'utf8'), null);
        if (isReport(r)) {
          reports.push({
            ...r,
            notes: Array.isArray(r.notes) ? r.notes : [],
            versions: r.versions || {},
          });
        } else warnings.push(`ignored ${p}: not a canary report`);
      }
    }
  };
  walk(dir);
  return { reports, warnings };
}

function summarize({ reportsDir, rnVersion, cliVersion, env }) {
  const { reports, warnings } = readReports(reportsDir);
  const jobsRaw = parseJson(env.JOBS_JSON, []);
  const jobs = Array.isArray(jobsRaw)
    ? jobsRaw
    : (jobsRaw && Array.isArray(jobsRaw.jobs) && jobsRaw.jobs) || [];
  const markdown = renderSummary({
    reports,
    jobs,
    needs: parseJson(env.NEEDS_JSON, {}) || {},
    versions: { rn: rnVersion, cli: cliVersion },
    currentAttempt: env.GITHUB_RUN_ATTEMPT,
  });
  return { markdown, warnings };
}

module.exports = {
  STAGES,
  LABEL_RE,
  requiredStages,
  buildReport,
  verdict,
  renderSummary,
  writeReport,
  summarize,
};
