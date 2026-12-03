/* eslint-env jest */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { runCli, appendNote } = require('../rn-template-canary/cli.cjs');

const FIXTURES = path.join(__dirname, 'fixtures', 'rn-template-canary');
const FIXTURE_FILES = {
  Podfile: 'ios/Podfile',
  'build.gradle': 'android/app/build.gradle',
  'App.tsx': 'App.tsx',
};

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeApp() {
  const dir = tmpDir('canary-app-');
  for (const [name, rel] of Object.entries(FIXTURE_FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, name), path.join(dir, rel));
  }
  return dir;
}

function sink() {
  const chunks = [];
  return { write: s => chunks.push(String(s)), text: () => chunks.join('') };
}

function makeDeps(overrides = {}) {
  return {
    exec: jest.fn(),
    fetchDistTags: jest.fn(() => ({ latest: '0.88.1', next: '0.89.0-rc.5' })),
    stdout: sink(),
    stderr: sink(),
    ...overrides,
  };
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');

describe('resolve-version', () => {
  test('prints the greater of next and latest', () => {
    const deps = makeDeps();
    expect(runCli(['resolve-version'], deps)).toBe(0);
    expect(deps.stdout.text()).toBe('0.89.0-rc.5\n');
  });

  test('--stable-only prints latest', () => {
    const deps = makeDeps();
    expect(runCli(['resolve-version', '--stable-only'], deps)).toBe(0);
    expect(deps.stdout.text()).toBe('0.88.1\n');
  });

  test('--override wins; an empty override means none', () => {
    const deps = makeDeps();
    expect(runCli(['resolve-version', '--override', '0.87.2'], deps)).toBe(0);
    expect(deps.stdout.text()).toBe('0.87.2\n');
    expect(deps.fetchDistTags).not.toHaveBeenCalled();

    const empty = makeDeps();
    expect(runCli(['resolve-version', '--override', ''], empty)).toBe(0);
    expect(empty.stdout.text()).toBe('0.89.0-rc.5\n');
    expect(empty.fetchDistTags).toHaveBeenCalled();
  });

  test('--override works when dist-tags cannot be fetched', () => {
    const deps = makeDeps({
      fetchDistTags: jest.fn(() => {
        throw new Error('npm view failed');
      }),
    });
    expect(runCli(['resolve-version', '--override', '0.87.2'], deps)).toBe(0);
    expect(deps.stdout.text()).toBe('0.87.2\n');
  });

  test('invalid dist-tags are a failure', () => {
    const deps = makeDeps({ fetchDistTags: jest.fn(() => ({ next: 'x' })) });
    expect(runCli(['resolve-version'], deps)).toBe(1);
    expect(deps.stderr.text()).toMatch(/latest/);
  });

  test('an invalid override is a failure, not a usage error', () => {
    const deps = makeDeps();
    expect(runCli(['resolve-version', '--override', 'latest'], deps)).toBe(1);
    expect(deps.stdout.text()).toBe('');
  });
});

describe('install-sdk', () => {
  const tgz = 'build/react-native-adapty.tgz';

  test('a prerelease RN adds --legacy-peer-deps and records a note', () => {
    const app = makeApp();
    const state = path.join(tmpDir('canary-state-'), 'nested');
    const deps = makeDeps();
    const code = runCli(
      [
        'install-sdk',
        app,
        '--sdk',
        tgz,
        '--rn-version',
        '0.89.0-rc.5',
        '--state-dir',
        state,
      ],
      deps,
    );
    expect(code).toBe(0);
    expect(deps.exec).toHaveBeenCalledTimes(1);
    expect(deps.exec).toHaveBeenCalledWith(
      'npm',
      ['install', path.resolve(tgz), '--legacy-peer-deps'],
      { cwd: app },
    );
    expect(read(state, 'notes.txt')).toContain('peer range excludes RC');
  });

  test('a stable RN installs plainly and writes no note', () => {
    const app = makeApp();
    const state = tmpDir('canary-state-');
    const deps = makeDeps();
    const code = runCli(
      [
        'install-sdk',
        app,
        '--sdk',
        tgz,
        '--rn-version',
        '0.88.1',
        '--state-dir',
        state,
      ],
      deps,
    );
    expect(code).toBe(0);
    expect(deps.exec).toHaveBeenCalledWith(
      'npm',
      ['install', path.resolve(tgz)],
      {
        cwd: app,
      },
    );
    expect(fs.existsSync(path.join(state, 'notes.txt'))).toBe(false);
  });

  test('a failed npm install returns 1', () => {
    const deps = makeDeps({
      exec: jest.fn(() => {
        throw new Error('npm exited with 1');
      }),
    });
    const code = runCli(
      [
        'install-sdk',
        makeApp(),
        '--sdk',
        tgz,
        '--rn-version',
        '0.88.1',
        '--state-dir',
        tmpDir('s-'),
      ],
      deps,
    );
    expect(code).toBe(1);
    expect(deps.stderr.text()).toContain('npm exited with 1');
  });

  test('a missing required flag is a usage error', () => {
    const deps = makeDeps();
    expect(
      runCli(
        ['install-sdk', makeApp(), '--sdk', tgz, '--state-dir', tmpDir('s-')],
        deps,
      ),
    ).toBe(2);
    expect(deps.exec).not.toHaveBeenCalled();
    expect(deps.stderr.text()).toMatch(/usage/i);
  });
});

describe('prepare', () => {
  test('pods-spm rewrites the Podfile and App.tsx', () => {
    const app = makeApp();
    const before = {
      podfile: read(app, 'ios/Podfile'),
      app: read(app, 'App.tsx'),
    };
    const deps = makeDeps();
    expect(
      runCli(
        ['prepare', app, '--mode', 'pods-spm', '--state-dir', tmpDir('s-')],
        deps,
      ),
    ).toBe(0);
    expect(read(app, 'ios/Podfile')).not.toBe(before.podfile);
    expect(read(app, 'ios/Podfile')).toContain(
      'use_frameworks! :linkage => :dynamic',
    );
    expect(read(app, 'App.tsx')).not.toBe(before.app);
    expect(read(app, 'App.tsx')).toContain('canaryAdaptyRefs');
  });

  test('--control leaves App.tsx byte-identical', () => {
    const app = makeApp();
    const before = fs.readFileSync(path.join(app, 'App.tsx'));
    const deps = makeDeps();
    expect(
      runCli(
        [
          'prepare',
          app,
          '--mode',
          'pods-spm',
          '--control',
          '--state-dir',
          tmpDir('s-'),
        ],
        deps,
      ),
    ).toBe(0);
    expect(fs.readFileSync(path.join(app, 'App.tsx')).equals(before)).toBe(
      true,
    );
    expect(read(app, 'ios/Podfile')).toContain(
      'use_frameworks! :linkage => :dynamic',
    );
  });

  test('spm --control has nothing to edit and succeeds', () => {
    const app = makeApp();
    const before = read(app, 'ios/Podfile');
    const state = path.join(tmpDir('s-'), 'new');
    expect(
      runCli(
        ['prepare', app, '--mode', 'spm', '--control', '--state-dir', state],
        makeDeps(),
      ),
    ).toBe(0);
    expect(read(app, 'ios/Podfile')).toBe(before);
    expect(fs.existsSync(state)).toBe(true);
  });

  test('a Podfile without the anchor is TEMPLATE DRIFT with exit 3', () => {
    const app = makeApp();
    const podfile = read(app, 'ios/Podfile').replace(
      'prepare_react_native_project!',
      '',
    );
    fs.writeFileSync(path.join(app, 'ios/Podfile'), podfile);
    const appBefore = read(app, 'App.tsx');
    const state = tmpDir('s-');
    const deps = makeDeps();
    expect(
      runCli(
        ['prepare', app, '--mode', 'pods-spm', '--state-dir', state],
        deps,
      ),
    ).toBe(3);
    expect(deps.stderr.text()).toMatch(/^TEMPLATE DRIFT:/);
    expect(read(state, 'drift')).toMatch(/^TEMPLATE DRIFT: ios\/Podfile/);
    // nothing is written when any edit drifts
    expect(read(app, 'ios/Podfile')).toBe(podfile);
    expect(read(app, 'App.tsx')).toBe(appBefore);
  });

  test.each([
    ['pods-spm', 'ios/Podfile'],
    ['android', 'android/app/build.gradle'],
    ['spm', 'App.tsx'],
  ])('%s: missing %s is TEMPLATE DRIFT with exit 3', (mode, rel) => {
    const app = makeApp();
    fs.rmSync(path.join(app, rel));
    const state = tmpDir('s-');
    const deps = makeDeps();
    expect(
      runCli(['prepare', app, '--mode', mode, '--state-dir', state], deps),
    ).toBe(3);
    expect(deps.stderr.text()).toMatch(/^TEMPLATE DRIFT:/);
    expect(read(state, 'drift')).toContain(`TEMPLATE DRIFT: ${rel}: `);
  });

  test('an unknown mode is a usage error', () => {
    const deps = makeDeps();
    expect(
      runCli(
        ['prepare', makeApp(), '--mode', 'bogus', '--state-dir', tmpDir('s-')],
        deps,
      ),
    ).toBe(2);
    expect(deps.stderr.text()).toMatch(/usage/i);
  });
});

describe('usage', () => {
  test.each([
    [[]],
    [['bogus']],
    [['prepare']],
    [['resolve-version', '--nope']],
  ])('%j returns 2', argv => {
    const deps = makeDeps();
    expect(runCli(argv, deps)).toBe(2);
    expect(deps.stderr.text()).toMatch(/usage/i);
  });
});

test('appendNote appends lines to notes.txt', () => {
  const state = tmpDir('s-');
  appendNote(state, 'one');
  appendNote(state, 'two');
  expect(read(state, 'notes.txt')).toBe('one\ntwo\n');
});
