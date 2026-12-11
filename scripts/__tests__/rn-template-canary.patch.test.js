/* eslint-env jest */
'use strict';

const fs = require('fs');
const path = require('path');

const {
  MODES,
  TemplateDriftError,
  insertOnce,
  planEdits,
} = require('../rn-template-canary/patch.cjs');

const FIXTURES = path.join(__dirname, 'fixtures', 'rn-template-canary');
const read = name => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

const SOURCES = {
  'ios/Podfile': read('Podfile'),
  'android/app/build.gradle': read('build.gradle'),
  'App.tsx': read('App.tsx'),
};

const REQUIRE_PODS = `    "react-native/scripts/react_native_pods.rb",`;
const REQUIRE_ADAPTY = `    "react-native-adapty/ios/adapty_podfile.rb",`;
const ADAPTY_BLOCK = [
  `require Pod::Executable.execute_command('node', ['-p',`,
  `  'require.resolve(`,
  REQUIRE_ADAPTY,
  `    {paths: [process.argv[1]]},`,
  `  )', __dir__]).strip`,
].join('\n');
const APP_IMPORT = `import { adapty, AdaptyOnboardingView } from 'react-native-adapty';`;

function apply(mode, control, file, text = SOURCES[file]) {
  return planEdits(mode, { control })
    .filter(e => e.file === file)
    .reduce((acc, e) => e.edit(acc), text);
}

function count(text, needle) {
  return text.split(needle).length - 1;
}

function lines(text) {
  return text.split('\n');
}

test('fixtures come from the expected template', () => {
  expect(SOURCES['ios/Podfile']).toContain('prepare_react_native_project!');
  expect(SOURCES['android/app/build.gradle']).toContain(
    'def enableProguardInReleaseBuilds = false',
  );
  expect(SOURCES['App.tsx']).toContain('function App() {');
});

test('MODES lists every mode', () =>
  expect(MODES).toEqual([
    'pods-spm',
    'pods-spm-static',
    'pods',
    'spm',
    'android',
  ]));

describe('pods-spm', () => {
  test('adds dynamic frameworks right after prepare_react_native_project!', () => {
    const out = apply('pods-spm', false, 'ios/Podfile');
    expect(out).toContain(
      'prepare_react_native_project!\nuse_frameworks! :linkage => :dynamic\n',
    );
    expect(count(out, 'use_frameworks! :linkage => :dynamic')).toBe(1);
  });

  test('control output equals adapty output', () =>
    expect(apply('pods-spm', true, 'ios/Podfile')).toBe(
      apply('pods-spm', false, 'ios/Podfile'),
    ));
});

describe('pods-spm-static', () => {
  test('keeps the template Podfile, so pods stay static libraries', () => {
    for (const control of [false, true]) {
      expect(
        planEdits('pods-spm-static', { control }).filter(
          e => e.file === 'ios/Podfile',
        ),
      ).toEqual([]);
    }
  });

  test('adapty still references the SDK from App.tsx', () =>
    expect(count(apply('pods-spm-static', false, 'App.tsx'), APP_IMPORT)).toBe(
      1,
    ));
});

describe('pods', () => {
  test('inserts the adapty_podfile.rb require once, between the RN require and platform', () => {
    const out = apply('pods', false, 'ios/Podfile');
    expect(count(out, ADAPTY_BLOCK)).toBe(1);
    expect(count(out, 'adapty_podfile.rb')).toBe(1);
    const at = out.indexOf(ADAPTY_BLOCK);
    expect(out.indexOf(REQUIRE_PODS)).toBeLessThan(at);
    expect(at).toBeLessThan(out.indexOf('platform :ios'));
  });

  test('adapty_disable_spm! directly precedes use_native_modules!', () => {
    const ls = lines(apply('pods', false, 'ios/Podfile'));
    const i = ls.findIndex(l => l.trim() === 'config = use_native_modules!');
    expect(ls[i - 1]).toBe('  adapty_disable_spm!');
    expect(ls.filter(l => l.includes('adapty_disable_spm!'))).toHaveLength(1);
  });

  test('control has no Podfile edit', () =>
    expect(
      planEdits('pods', { control: true }).filter(
        e => e.file === 'ios/Podfile',
      ),
    ).toEqual([]));
});

describe('spm', () => {
  test('adapty touches only App.tsx', () =>
    expect(planEdits('spm', { control: false }).map(e => e.file)).toEqual([
      'App.tsx',
    ]));

  test('control has no edits', () =>
    expect(planEdits('spm', { control: true })).toEqual([]));
});

describe('android', () => {
  test.each([false, true])('enables R8 (control=%s)', control => {
    const out = apply('android', control, 'android/app/build.gradle');
    expect(out).toContain('def enableProguardInReleaseBuilds = true');
    expect(out).not.toContain('def enableProguardInReleaseBuilds = false');
  });
});

describe('App.tsx', () => {
  test.each(MODES)('adapty imports the SDK (%s)', mode => {
    const out = apply(mode, false, 'App.tsx');
    expect(count(out, APP_IMPORT)).toBe(1);
    expect(out).toContain(
      'export const canaryAdaptyRefs = [adapty, AdaptyOnboardingView];',
    );
    expect(out.indexOf('canaryAdaptyRefs')).toBeLessThan(
      out.indexOf('function App() {'),
    );
  });

  test.each(MODES)('control has no App.tsx edit (%s)', mode =>
    expect(
      planEdits(mode, { control: true }).filter(e => e.file === 'App.tsx'),
    ).toEqual([]),
  );
});

describe('marker text elsewhere does not skip an edit', () => {
  test('App.tsx comment mentioning canaryAdaptyRefs', () => {
    const app = `// canaryAdaptyRefs\n${SOURCES['App.tsx']}`;
    const out = apply('spm', false, 'App.tsx', app);
    expect(count(out, APP_IMPORT)).toBe(1);
  });

  test('Podfile comment with the dynamic frameworks line', () => {
    const podfile = `# use_frameworks! :linkage => :dynamic\n${SOURCES['ios/Podfile']}`;
    const out = apply('pods-spm', false, 'ios/Podfile', podfile);
    expect(out).toContain(
      'prepare_react_native_project!\nuse_frameworks! :linkage => :dynamic\n',
    );
  });

  test('Podfile comments mentioning the pods-mode markers', () => {
    const podfile = `# adapty_podfile.rb adapty_disable_spm!\n${SOURCES['ios/Podfile']}`;
    const out = apply('pods', false, 'ios/Podfile', podfile);
    expect(count(out, ADAPTY_BLOCK)).toBe(1);
    const ls = lines(out);
    const i = ls.findIndex(l => l.trim() === 'config = use_native_modules!');
    expect(ls[i - 1]).toBe('  adapty_disable_spm!');
  });

  test('build.gradle comment with the replacement line', () => {
    const gradle = `// def enableProguardInReleaseBuilds = true\n${SOURCES['android/app/build.gradle']}`;
    const out = apply('android', false, 'android/app/build.gradle', gradle);
    expect(out).not.toContain('def enableProguardInReleaseBuilds = false');
  });
});

describe('idempotency', () => {
  const cases = MODES.flatMap(mode => [
    [mode, false],
    [mode, true],
  ]);
  test.each(cases)(
    '%s (control=%s) applied twice equals once',
    (mode, control) => {
      for (const file of Object.keys(SOURCES)) {
        const once = apply(mode, control, file);
        expect(apply(mode, control, file, once)).toBe(once);
      }
    },
  );
});

describe('drift', () => {
  test('missing anchor throws TemplateDriftError', () => {
    const podfile = SOURCES['ios/Podfile'].replace(
      'prepare_react_native_project!\n',
      '',
    );
    expect(() => apply('pods-spm', false, 'ios/Podfile', podfile)).toThrow(
      TemplateDriftError,
    );
    expect(() => apply('pods-spm', false, 'ios/Podfile', podfile)).toThrow(
      /^TEMPLATE DRIFT: ios\/Podfile: .*prepare_react_native_project!/,
    );
  });

  test('duplicated target block makes pods throw', () => {
    const podfile = SOURCES['ios/Podfile'];
    const target = podfile.slice(podfile.indexOf("target 'HelloWorld' do"));
    const doubled = `${podfile}\n${target}`;
    expect(() => apply('pods', false, 'ios/Podfile', doubled)).toThrow(
      /^TEMPLATE DRIFT: ios\/Podfile: .*config = use_native_modules!/,
    );
  });

  test('insertOnce skips an insertion already in place, even if it repeats the anchor', () => {
    const text = 'a\nanchor\nnew\nanchor\nb\n';
    expect(
      insertOnce(text, {
        file: 'x',
        anchor: 'anchor',
        insertion: 'new\nanchor',
        where: 'after',
      }),
    ).toBe(text);
  });

  test('insertOnce counts anchors when the insertion is elsewhere', () => {
    const text = 'new\nanchor\nanchor\n';
    expect(() =>
      insertOnce(text, {
        file: 'x',
        anchor: 'anchor',
        insertion: 'new',
        where: 'after',
      }),
    ).toThrow(TemplateDriftError);
  });

  test('missing replace anchor in build.gradle throws', () => {
    const gradle = SOURCES['android/app/build.gradle'].replace(
      'def enableProguardInReleaseBuilds = false',
      'def enableProguardInReleaseBuilds = isRelease',
    );
    expect(() =>
      apply('android', false, 'android/app/build.gradle', gradle),
    ).toThrow(/^TEMPLATE DRIFT: android\/app\/build\.gradle: /);
  });
});
