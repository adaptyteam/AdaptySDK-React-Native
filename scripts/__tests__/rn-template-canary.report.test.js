/* eslint-env jest */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  STAGES,
  requiredStages,
  buildReport,
  verdict,
  renderSummary,
} = require('../rn-template-canary/report.cjs');
const { runCli } = require('../rn-template-canary/cli.cjs');

const ok = { outcome: 'success', conclusion: 'success', outputs: {} };
const out = outcome => ({ outcome, conclusion: outcome, outputs: {} });

// Steps object as toJSON(steps) gives it; `overrides` replaces outcomes, `absent` drops ids
function steps(overrides = {}, absent = []) {
  const all = { 'setup-node': ok, 'setup-xcode': ok };
  for (const id of STAGES) all[id] = ok;
  for (const [id, outcome] of Object.entries(overrides)) all[id] = out(outcome);
  for (const id of absent) delete all[id];
  return all;
}

// Job start (T0) < report written (T1) < re-run start (T2) < fresh report (T3)
const T0 = '2026-12-03T09:00:00.000Z';
const T1 = '2026-12-03T10:00:00.000Z';
const T2 = '2026-12-03T11:00:00.000Z';
const T3 = '2026-12-03T11:30:00.000Z';
const shift = (iso, sec) =>
  new Date(Date.parse(iso) + sec * 1000).toISOString();

function report(overrides = {}) {
  return {
    platform: 'ios',
    mode: 'pods',
    variant: 'adapty',
    result: 'ok',
    stage: null,
    notes: [],
    versions: {},
    runAttempt: 1,
    generatedAt: T1,
    ...overrides,
  };
}

const IOS = { platform: 'ios', mode: 'pods-spm', variant: 'adapty' };
const build = (s, extra = {}) =>
  buildReport({
    ...IOS,
    steps: s,
    drift: null,
    notes: [],
    versions: {},
    runAttempt: 1,
    ...extra,
  });
const pick = r => ({ result: r.result, stage: r.stage });

describe('requiredStages', () => {
  test('android/control drops install, verify and native-deps', () => {
    expect(requiredStages('android', 'control')).toEqual([
      'setup',
      'scaffold',
      'prepare',
      'typecheck',
      'build',
    ]);
  });

  test('ios/adapty requires every stage', () => {
    expect(requiredStages('ios', 'adapty')).toEqual(STAGES);
  });
});

describe('buildReport', () => {
  test('build failure is reported at build', () => {
    const r = build(steps({ build: 'failure', verify: 'skipped' }));
    expect(pick(r)).toEqual({ result: 'failed', stage: 'build' });
  });

  test('all required stages succeeded → ok', () => {
    expect(pick(build(steps()))).toEqual({ result: 'ok', stage: null });
  });

  test('failed setup action counts as setup, not ok', () => {
    const later = Object.fromEntries(STAGES.map(id => [id, 'skipped']));
    const r = build(steps({ ...later, 'setup-xcode': 'failure' }));
    expect(pick(r)).toEqual({ result: 'failed', stage: 'setup' });
  });

  test('adapty: failed SDK download → failed at setup', () => {
    const later = Object.fromEntries(STAGES.map(id => [id, 'skipped']));
    const r = build(steps({ ...later, 'download-sdk': 'failure' }));
    expect(pick(r)).toEqual({ result: 'failed', stage: 'setup' });
  });

  test('control: skipped SDK download does not affect setup', () => {
    const r = build(
      steps({ 'download-sdk': 'skipped' }, ['install', 'verify']),
      {
        variant: 'control',
      },
    );
    expect(pick(r)).toEqual({ result: 'ok', stage: null });
  });

  test('everything skipped → skipped at setup', () => {
    const all = Object.fromEntries(
      ['setup-node', 'setup-xcode', ...STAGES].map(id => [id, 'skipped']),
    );
    expect(pick(build(steps(all)))).toEqual({
      result: 'skipped',
      stage: 'setup',
    });
  });

  test('cancelled build → cancelled at build', () => {
    const r = build(steps({ build: 'cancelled', verify: 'skipped' }));
    expect(pick(r)).toEqual({ result: 'cancelled', stage: 'build' });
  });

  test('drift wins over the failure outcome', () => {
    const r = build(steps({ prepare: 'failure' }), {
      drift: 'TEMPLATE DRIFT: anchor not found',
    });
    expect(pick(r)).toEqual({ result: 'drift', stage: 'prepare' });
  });

  test('android/control ignores stages it does not run', () => {
    const r = buildReport({
      platform: 'android',
      mode: 'default',
      variant: 'control',
      steps: steps({}, ['install', 'native-deps', 'verify', 'setup-xcode']),
      drift: null,
      notes: [],
      versions: {},
    });
    expect(pick(r)).toEqual({ result: 'ok', stage: null });
  });

  test('a required stage missing from steps counts as skipped', () => {
    expect(pick(build(steps({}, ['verify'])))).toEqual({
      result: 'skipped',
      stage: 'verify',
    });
  });

  test('empty steps → skipped at setup; keeps identity, notes, versions', () => {
    const r = build({}, { notes: ['n1'], versions: { node: '24.1.0' } });
    expect(r).toEqual({
      ...IOS,
      result: 'skipped',
      stage: 'setup',
      notes: ['n1'],
      versions: { node: '24.1.0' },
      runAttempt: 1,
    });
  });
});

describe('verdict', () => {
  const okR = report();
  const failed = stage => report({ result: 'failed', stage });
  const drift = report({ result: 'drift', stage: 'prepare' });
  const missing = { missing: true, jobConclusion: 'cancelled' };

  test.each([
    ['ok, ok', okR, okR, 'green'],
    ['ok, failed', okR, failed('build'), 'fails with Adapty at stage build'],
    ['ok, drift', okR, drift, 'canary script outdated'],
    ['drift, ok', drift, okR, 'canary script outdated'],
    [
      'failed, ok',
      failed('native-deps'),
      okR,
      'RN / toolchain broken (Adapty result inconclusive)',
    ],
    ['missing, ok', missing, okR, 'canary did not run'],
    ['ok, missing', okR, missing, 'canary did not run'],
    [
      'ok, cancelled',
      okR,
      report({ result: 'cancelled', stage: 'build' }),
      'canary did not run',
    ],
    [
      'skipped, ok',
      report({ result: 'skipped', stage: 'setup' }),
      okR,
      'canary did not run',
    ],
    ['drift, missing', drift, missing, 'canary script outdated'],
    [
      'ok, failed at setup',
      okR,
      failed('setup'),
      'setup failed at adapty: setup (infrastructure or RN template)',
    ],
    [
      'failed at setup, ok',
      failed('setup'),
      okR,
      'setup failed at control: setup (infrastructure or RN template)',
    ],
    [
      'failed at scaffold, failed at scaffold',
      failed('scaffold'),
      failed('scaffold'),
      'setup failed at control: scaffold, adapty: scaffold (infrastructure or RN template)',
    ],
    [
      'failed at build, ok',
      failed('build'),
      okR,
      'RN / toolchain broken (Adapty result inconclusive)',
    ],
    [
      'failed at prepare (no drift), ok',
      failed('prepare'),
      okR,
      'RN / toolchain broken (Adapty result inconclusive)',
    ],
    [
      'failed at build, failed at setup',
      failed('build'),
      failed('setup'),
      'setup failed at adapty: setup (infrastructure or RN template)',
    ],
    [
      'failed, failed',
      failed('build'),
      failed('build'),
      'RN / toolchain broken (Adapty result inconclusive)',
    ],
  ])('(%s)', (_name, control, adapty, expected) => {
    expect(verdict(control, adapty)).toBe(expected);
  });
});

describe('renderSummary', () => {
  // [platform, mode, label, row title]
  const PAIRS = [
    ['ios', 'pods-spm', null, 'ios/pods-spm'],
    ['ios', 'pods', null, 'ios/pods'],
    ['ios', 'spm', null, 'ios/spm'],
    ['android', 'default', 'release', 'android/release'],
  ];
  const allReports = () =>
    PAIRS.flatMap(([platform, mode, label]) =>
      ['control', 'adapty'].map(variant =>
        report({
          platform,
          mode,
          variant,
          ...(label ? { label } : {}),
          versions: { node: '24.1.0' },
        }),
      ),
    );
  const withoutAndroidControl = () =>
    allReports().filter(
      r => !(r.platform === 'android' && r.variant === 'control'),
    );
  const row = (md, target) =>
    md.split('\n').find(l => l.startsWith(`| ${target} |`));
  const cells = line => line.split(/(?<!\\)\|/).map(s => s.trim());
  const jobNameOf = (platform, mode, variant, label) =>
    platform === 'android'
      ? `android (${variant}, ${label})`
      : `${platform} (${mode}, ${variant})`;
  const allJobs = (attempt = 1) =>
    PAIRS.flatMap(([platform, mode, label]) =>
      ['control', 'adapty'].map(variant => ({
        name: jobNameOf(platform, mode, variant, label),
        conclusion: 'success',
        run_attempt: attempt,
        started_at: T0,
      })),
    );
  const base = {
    jobs: allJobs(),
    needs: { resolve: { result: 'success' }, pack: { result: 'success' } },
    versions: { rn: '0.89.0-rc.5', cli: '20.1.0' },
  };

  test('missing report shows the job conclusion', () => {
    const md = renderSummary({
      ...base,
      reports: withoutAndroidControl(),
      jobs: [
        { name: 'ios (pods, adapty)', conclusion: 'success', started_at: T0 },
        {
          name: 'android (adapty, release)',
          conclusion: 'success',
          started_at: T0,
        },
        {
          name: 'android (control, release)',
          conclusion: 'cancelled',
          started_at: T0,
        },
      ],
    });
    const c = cells(row(md, 'android/release'));
    expect(c[3]).toBe('no report (cancelled)');
    expect(c[4]).toBe('ok');
    expect(c[5]).toBe('canary did not run');
  });

  test('missing report with no matching job → not found', () => {
    const md = renderSummary({
      ...base,
      reports: withoutAndroidControl(),
      jobs: allJobs().filter(j => j.name !== 'android (control, release)'),
    });
    expect(row(md, 'android/release')).toContain('no report (not found)');
  });

  test('null job conclusion is treated as missing', () => {
    const md = renderSummary({
      ...base,
      reports: withoutAndroidControl(),
      jobs: [{ name: 'android (control, release)', conclusion: null }],
    });
    expect(row(md, 'android/release')).toContain('no report (not found)');
  });

  test('renders one row per pair with tools, cells and verdict', () => {
    const reports = allReports();
    reports[1] = report({
      ...reports[1],
      result: 'failed',
      stage: 'build',
      versions: { xcode: '26.1', node: '24.1.0' },
    });
    const md = renderSummary({ ...base, reports });
    expect(cells(row(md, 'ios/pods-spm'))).toEqual([
      '',
      'ios/pods-spm',
      'xcode=26.1 · node=24.1.0',
      'ok',
      'failed at build',
      'fails with Adapty at stage build',
      '',
      '',
    ]);
    for (const target of ['ios/pods', 'ios/spm', 'android/release']) {
      expect(cells(row(md, target))[5]).toBe('green');
    }
  });

  test('cells show drift, cancelled and skipped stages', () => {
    const reports = allReports();
    reports[2] = report({ ...reports[2], result: 'drift', stage: 'prepare' });
    reports[5] = report({ ...reports[5], result: 'cancelled', stage: 'build' });
    reports[6] = report({ ...reports[6], result: 'skipped', stage: 'setup' });
    const md = renderSummary({ ...base, reports });
    expect(cells(row(md, 'ios/pods'))[3]).toBe('drift');
    expect(cells(row(md, 'ios/spm'))[4]).toBe('cancelled at build');
    expect(cells(row(md, 'android/release'))[3]).toBe('skipped at setup');
  });

  test('notes of both variants are joined', () => {
    const reports = allReports();
    reports[0].notes = ['peer range excludes RC'];
    reports[1].notes = ['peer range excludes RC', 'other'];
    const md = renderSummary({ ...base, reports });
    expect(cells(row(md, 'ios/pods-spm'))[6]).toBe(
      'peer range excludes RC; other',
    );
  });

  test('pipes in interpolated text are escaped', () => {
    const reports = allReports();
    reports[0].notes = ['a | b'];
    const md = renderSummary({ ...base, reports });
    expect(row(md, 'ios/pods-spm')).toContain('a \\| b');
    expect(cells(row(md, 'ios/pods-spm'))).toHaveLength(8);
  });

  test('upstream job results and versions in the header', () => {
    const md = renderSummary({
      ...base,
      reports: allReports(),
      needs: { pack: { result: 'failure' } },
    });
    expect(md).toContain('pack: failure');
    expect(md).toContain('0.89.0-rc.5');
    expect(md).toContain('20.1.0');
  });

  test('a missing report shows the last started step of the job', () => {
    const jobs = allJobs().map(j =>
      j.name === 'ios (spm, adapty)'
        ? { ...j, conclusion: 'cancelled', lastStep: 'Build app' }
        : j,
    );
    const md = renderSummary({
      ...base,
      reports: allReports().filter(
        r => !(r.mode === 'spm' && r.variant === 'adapty'),
      ),
      jobs,
    });
    expect(cells(row(md, 'ios/spm'))[4]).toBe(
      'no report (cancelled, last step: Build app)',
    );
  });

  test('a report of the job attempt is used', () => {
    const md = renderSummary({ ...base, reports: allReports() });
    expect(cells(row(md, 'android/release'))[5]).toBe('green');
  });

  const androidAdapty = extra =>
    report({
      platform: 'android',
      mode: 'default',
      variant: 'adapty',
      label: 'release',
      ...extra,
    });
  const withAndroidAdapty = (...extra) => [
    ...allReports().filter(
      r => !(r.platform === 'android' && r.variant === 'adapty'),
    ),
    ...extra.map(androidAdapty),
  ];

  const rerun = extra =>
    allJobs().map(j =>
      j.name === 'android (adapty, release)'
        ? { ...j, run_attempt: 2, started_at: T2, ...extra }
        : j,
    );

  test('non-rerun job: an attempt-1 report is used under a later run attempt', () => {
    const md = renderSummary({
      ...base,
      reports: allReports(),
      jobs: allJobs(2),
      currentAttempt: 2,
    });
    for (const [, , , title] of PAIRS) {
      expect(cells(row(md, title))[5]).toBe('green');
    }
  });

  test('re-run cancelled with only a stale failed report → did not run', () => {
    const reports = withAndroidAdapty({ result: 'failed', stage: 'build' });
    const jobs = rerun({ conclusion: 'cancelled' });
    const md = renderSummary({ ...base, reports, jobs, currentAttempt: 2 });
    const c = cells(row(md, 'android/release'));
    expect(c[4]).toBe('no report (cancelled)');
    expect(c[5]).toBe('canary did not run');
  });

  test('re-run succeeded but only a stale ok report → did not run', () => {
    const reports = withAndroidAdapty({ result: 'ok' });
    const md = renderSummary({
      ...base,
      reports,
      jobs: rerun(),
      currentAttempt: 2,
    });
    const c = cells(row(md, 'android/release'));
    expect(c[4]).toBe('no report (success)');
    expect(c[5]).toBe('canary did not run');
  });

  test('re-run with a fresh report: the newest attempt is used', () => {
    const reports = withAndroidAdapty(
      { result: 'ok', runAttempt: 2, generatedAt: T3 },
      { result: 'failed', stage: 'build', runAttempt: 1 },
    );
    const md = renderSummary({
      ...base,
      reports,
      jobs: rerun(),
      currentAttempt: 2,
    });
    const c = cells(row(md, 'android/release'));
    expect(c[4]).toBe('ok');
    expect(c[5]).toBe('green');
  });

  test('a fresh failed report is used as is', () => {
    const reports = withAndroidAdapty({ result: 'failed', stage: 'build' });
    const jobs = allJobs().map(j =>
      j.name === 'android (adapty, release)'
        ? { ...j, conclusion: 'failure' }
        : j,
    );
    const md = renderSummary({ ...base, reports, jobs });
    expect(cells(row(md, 'android/release'))[5]).toBe(
      'fails with Adapty at stage build',
    );
  });

  test.each([
    ['1 s before', -1, 'no report (success)'],
    ['equal to', 0, 'ok'],
  ])('a report %s job start', (_n, sec, text) => {
    const reports = withAndroidAdapty({
      runAttempt: 2,
      generatedAt: shift(T2, sec),
    });
    const md = renderSummary({
      ...base,
      reports,
      jobs: rerun(),
      currentAttempt: 2,
    });
    expect(cells(row(md, 'android/release'))[4]).toBe(text);
  });

  test.each([
    ['an object', { toString: 0 }],
    ['a number', Date.parse(T3)],
    ['missing', undefined],
    ['not a date', 'nope'],
  ])('generatedAt as %s is not accepted and does not throw', (_n, value) => {
    const reports = withAndroidAdapty({ generatedAt: value });
    const md = renderSummary({ ...base, reports });
    expect(cells(row(md, 'android/release'))[4]).toBe('no report (success)');
    expect(cells(row(md, 'ios/pods'))[5]).toBe('green');
  });

  describe('job without a parseable started_at', () => {
    const noStart = allJobs().map(j => ({ ...j, started_at: 'nope' }));

    test.each([
      ['not a date', 'nope'],
      ['an object', { toString: 0 }],
      ['a number', Date.parse(T0)],
    ])('started_at %s: current attempt is used', (_n, startedAt) => {
      const md = renderSummary({
        ...base,
        reports: allReports(),
        jobs: allJobs().map(j => ({ ...j, started_at: startedAt })),
        currentAttempt: 1,
      });
      expect(cells(row(md, 'ios/pods'))[5]).toBe('green');
    });

    test('a report of an earlier attempt is not used', () => {
      const md = renderSummary({
        ...base,
        reports: allReports(),
        jobs: noStart,
        currentAttempt: 2,
      });
      expect(cells(row(md, 'ios/pods'))[3]).toBe(
        'no report (job status unavailable)',
      );
    });
  });

  describe('job status unavailable', () => {
    test('a report of the current attempt is used', () => {
      const md = renderSummary({
        ...base,
        reports: allReports(),
        jobs: [],
        currentAttempt: 1,
      });
      expect(cells(row(md, 'ios/pods'))[5]).toBe('green');
    });

    test('a report of an earlier attempt is not used', () => {
      const md = renderSummary({
        ...base,
        reports: allReports(),
        jobs: [],
        currentAttempt: 2,
      });
      const c = cells(row(md, 'ios/pods'));
      expect(c[3]).toBe('no report (job status unavailable)');
      expect(c[5]).toBe('canary did not run');
    });

    test.each([
      ['report attempt', null, 1],
      ['current attempt', 1, null],
      ['both attempts', null, null],
    ])('a null %s never matches', (_n, runAttempt, currentAttempt) => {
      const md = renderSummary({
        ...base,
        reports: allReports().map(r => ({ ...r, runAttempt })),
        jobs: [],
        currentAttempt,
      });
      expect(cells(row(md, 'ios/pods'))[3]).toBe(
        'no report (job status unavailable)',
      );
    });

    test.each([
      ['true', true, 1],
      ['[2]', [2], 2],
      ["'2a'", '2a', 2],
      ['0', 0, 0],
      ['1.5', 1.5, 1.5],
    ])('report attempt %s is invalid', (_n, runAttempt, currentAttempt) => {
      const md = renderSummary({
        ...base,
        reports: allReports().map(r => ({ ...r, runAttempt })),
        jobs: [],
        currentAttempt,
      });
      expect(cells(row(md, 'ios/pods'))[3]).toBe(
        'no report (job status unavailable)',
      );
    });

    test('a numeric string attempt is valid', () => {
      const md = renderSummary({
        ...base,
        reports: allReports().map(r => ({ ...r, runAttempt: '2' })),
        jobs: [],
        currentAttempt: '2',
      });
      expect(cells(row(md, 'ios/pods'))[5]).toBe('green');
    });

    test('an invalid attempt ranks below a valid one', () => {
      const reports = withAndroidAdapty(
        { result: 'failed', stage: 'build', runAttempt: 1 },
        { result: 'ok', runAttempt: [3] },
      );
      const md = renderSummary({
        ...base,
        reports,
        jobs: [],
        currentAttempt: 1,
      });
      expect(cells(row(md, 'android/release'))[4]).toBe('failed at build');
    });

    test('no report at all → not found', () => {
      const md = renderSummary({
        ...base,
        reports: [],
        jobs: [],
        currentAttempt: 1,
      });
      expect(cells(row(md, 'ios/pods'))[3]).toBe('no report (not found)');
    });
  });

  test('no reports at all still renders every pair', () => {
    const md = renderSummary({ ...base, reports: [] });
    for (const [, , , title] of PAIRS) {
      expect(cells(row(md, title))[5]).toBe('canary did not run');
    }
  });

  describe('labelled pair (xcode-26)', () => {
    const LABELLED = 'ios/pods-spm (xcode-26)';
    const labelled = (variant, extra = {}) =>
      report({ mode: 'pods-spm', variant, label: 'xcode-26', ...extra });
    const labelledJob = variant => ({
      name: `ios (pods-spm, ${variant}, xcode-26)`,
      conclusion: 'success',
      run_attempt: 1,
      started_at: T0,
    });
    const jobs = [...allJobs(), labelledJob('control'), labelledJob('adapty')];

    test('rows are pinned: pods-spm rows, pods, spm rows, android', () => {
      const md = renderSummary({ ...base, reports: [], jobs });
      const targets = md
        .split('\n')
        .filter(l => l.startsWith('| ') && !l.startsWith('| target'))
        .filter(l => !l.startsWith('| ---'))
        .map(l => cells(l)[1]);
      expect(targets).toEqual([
        'ios/pods-spm',
        LABELLED,
        'ios/pods-spm (debug)',
        'ios/pods-spm (xcode-26-debug)',
        'ios/pods-spm-static',
        'ios/pods',
        'ios/spm',
        'ios/spm (xcode-26)',
        'ios/spm (debug)',
        'android/release',
        'android/debug',
        'android/debug (macos)',
      ]);
    });

    test('a labelled report lands in its own row only', () => {
      const reports = [
        ...allReports(),
        labelled('control'),
        labelled('adapty', {
          result: 'failed',
          stage: 'build',
          versions: { xcode: '26.2' },
        }),
      ];
      const md = renderSummary({ ...base, reports, jobs });
      expect(cells(row(md, LABELLED))).toEqual([
        '',
        LABELLED,
        'xcode=26.2',
        'ok',
        'failed at build',
        'fails with Adapty at stage build',
        '',
        '',
      ]);
      const c = cells(row(md, 'ios/pods-spm'));
      expect(c[2]).toBe('node=24.1.0');
      expect(c[5]).toBe('green');
    });

    test('labelled reports never fill the unlabelled row', () => {
      const reports = [
        ...allReports().filter(r => r.mode !== 'pods-spm'),
        labelled('control'),
        labelled('adapty'),
      ];
      const md = renderSummary({ ...base, reports, jobs });
      expect(cells(row(md, 'ios/pods-spm'))[5]).toBe('canary did not run');
      expect(cells(row(md, LABELLED))[5]).toBe('green');
    });

    test('missing labelled control → its row did not run, unlabelled unaffected', () => {
      const reports = [...allReports(), labelled('adapty')];
      const md = renderSummary({ ...base, reports, jobs });
      const c = cells(row(md, LABELLED));
      expect(c[3]).toBe('no report (success)');
      expect(c[5]).toBe('canary did not run');
      expect(cells(row(md, 'ios/pods-spm'))[5]).toBe('green');
    });

    test('the labelled job is looked up by its labelled name', () => {
      const reports = [...allReports(), labelled('adapty')];
      const md = renderSummary({
        ...base,
        reports,
        jobs: jobs.map(j =>
          j.name === 'ios (pods-spm, control, xcode-26)'
            ? { ...j, conclusion: 'cancelled' }
            : j,
        ),
      });
      expect(cells(row(md, LABELLED))[3]).toBe('no report (cancelled)');
      expect(cells(row(md, 'ios/pods-spm'))[3]).toBe('ok');
    });

    test('re-run matching applies per labelled row', () => {
      const reports = [
        ...allReports(),
        labelled('control'),
        labelled('adapty', { result: 'failed', stage: 'build' }),
      ];
      const md = renderSummary({
        ...base,
        reports,
        jobs: jobs.map(j =>
          j.name === 'ios (pods-spm, adapty, xcode-26)'
            ? { ...j, run_attempt: 2, started_at: T2 }
            : j,
        ),
        currentAttempt: 2,
      });
      expect(cells(row(md, LABELLED))[4]).toBe('no report (success)');
      expect(cells(row(md, 'ios/pods-spm'))[5]).toBe('green');
    });
  });

  describe('single-variant row (pods-spm-static)', () => {
    const TITLE = 'ios/pods-spm-static';
    const job = {
      name: 'ios (pods-spm-static, adapty)',
      conclusion: 'success',
      run_attempt: 1,
      started_at: T0,
    };

    test('ok adapty report → green, control cell is a dash', () => {
      const md = renderSummary({
        ...base,
        reports: [
          ...allReports(),
          report({ mode: 'pods-spm-static', variant: 'adapty' }),
        ],
        jobs: [...allJobs(), job],
      });
      const c = cells(row(md, TITLE));
      expect(c[3]).toBe('—');
      expect(c[4]).toBe('ok');
      expect(c[5]).toBe('green');
    });

    test('its report never fills the pods or pods-spm rows', () => {
      const md = renderSummary({
        ...base,
        reports: [report({ mode: 'pods-spm-static', variant: 'adapty' })],
        jobs: [job],
      });
      for (const target of ['ios/pods', 'ios/pods-spm']) {
        const c = cells(row(md, target));
        expect(c[3]).toBe('no report (not found)');
        expect(c[4]).toBe('no report (not found)');
      }
      expect(cells(row(md, TITLE))[4]).toBe('ok');
    });

    test('the pods pair never fills it', () => {
      const md = renderSummary({ ...base, reports: allReports() });
      const c = cells(row(md, TITLE));
      expect(c[4]).toBe('no report (not found)');
      expect(c[5]).toBe('canary did not run');
    });
  });

  describe('single-variant row (debug)', () => {
    const DEBUG = 'ios/pods-spm (debug)';
    const debugReport = (extra = {}) =>
      report({ mode: 'pods-spm', variant: 'adapty', label: 'debug', ...extra });
    const debugJob = {
      name: 'ios (pods-spm, adapty, debug)',
      conclusion: 'success',
      run_attempt: 1,
      started_at: T0,
    };
    const jobs = [...allJobs(), debugJob];
    const debugRow = (reports, extra = {}) =>
      cells(row(renderSummary({ ...base, reports, jobs, ...extra }), DEBUG));

    test('ok adapty report → green, control cell is a dash', () => {
      const c = debugRow([
        ...allReports(),
        debugReport({ versions: { xcode: '27.0' }, notes: ['n1'] }),
      ]);
      expect(c).toEqual([
        '',
        DEBUG,
        'xcode=27.0',
        '—',
        'ok',
        'green',
        'n1',
        '',
      ]);
    });

    test.each([
      [{ result: 'drift' }, 'canary script outdated'],
      [{ result: 'cancelled', stage: 'build' }, 'canary did not run'],
      [{ result: 'skipped', stage: 'setup' }, 'canary did not run'],
      [
        { result: 'failed', stage: 'setup' },
        'setup failed at adapty: setup (infrastructure or RN template)',
      ],
      [
        { result: 'failed', stage: 'scaffold' },
        'setup failed at adapty: scaffold (infrastructure or RN template)',
      ],
      [
        { result: 'failed', stage: 'build' },
        'fails with Adapty at stage build (no control build)',
      ],
      [
        { result: 'failed', stage: 'verify' },
        'fails with Adapty at stage verify (no control build)',
      ],
    ])('%j → %s', (extra, expected) => {
      const c = debugRow([...allReports(), debugReport(extra)]);
      expect(c[3]).toBe('—');
      expect(c[5]).toBe(expected);
    });

    test('missing report, job cancelled → no report (cancelled), did not run', () => {
      const c = debugRow(allReports(), {
        jobs: jobs.map(j =>
          j.name === debugJob.name ? { ...j, conclusion: 'cancelled' } : j,
        ),
      });
      expect(c[3]).toBe('—');
      expect(c[4]).toBe('no report (cancelled)');
      expect(c[5]).toBe('canary did not run');
    });

    test('other pods-spm rows never fill the debug row', () => {
      const reports = [
        ...allReports(),
        report({ mode: 'pods-spm', variant: 'adapty', label: 'xcode-26' }),
        report({ mode: 'pods-spm', variant: 'control', label: 'xcode-26' }),
      ];
      const c = debugRow(reports, { jobs: allJobs() });
      expect(c[4]).toBe('no report (not found)');
      expect(c[5]).toBe('canary did not run');
    });

    test('the debug report never fills the other pods-spm rows', () => {
      const reports = [
        ...allReports().filter(r => r.mode !== 'pods-spm'),
        debugReport(),
      ];
      const md = renderSummary({ ...base, reports, jobs });
      for (const target of ['ios/pods-spm', 'ios/pods-spm (xcode-26)']) {
        const c = cells(row(md, target));
        expect(c[3]).toMatch(/^no report/);
        expect(c[4]).toMatch(/^no report/);
      }
      expect(cells(row(md, DEBUG))[5]).toBe('green');
    });

    test('a stray debug control report is ignored', () => {
      const c = debugRow([
        ...allReports(),
        debugReport(),
        debugReport({ variant: 'control', result: 'failed', stage: 'build' }),
      ]);
      expect(c[3]).toBe('—');
      expect(c[5]).toBe('green');
    });
  });

  describe('single-variant row (xcode-26-debug)', () => {
    const ROW = 'ios/pods-spm (xcode-26-debug)';
    const JOB = 'ios (pods-spm, adapty, xcode-26, debug)';
    const x26Debug = (extra = {}) =>
      report({
        mode: 'pods-spm',
        variant: 'adapty',
        label: 'xcode-26-debug',
        ...extra,
      });
    const job = {
      name: JOB,
      conclusion: 'success',
      run_attempt: 1,
      started_at: T0,
    };
    const jobs = [...allJobs(), job];
    const others = [
      'ios/pods-spm',
      'ios/pods-spm (xcode-26)',
      'ios/pods-spm (debug)',
    ];

    test('ok adapty report → green, control cell is a dash', () => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), x26Debug({ versions: { xcode: '26.6' } })],
        jobs,
      });
      expect(cells(row(md, ROW))).toEqual([
        '',
        ROW,
        'xcode=26.6',
        '—',
        'ok',
        'green',
        '',
        '',
      ]);
    });

    test('failure gets the single-variant verdict', () => {
      const md = renderSummary({
        ...base,
        reports: [
          ...allReports(),
          x26Debug({ result: 'failed', stage: 'build' }),
        ],
        jobs,
      });
      expect(cells(row(md, ROW))[5]).toBe(
        'fails with Adapty at stage build (no control build)',
      );
      expect(cells(row(md, 'ios/pods-spm'))[5]).toBe('green');
    });

    test('its report never fills the other pods-spm rows', () => {
      const reports = [
        ...allReports().filter(r => r.mode !== 'pods-spm'),
        x26Debug(),
      ];
      const md = renderSummary({ ...base, reports, jobs });
      for (const target of others) {
        expect(cells(row(md, target))[4]).toMatch(/^no report/);
      }
      expect(cells(row(md, ROW))[5]).toBe('green');
    });

    test('reports of the other pods-spm rows never fill it', () => {
      const reports = [
        ...allReports(),
        report({ mode: 'pods-spm', variant: 'adapty', label: 'xcode-26' }),
        report({ mode: 'pods-spm', variant: 'control', label: 'xcode-26' }),
        report({ mode: 'pods-spm', variant: 'adapty', label: 'debug' }),
      ];
      const md = renderSummary({ ...base, reports, jobs: allJobs() });
      const c = cells(row(md, ROW));
      expect(c[4]).toBe('no report (not found)');
      expect(c[5]).toBe('canary did not run');
    });

    test('the job is looked up by its name', () => {
      const md = renderSummary({
        ...base,
        reports: allReports(),
        jobs: [...allJobs(), { ...job, conclusion: 'cancelled' }],
      });
      const c = cells(row(md, ROW));
      expect(c[4]).toBe('no report (cancelled)');
      expect(c[5]).toBe('canary did not run');
      expect(cells(row(md, 'ios/pods-spm (debug)'))[4]).toBe(
        'no report (not found)',
      );
    });
  });

  describe('spm pairs (xcode-26, debug)', () => {
    const spm = (variant, label, extra = {}) =>
      report({ mode: 'spm', variant, ...(label ? { label } : {}), ...extra });
    const spmJob = (variant, label, extra = {}) => ({
      name: `ios (spm, ${variant}, ${label})`,
      conclusion: 'success',
      run_attempt: 1,
      started_at: T0,
      ...extra,
    });
    const LABELS = ['xcode-26', 'debug'];
    const jobs = [
      ...allJobs(),
      ...LABELS.flatMap(l => [spmJob('adapty', l), spmJob('control', l)]),
    ];
    const titleOf = label => (label ? `ios/spm (${label})` : 'ios/spm');

    test.each(LABELS)('%s: a full pair is green with both cells', label => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), spm('control', label), spm('adapty', label)],
        jobs,
      });
      const c = cells(row(md, titleOf(label)));
      expect(c.slice(3, 6)).toEqual(['ok', 'ok', 'green']);
    });

    test('debug: a failed control → RN / toolchain verdict', () => {
      const md = renderSummary({
        ...base,
        reports: [
          ...allReports(),
          spm('control', 'debug', { result: 'failed', stage: 'build' }),
          spm('adapty', 'debug', { result: 'failed', stage: 'build' }),
        ],
        jobs,
      });
      expect(cells(row(md, 'ios/spm (debug)'))[5]).toBe(
        'RN / toolchain broken (Adapty result inconclusive)',
      );
    });

    test('debug: only adapty failed → pair verdict without the no-control suffix', () => {
      const md = renderSummary({
        ...base,
        reports: [
          ...allReports(),
          spm('control', 'debug'),
          spm('adapty', 'debug', { result: 'failed', stage: 'verify' }),
        ],
        jobs,
      });
      expect(cells(row(md, 'ios/spm (debug)'))[5]).toBe(
        'fails with Adapty at stage verify',
      );
    });

    test('debug: a missing control → did not run, not single-variant', () => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), spm('adapty', 'debug')],
        jobs,
      });
      const c = cells(row(md, 'ios/spm (debug)'));
      expect(c[3]).toBe('no report (success)');
      expect(c[5]).toBe('canary did not run');
    });

    test.each([null, ...LABELS])(
      'reports labelled %s fill only their own spm row',
      label => {
        const reports = [
          ...allReports().filter(r => r.mode !== 'spm'),
          spm('control', label),
          spm('adapty', label),
        ];
        const md = renderSummary({ ...base, reports, jobs });
        for (const other of [null, ...LABELS]) {
          const c = cells(row(md, titleOf(other)));
          if (other === label) {
            expect(c[5]).toBe('green');
          } else {
            expect(c[3]).toMatch(/^no report/);
            expect(c[4]).toMatch(/^no report/);
          }
        }
      },
    );

    test.each(
      LABELS.flatMap(l => [
        ['adapty', l],
        ['control', l],
      ]),
    )('job ios (spm, %s, %s) is looked up by its name', (variant, label) => {
      const md = renderSummary({
        ...base,
        reports: allReports(),
        jobs: jobs.map(j =>
          j.name === `ios (spm, ${variant}, ${label})`
            ? { ...j, conclusion: 'cancelled' }
            : j,
        ),
      });
      const c = cells(row(md, titleOf(label)));
      expect(c[variant === 'control' ? 3 : 4]).toBe('no report (cancelled)');
      expect(c[variant === 'control' ? 4 : 3]).toBe('no report (success)');
      expect(cells(row(md, 'ios/spm'))[5]).toBe('green');
    });
  });

  describe('android debug on macOS', () => {
    const ROW = 'android/debug (macos)';
    const JOB = 'android (adapty, debug, macos)';
    const android = (label, extra = {}) =>
      report({
        platform: 'android',
        mode: 'default',
        variant: 'adapty',
        label,
        ...extra,
      });
    const job = (name, extra = {}) => ({
      name,
      conclusion: 'success',
      run_attempt: 1,
      started_at: T0,
      ...extra,
    });
    const jobs = [
      ...allJobs(),
      job('android (adapty, debug)'),
      job('android (control, debug)'),
      job(JOB),
    ];

    test('ok report → green, control cell is a dash', () => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), android('debug-macos')],
        jobs,
      });
      expect(cells(row(md, ROW)).slice(3, 6)).toEqual(['—', 'ok', 'green']);
    });

    test('failure gets the single-variant verdict', () => {
      const md = renderSummary({
        ...base,
        reports: [
          ...allReports(),
          android('debug'),
          android('debug', { variant: 'control' }),
          android('debug-macos', { result: 'failed', stage: 'build' }),
        ],
        jobs,
      });
      expect(cells(row(md, ROW))[5]).toBe(
        'fails with Adapty at stage build (no control build)',
      );
      expect(cells(row(md, 'android/debug'))[5]).toBe('green');
    });

    test('android/debug and android/debug (macos) never fill each other', () => {
      const onlyLinux = renderSummary({
        ...base,
        reports: [...allReports(), android('debug')],
        jobs,
      });
      expect(cells(row(onlyLinux, ROW))[4]).toBe('no report (success)');
      expect(cells(row(onlyLinux, ROW))[5]).toBe('canary did not run');
      const onlyMac = renderSummary({
        ...base,
        reports: [...allReports(), android('debug-macos')],
        jobs,
      });
      expect(cells(row(onlyMac, 'android/debug'))[4]).toBe(
        'no report (success)',
      );
      expect(cells(row(onlyMac, ROW))[5]).toBe('green');
    });

    test('the job is looked up by its name', () => {
      const md = renderSummary({
        ...base,
        reports: allReports(),
        jobs: [
          ...allJobs(),
          job('android (adapty, debug)'),
          job(JOB, { conclusion: 'cancelled' }),
        ],
      });
      expect(cells(row(md, ROW))[4]).toBe('no report (cancelled)');
      expect(cells(row(md, 'android/debug'))[4]).toBe('no report (success)');
    });
  });

  describe('android rows (release, debug)', () => {
    const android = (variant, label, extra = {}) =>
      report({
        platform: 'android',
        mode: 'default',
        variant,
        label,
        ...extra,
      });
    const job = (variant, label, extra = {}) => ({
      name: `android (${variant}, ${label})`,
      conclusion: 'success',
      run_attempt: 1,
      started_at: T0,
      ...extra,
    });
    const jobs = [
      ...allJobs(),
      job('adapty', 'debug'),
      job('control', 'debug'),
    ];
    const debugPair = (control = {}, adapty = {}) => [
      android('control', 'debug', control),
      android('adapty', 'debug', adapty),
    ];

    test('debug: an ok pair → green with both cells', () => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), ...debugPair()],
        jobs,
      });
      expect(cells(row(md, 'android/debug')).slice(3, 6)).toEqual([
        'ok',
        'ok',
        'green',
      ]);
    });

    test('debug: only adapty failed → pair verdict', () => {
      const md = renderSummary({
        ...base,
        reports: [
          ...allReports(),
          ...debugPair({}, { result: 'failed', stage: 'build' }),
        ],
        jobs,
      });
      expect(cells(row(md, 'android/debug'))[5]).toBe(
        'fails with Adapty at stage build',
      );
      expect(cells(row(md, 'android/release'))[5]).toBe('green');
    });

    test('debug: a failed control → RN / toolchain verdict', () => {
      const md = renderSummary({
        ...base,
        reports: [
          ...allReports(),
          ...debugPair({ result: 'failed', stage: 'build' }),
        ],
        jobs,
      });
      expect(cells(row(md, 'android/debug'))[5]).toBe(
        'RN / toolchain broken (Adapty result inconclusive)',
      );
    });

    test('debug: a missing control → did not run', () => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), android('adapty', 'debug')],
        jobs,
      });
      const c = cells(row(md, 'android/debug'));
      expect(c[3]).toBe('no report (success)');
      expect(c[5]).toBe('canary did not run');
    });

    test('debug: the control job is looked up as android (control, debug)', () => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), android('adapty', 'debug')],
        jobs: jobs.map(j =>
          j.name === 'android (control, debug)'
            ? { ...j, conclusion: 'cancelled' }
            : j,
        ),
      });
      expect(cells(row(md, 'android/debug'))[3]).toBe('no report (cancelled)');
      expect(cells(row(md, 'android/release'))[3]).toBe('ok');
    });

    test('debug reports never fill the macOS row', () => {
      const md = renderSummary({
        ...base,
        reports: [...allReports(), ...debugPair()],
        jobs,
      });
      const c = cells(row(md, 'android/debug (macos)'));
      expect(c[3]).toBe('—');
      expect(c[4]).toBe('no report (not found)');
    });

    test('release keeps the pair verdict', () => {
      const reports = allReports().map(r =>
        r.platform === 'android' && r.variant === 'control'
          ? { ...r, result: 'failed', stage: 'build' }
          : r,
      );
      const md = renderSummary({ ...base, reports, jobs });
      expect(cells(row(md, 'android/release'))[5]).toBe(
        'RN / toolchain broken (Adapty result inconclusive)',
      );
    });

    test('the debug reports never fill the release row', () => {
      const reports = [
        ...allReports().filter(r => r.platform !== 'android'),
        ...debugPair(),
      ];
      const md = renderSummary({ ...base, reports, jobs });
      const c = cells(row(md, 'android/release'));
      expect(c[3]).toMatch(/^no report/);
      expect(c[4]).toMatch(/^no report/);
      expect(cells(row(md, 'android/debug'))[5]).toBe('green');
    });

    test('release reports never fill the debug row', () => {
      const md = renderSummary({ ...base, reports: allReports(), jobs });
      const c = cells(row(md, 'android/debug'));
      expect(c[4]).toBe('no report (success)');
      expect(c[5]).toBe('canary did not run');
    });

    test('unlabelled android reports fill neither row', () => {
      const reports = [
        ...allReports().filter(r => r.platform !== 'android'),
        report({ platform: 'android', mode: 'default', variant: 'adapty' }),
        report({ platform: 'android', mode: 'default', variant: 'control' }),
      ];
      const md = renderSummary({ ...base, reports, jobs });
      expect(cells(row(md, 'android/release'))[5]).toBe('canary did not run');
      expect(cells(row(md, 'android/debug'))[5]).toBe('canary did not run');
    });

    test('jobs are looked up by their new names', () => {
      const md = renderSummary({
        ...base,
        reports: allReports().filter(r => r.platform !== 'android'),
        jobs: [
          ...allJobs().filter(j => !j.name.startsWith('android')),
          job('adapty', 'release', { conclusion: 'failure' }),
          job('control', 'release', { conclusion: 'cancelled' }),
          job('adapty', 'debug', { conclusion: 'skipped' }),
        ],
      });
      const rel = cells(row(md, 'android/release'));
      expect(rel[3]).toBe('no report (cancelled)');
      expect(rel[4]).toBe('no report (failure)');
      expect(cells(row(md, 'android/debug'))[4]).toBe('no report (skipped)');
    });
  });
});

describe('CLI', () => {
  function sink() {
    const chunks = [];
    return { write: s => chunks.push(String(s)), text: () => chunks.join('') };
  }
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'canary-report-'));
  const NOW = new Date(T1);
  const deps = env => ({ env, now: () => NOW, stdout: sink(), stderr: sink() });
  const REPORT_ARGS = (dir, stateDir) => [
    'report',
    '--out',
    path.join(dir, 'out', 'report.json'),
    '--platform',
    'ios',
    '--mode',
    'pods',
    '--variant',
    'adapty',
    '--state-dir',
    stateDir,
  ];
  const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));

  test('report reads STEPS_JSON and the state dir', () => {
    const dir = tmp();
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, 'drift'), 'TEMPLATE DRIFT: x\n');
    fs.writeFileSync(path.join(stateDir, 'notes.txt'), 'n1\n\nn2\n');
    fs.writeFileSync(
      path.join(stateDir, 'versions.txt'),
      'xcode=26.1\nnode=v24=1\n\n',
    );
    const d = deps({
      STEPS_JSON: JSON.stringify(steps({ prepare: 'failure' })),
      GITHUB_RUN_ATTEMPT: '2',
    });
    expect(runCli(REPORT_ARGS(dir, stateDir), d)).toBe(0);
    expect(readJson(path.join(dir, 'out', 'report.json'))).toEqual({
      platform: 'ios',
      mode: 'pods',
      variant: 'adapty',
      result: 'drift',
      stage: 'prepare',
      notes: ['n1', 'n2'],
      versions: { xcode: '26.1', node: 'v24=1' },
      runAttempt: 2,
      generatedAt: T1,
    });
  });

  test.each([
    ['unset', {}],
    ['invalid', { STEPS_JSON: '{nope' }],
  ])('report with %s STEPS_JSON and no files still writes JSON', (_n, env) => {
    const dir = tmp();
    expect(runCli(REPORT_ARGS(dir, path.join(dir, 'state')), deps(env))).toBe(
      0,
    );
    expect(readJson(path.join(dir, 'out', 'report.json'))).toMatchObject({
      result: 'skipped',
      stage: 'setup',
      notes: [],
      versions: {},
      runAttempt: null,
    });
  });

  test('report stores --label in the JSON', () => {
    const dir = tmp();
    const args = [
      ...REPORT_ARGS(dir, path.join(dir, 'state')),
      '--label',
      'xcode-26',
    ];
    expect(runCli(args, deps({}))).toBe(0);
    expect(readJson(path.join(dir, 'out', 'report.json')).label).toBe(
      'xcode-26',
    );
  });

  test('report without --label has no label', () => {
    const dir = tmp();
    expect(runCli(REPORT_ARGS(dir, path.join(dir, 'state')), deps({}))).toBe(0);
    expect(
      readJson(path.join(dir, 'out', 'report.json')).label,
    ).toBeUndefined();
  });

  test.each([['Xcode-26'], ['xcode 26'], ['xcode_26'], ['']])(
    'report rejects --label %p',
    label => {
      const dir = tmp();
      const d = deps({});
      const args = [
        ...REPORT_ARGS(dir, path.join(dir, 'state')),
        '--label',
        label,
      ];
      expect(runCli(args, d)).toBe(2);
      expect(d.stderr.text()).toContain('invalid --label');
      expect(fs.existsSync(path.join(dir, 'out', 'report.json'))).toBe(false);
    },
  );

  test('summarize puts a labelled report into the labelled row', () => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, 'r.json'),
      JSON.stringify(
        report({ mode: 'pods-spm', variant: 'control', label: 'xcode-26' }),
      ),
    );
    const d = deps({ GITHUB_RUN_ATTEMPT: '1' });
    const args = [
      'summarize',
      '--reports-dir',
      dir,
      '--rn-version',
      '0.89.0',
      '--cli-version',
      '20.1.0',
    ];
    expect(runCli(args, d)).toBe(0);
    const md = d.stdout.text();
    expect(md).toMatch(/\| ios\/pods-spm \(xcode-26\) \|[^\n]*\| ok \|/);
    expect(md).toMatch(/\| ios\/pods-spm \|[^\n]*\| no report \(/);
  });

  test('summarize puts a debug report into the debug row', () => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, 'r.json'),
      JSON.stringify(
        report({ mode: 'pods-spm', variant: 'adapty', label: 'debug' }),
      ),
    );
    const d = deps({ GITHUB_RUN_ATTEMPT: '1' });
    const args = [
      'summarize',
      '--reports-dir',
      dir,
      '--rn-version',
      '0.89.0',
      '--cli-version',
      '20.1.0',
    ];
    expect(runCli(args, d)).toBe(0);
    expect(d.stdout.text()).toMatch(
      /\| ios\/pods-spm \(debug\) \|[^\n]*\| — \| ok \| green \|/,
    );
  });

  test('report rejects an unknown variant', () => {
    const dir = tmp();
    const args = REPORT_ARGS(dir, path.join(dir, 'state'));
    args[args.indexOf('adapty')] = 'other';
    expect(runCli(args, deps({}))).toBe(2);
  });

  test('summarize reads reports recursively and the env', () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'a', 'b', 'r.json'),
      JSON.stringify(
        report({ platform: 'ios', mode: 'spm', variant: 'control' }),
      ),
    );
    fs.writeFileSync(path.join(dir, 'a', 'broken.json'), '{nope');
    const d = deps({
      NEEDS_JSON: JSON.stringify({ pack: { result: 'failure' } }),
      JOBS_JSON: JSON.stringify([
        { name: 'ios (spm, control)', conclusion: 'success', started_at: T0 },
        { name: 'ios (spm, adapty)', conclusion: 'skipped', started_at: T0 },
      ]),
    });
    const args = [
      'summarize',
      '--reports-dir',
      dir,
      '--rn-version',
      '0.89.0',
      '--cli-version',
      '20.1.0',
    ];
    expect(runCli(args, d)).toBe(0);
    const md = d.stdout.text();
    expect(md).toContain('pack: failure');
    expect(md).toMatch(/\| ios\/spm \|[^\n]*\| ok \| no report \(skipped\) \|/);
    expect(d.stderr.text()).toContain('broken.json');
  });

  test('summarize without job status matches GITHUB_RUN_ATTEMPT', () => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, 'r.json'),
      JSON.stringify(
        report({ platform: 'ios', mode: 'spm', variant: 'control' }),
      ),
    );
    const args = [
      'summarize',
      '--reports-dir',
      dir,
      '--rn-version',
      '0.89.0',
      '--cli-version',
      '20.1.0',
    ];
    const current = deps({ GITHUB_RUN_ATTEMPT: '1' });
    expect(runCli(args, current)).toBe(0);
    expect(current.stdout.text()).toMatch(/\| ios\/spm \|[^\n]*\| ok \|/);
    const later = deps({ GITHUB_RUN_ATTEMPT: '2' });
    expect(runCli(args, later)).toBe(0);
    expect(later.stdout.text()).toContain('no report (job status unavailable)');
  });

  test('summarize with a missing dir and no env prints the table', () => {
    const d = deps({});
    const args = [
      'summarize',
      '--reports-dir',
      path.join(tmp(), 'nope'),
      '--rn-version',
      '0.89.0',
      '--cli-version',
      '20.1.0',
    ];
    expect(runCli(args, d)).toBe(0);
    expect(d.stdout.text()).toContain('| android/release |');
    expect(d.stdout.text()).toContain('| android/debug |');
  });
});
