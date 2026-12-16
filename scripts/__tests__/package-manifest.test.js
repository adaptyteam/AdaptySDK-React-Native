/* eslint-env jest */
'use strict';

/**
 * Guards the SwiftPM manifest against silent drift.
 *
 * Package.swift cannot be checked by `swift build`: its React dependency resolves only
 * through a symlink React Native's autolinker creates inside a consuming app. And the
 * CocoaPods path never reads it at all, so every existing build job is blind to it.
 * These are the invariants that would otherwise break for SwiftPM users only, after
 * release, with no build failure anywhere.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const MANIFEST = fs.readFileSync(path.join(ROOT, 'Package.swift'), 'utf8');
const PODSPEC = fs.readFileSync(
  path.join(ROOT, 'react-native-adapty-sdk.podspec'),
  'utf8',
);

/** Source files under ios/, relative to it — the same set the podspec globs. */
function iosSources(extension) {
  const iosDir = path.join(ROOT, 'ios');
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name.endsWith('.xcodeproj')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(extension)) found.push(path.relative(iosDir, full));
    }
  };
  walk(iosDir);
  return found.sort();
}

/** The `sources: [...]` list of one target in the manifest. */
function declaredSources(targetName) {
  const afterTarget = MANIFEST.split(`name: "${targetName}"`)[1];
  expect(afterTarget).toBeDefined();
  const list = afterTarget.split('sources: [')[1].split(']')[0];
  return [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
}

/** One target's manifest text, from its name to the next `.target(` or the end of `targets`. */
function targetBlock(targetName) {
  const afterTarget = MANIFEST.split(`name: "${targetName}"`)[1];
  expect(afterTarget).toBeDefined();
  return afterTarget.split('.target(')[0].split(/\n {4}\],?\n/)[0];
}

/**
 * The AdaptySDK-iOS pin of one file, as a comparable `<kind> <value>` string.
 *
 * Both files are searched only after the dependency URL, so unrelated keys elsewhere
 * cannot be mistaken for the pin. The two syntaxes are matched form by form and
 * normalized onto the same kind names, so a release pin (`exact:` /
 * `kind: 'exactVersion'`) and a temporary one (`branch:`, `revision:`) are both
 * readable — and comparable across the two files.
 */
function pinOf(source, url, forms) {
  const afterUrl = source.split(url)[1];
  expect(afterUrl).toBeDefined();
  const found = forms
    .map(([pattern, kind]) => [afterUrl.match(pattern), kind])
    .filter(([match]) => match !== null)
    .sort(([a], [b]) => a.index - b.index);
  expect(found.length).toBeGreaterThan(0);
  const [match, kind] = found[0];
  return `${kind} ${match[1]}`;
}

/**
 * The podspec with its top-level `name = '<value>'` assignments inlined where a hash
 * key refers to them, so `version: adapty_ios_version` reads like a quoted literal.
 */
function inlinePodspecVariables(source) {
  const values = new Map(
    [...source.matchAll(/^([a-z_]+)\s*=\s*'([^']*)'\s*$/gm)].map((m) => [m[1], m[2]]),
  );
  return source.replace(/(\w+:\s*)([a-z_]+)(?=\s*[,}])/g, (all, key, name) =>
    values.has(name) ? `${key}'${values.get(name)}'` : all,
  );
}

describe('AdaptySDK-iOS pin', () => {
  // CocoaPods reads only the podspec and SwiftPM only the manifest, so a bump that
  // touches one ships different native SDKs to SPM (Package.swift) and to the CocoaPods
  // users — and nothing fails at build time, because the JS layer calls AdaptyPlugin by
  // method name. `adapty_ios_version` covers both CocoaPods modes: spm_dependency and the
  // CocoaPods pods.
  it('is the same in Package.swift and the podspec', () => {
    const manifestPin = pinOf(MANIFEST, 'AdaptySDK-iOS.git', [
      [/exact:\s*"([^"]+)"/, 'exactVersion'],
      [/branch:\s*"([^"]+)"/, 'branch'],
      [/revision:\s*"([^"]+)"/, 'revision'],
      [/from:\s*"([^"]+)"/, 'upToNextMajorVersion'],
    ]);
    const podspecPin = pinOf(inlinePodspecVariables(PODSPEC), "AdaptySDK-iOS.git'", [
      [/kind:\s*'exactVersion',\s*version:\s*'([^']+)'/, 'exactVersion'],
      [/kind:\s*'branch',\s*branch:\s*'([^']+)'/, 'branch'],
      [/kind:\s*'revision',\s*revision:\s*'([^']+)'/, 'revision'],
      [/kind:\s*'upToNextMajorVersion',\s*minimumVersion:\s*'([^']+)'/, 'upToNextMajorVersion'],
    ]);
    expect(manifestPin).toBe(podspecPin);
  });
});

describe('target sources', () => {
  // The podspec globs ios/**; the manifest lists files by hand, because SwiftPM cannot
  // compile Swift and Objective-C in one target. A new file added to ios/ builds under
  // CocoaPods and is silently absent under SwiftPM until these lists are updated.
  it('cover every Swift file in ios/', () => {
    expect(declaredSources('AdaptyReactNative')).toEqual(iosSources('.swift'));
  });

  it('cover every Objective-C file in ios/', () => {
    expect(declaredSources('AdaptyReactNativeObjC')).toEqual(
      [...iosSources('.m'), ...iosSources('.mm')].sort(),
    );
  });

  it('keep each language in its own target', () => {
    expect(declaredSources('AdaptyReactNative').every((f) => f.endsWith('.swift'))).toBe(true);
    expect(declaredSources('AdaptyReactNativeObjC').every((f) => /\.mm?$/.test(f))).toBe(true);
  });
});

describe('new architecture under SwiftPM', () => {
  // The Fabric component classes compile only with RCT_NEW_ARCH_ENABLED and the app's
  // codegen headers; without them a mapped class is compiled out and the app aborts at launch.
  it('depends on the app codegen headers', () => {
    expect(MANIFEST).toContain('.package(name: "React-GeneratedCode", path: "../../../ios")');
    expect(targetBlock('AdaptyReactNativeObjC')).toContain(
      '.product(name: "ReactAppHeaders", package: "React-GeneratedCode")',
    );
  });

  it('compiles the Swift target on the new architecture (custom elements protocol constant)', () => {
    expect(targetBlock('AdaptyReactNative')).toMatch(/swiftSettings:[^\]]*\.define\("RCT_NEW_ARCH_ENABLED"\)/);
  });

  it('compiles the ObjC++ target on the new architecture with the prebuilt React ABI', () => {
    const block = targetBlock('AdaptyReactNativeObjC');
    expect(block).toMatch(/cSettings:[^\]]*\.define\("RCT_NEW_ARCH_ENABLED", to: "1"\)/);
    expect(block).toMatch(/cxxSettings:[^\]]*\.define\("RCT_NEW_ARCH_ENABLED", to: "1"\)/);
    expect(block).toContain('.define("DEBUG", .when(configuration: .debug))');
    expect(block).toContain('.define("NDEBUG", .when(configuration: .release))');
    expect(MANIFEST).toContain('cxxLanguageStandard: .cxx20');
  });

  it('cuts the last target block at the end of `targets`', () => {
    expect(targetBlock('AdaptyReactNative')).not.toContain('cxxLanguageStandard');
  });
});

describe('Kids Mode trait anchor', () => {
  // scripts/kids-mode.cjs rewrites this exact string. Reformatting the manifest would
  // make every consumer's `adapty-spm-kids-mode` postinstall throw, failing their install.
  const { ANCHOR_DISABLED, TRAIT_NAME } = require('../kids-mode.cjs');

  it('is present verbatim, and off by default', () => {
    expect(MANIFEST).toContain(ANCHOR_DISABLED);
  });

  it('declares the trait the anchor switches on', () => {
    expect(MANIFEST).toContain(`name: "${TRAIT_NAME}"`);
  });
});

describe('deployment target', () => {
  it('matches the podspec', () => {
    const manifestVersion = MANIFEST.match(/\.iOS\(\.v(\d+)\)/)[1];
    const podspecVersion = PODSPEC.match(/:ios\s*=>\s*"(\d+)\.\d+"/)[1];
    expect(manifestVersion).toBe(podspecVersion);
  });
});

/** Paths `npm pack` would ship; --ignore-scripts skips prepack, which runs the whole release gate. */
function packedFiles() {
  const { execFileSync } = require('child_process');
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  );
  return pack.files.map((f) => f.path);
}

// Verbatim from @react-native-community/cli-platform-android 14 (RN 0.75), which scans every shipped file
const CLI14_COMPONENT_REGEX = /codegenNativeComponent(<.*>)?\s*\(\s*["'`](\w+)["'`](,?[\s\S]+interfaceOnly:\s*(\w+))?/m;

describe('npm package', () => {
  // Every app's codegen reads the specs from the installed package, so they must ship.
  it('ships the codegen spec', () => {
    expect(packedFiles()).toEqual(
      expect.arrayContaining([
        'src/specs/NativeRNAdapty.ts',
        'src/specs/AdaptyFlowViewNativeComponent.ts',
        'src/specs/AdaptyOnboardingViewNativeComponent.ts',
        'ios/RNAdapty.mm',
        'ios/RNAdaptyImpl.swift',
        'ios/AdaptyFlowComponentView.mm',
        'ios/AdaptyOnboardingComponentView.mm',
        'android/src/newarch/com/adapty/react/AdaptyReactModuleSpec.kt',
        'android/src/oldarch/com/adapty/react/AdaptyReactModuleSpec.kt',
      ]),
    );
  });

  it('exposes exactly the two component descriptors to RN CLI 14 autolinking', () => {
    const found = packedFiles()
      .filter((f) => /\.(js|jsx|ts|tsx)$/.test(f))
      .flatMap((f) => {
        const m = fs.readFileSync(path.join(ROOT, f), 'utf8').match(CLI14_COMPONENT_REGEX);
        return m && m[4] !== 'true' && m[2] ? [[f, `${m[2]}ComponentDescriptor`]] : [];
      })
      .sort();
    expect(found).toEqual([
      ['src/specs/AdaptyFlowViewNativeComponent.ts', 'AdaptyFlowViewComponentDescriptor'],
      ['src/specs/AdaptyOnboardingViewNativeComponent.ts', 'AdaptyOnboardingViewComponentDescriptor'],
    ]);
  });
});
