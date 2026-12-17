/**
 * Linkage verification for the RN template canary: pure parsers plus two thin
 * runners that locate build outputs and return failure messages (empty = pass).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REQUIRED_IOS_CLASSES = [
  'RNAdapty',
  'AdaptyFlowComponentView',
  'AdaptyOnboardingComponentView',
];

const REQUIRED_ANDROID_CLASSES = [
  'com.adapty.react.AdaptyPackage',
  'com.adapty.react.AdaptyReactModule',
  'com.adapty.react.AdaptyFlowViewManager',
  'com.adapty.react.AdaptyOnboardingViewManager',
];

const ADAPTY_SPECS_REPO =
  'https://github.com/adaptyteam/AdaptySDK-CocoaPods-Specs.git';
const REQUIRED_SPEC_REPO_PODS = ['Adapty', 'AdaptyUI', 'AdaptyPlugin'];
const FRAMEWORK = 'react_native_adapty_sdk';
const POD = 'react-native-adapty-sdk';
const STATIC_LIBRARY = 'com.apple.product-type.library.static';

// Order matters: `libPods-` must be reported before the `Pods-` it contains.
const COCOAPODS_LEFTOVERS = ['[CP] ', 'Pods_', 'libPods-', 'Pods-'];

function definedObjcClasses(nmOutput) {
  const set = new Set();
  for (const line of nmOutput.split('\n')) {
    const m = / [DdSs] _OBJC_CLASS_\$_(\S+)$/.exec(line.trimEnd());
    if (m) set.add(m[1]);
  }
  return set;
}

function specRepoPods(podfileLock, repoUrl) {
  const lines = podfileLock.split(/\r?\n/);
  const start = lines.indexOf('SPEC REPOS:');
  if (start === -1) return [];
  const pods = [];
  let inRepo = false;
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('  ')) break; // blank line or next section
    if (!line.startsWith('    ')) {
      const key = line
        .trim()
        .replace(/:$/, '')
        .replace(/^"(.*)"$/, '$1');
      inRepo = key === repoUrl;
    } else if (inRepo) {
      const m = /^\s+- "?([^"\s]+)"?$/.exec(line);
      if (m) pods.push(m[1]);
    }
  }
  return pods;
}

function resolvedHasAdaptyIos(packageResolvedJson) {
  let data;
  try {
    data = JSON.parse(packageResolvedJson);
  } catch {
    return false;
  }
  const pins = data && Array.isArray(data.pins) ? data.pins : [];
  return pins.some(
    p => typeof p.identity === 'string' && /adaptysdk-ios/i.test(p.identity),
  );
}

function pbxprojIsPureSpm(pbxproj) {
  if (!pbxproj.includes('XCSwiftPackageProductDependency')) {
    return { ok: false, reason: 'no XCSwiftPackageProductDependency' };
  }
  for (const token of COCOAPODS_LEFTOVERS) {
    const idx = pbxproj.indexOf(token);
    if (idx !== -1) {
      const lineStart = pbxproj.lastIndexOf('\n', idx) + 1;
      const lineEnd = pbxproj.indexOf('\n', idx);
      const line = pbxproj
        .slice(lineStart, lineEnd === -1 ? undefined : lineEnd)
        .trim();
      return {
        ok: false,
        reason: `CocoaPods leftover "${token}": ${line.slice(0, 200)}`,
      };
    }
  }
  return { ok: true };
}

// productType of the PBXNativeTarget named `targetName`, unquoted, or null.
function pbxprojTargetProductType(pbxproj, targetName) {
  const targets = pbxproj.matchAll(
    /isa = PBXNativeTarget;([\s\S]*?)\n\t\t\};/g,
  );
  for (const [, body] of targets) {
    const name = /\n\t\t\tname = "?([^";]+)"?;/.exec(body);
    if (name && name[1] === targetName) {
      const type = /\n\t\t\tproductType = "?([^";]+)"?;/.exec(body);
      return type ? type[1] : null;
    }
  }
  return null;
}

// Body of the first block-bodied getPackages, or null.
function getPackagesBody(source) {
  const m = /\bgetPackages\s*\([^)]*\)[^{;=]*\{/.exec(source);
  if (!m) return null;
  let depth = 1;
  const start = m.index + m[0].length;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i);
  }
  return null;
}

// Naive: generated PackageList has no string literals with `//` or `/*`
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function packageListRegistersAdapty(packageListSource) {
  const body = getPackagesBody(stripComments(packageListSource));
  // Covers `new AdaptyPackage(`, `new com.adapty.react.AdaptyPackage(`, Kotlin `AdaptyPackage(`.
  return body !== null && /\bAdaptyPackage\s*\(/.test(body);
}

function keptUnrenamed(mappingTxt, names) {
  const lines = new Set(mappingTxt.split(/\r?\n/));
  return names.filter(n => !lines.has(`${n} -> ${n}:`));
}

// Runners

function readOrFail(file, failures, what) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    failures.push(`${what} not found: ${file}`);
    return null;
  }
}

function errText(err) {
  const stderr = err && err.stderr ? String(err.stderr).trim() : '';
  return stderr || (err instanceof Error ? err.message : String(err));
}

function checkClasses(binary, exec, failures) {
  if (!fs.existsSync(binary)) {
    failures.push(`binary not found: ${binary}`);
    return;
  }
  let out;
  try {
    out = String(exec('nm', [binary]));
  } catch (err) {
    failures.push(
      `nm failed on ${binary} (cannot tell whether Adapty is linked): ${errText(
        err,
      )}`,
    );
    return;
  }
  const set = definedObjcClasses(out);
  const missing = REQUIRED_IOS_CLASSES.filter(c => !set.has(c));
  if (missing.length) {
    failures.push(
      `${binary} does not define ObjC classes: ${missing.join(', ')}`,
    );
  }
}

// Package.resolved files under iosDir, skipping Pods/ and build/.
function findPackageResolved(iosDir) {
  const found = [];
  const walk = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (dir === iosDir && (e.name === 'Pods' || e.name === 'build')) {
          continue;
        }
        walk(full);
      } else if (e.name === 'Package.resolved') {
        found.push(full);
      }
    }
  };
  walk(iosDir);
  return found;
}

function verifyPodsSpm({ appDir, appDot, executable }, exec, failures) {
  checkClasses(
    path.join(appDot, 'Frameworks', `${FRAMEWORK}.framework`, FRAMEWORK),
    exec,
    failures,
  );
  if (fs.existsSync(executable)) {
    try {
      const out = String(exec('otool', ['-L', executable]));
      if (!out.includes(`${FRAMEWORK}.framework`)) {
        failures.push(`${executable} does not load ${FRAMEWORK}.framework`);
      }
    } catch (err) {
      failures.push(`otool -L failed on ${executable}: ${errText(err)}`);
    }
  } else {
    failures.push(`binary not found: ${executable}`);
  }
  checkAdaptyIosPinned(appDir, failures);
}

// spm_dependency without use_frameworks!: the pod is a static library linked into the app
function verifyPodsSpmStatic({ appDir, appDot, executable }, exec, failures) {
  // A static framework would pass the other checks but skips RN's static-library path
  const pbxPath = path.join(appDir, 'ios/Pods/Pods.xcodeproj/project.pbxproj');
  const pbx = readOrFail(pbxPath, failures, 'Pods project');
  if (pbx !== null) {
    const type = pbxprojTargetProductType(pbx, POD);
    if (type !== STATIC_LIBRARY) {
      failures.push(
        `${pbxPath}: ${POD} target is ${
          type ?? 'missing'
        }, expected ${STATIC_LIBRARY}`,
      );
    }
  }
  const fw = path.join(appDot, 'Frameworks', `${FRAMEWORK}.framework`);
  if (fs.existsSync(fw)) {
    failures.push(`${fw} is embedded, expected a static library`);
  }
  checkClasses(executable, exec, failures);
  checkAdaptyIosPinned(appDir, failures);
}

function checkAdaptyIosPinned(appDir, failures) {
  const iosDir = path.join(appDir, 'ios');
  const resolved = findPackageResolved(iosDir);
  if (!resolved.length) {
    failures.push(
      `no Package.resolved under ${iosDir} (excluding Pods/ and build/)`,
    );
  } else if (
    !resolved.some(f => resolvedHasAdaptyIos(fs.readFileSync(f, 'utf8')))
  ) {
    failures.push(`AdaptySDK-iOS is not pinned in: ${resolved.join(', ')}`);
  }
}

function verifyPods({ appDir, executable }, exec, failures) {
  checkClasses(executable, exec, failures);
  const lockPath = path.join(appDir, 'ios', 'Podfile.lock');
  const lock = readOrFail(lockPath, failures, 'Podfile.lock');
  if (lock === null) return;
  const pods = specRepoPods(lock, ADAPTY_SPECS_REPO);
  const missing = REQUIRED_SPEC_REPO_PODS.filter(p => !pods.includes(p));
  if (missing.length) {
    failures.push(
      `${lockPath}: not resolved from ${ADAPTY_SPECS_REPO}: ${missing.join(
        ', ',
      )}`,
    );
  }
}

function verifySpm({ appDir, appName, executable }, exec, failures) {
  checkClasses(executable, exec, failures);
  const ios = path.join(appDir, 'ios');
  const pkgPath = path.join(ios, 'build/generated/autolinking/Package.swift');
  const pkg = readOrFail(pkgPath, failures, 'autolinking Package.swift');
  if (pkg !== null && !pkg.includes('ReactNativeAdapty')) {
    failures.push(`${pkgPath} does not mention ReactNativeAdapty`);
  }
  const proj = path.join(ios, `${appName}.xcodeproj`);
  const pbxPath = path.join(proj, 'project.pbxproj');
  const pbx = readOrFail(pbxPath, failures, 'project.pbxproj');
  if (pbx !== null) {
    const res = pbxprojIsPureSpm(pbx);
    if (!res.ok) failures.push(`${pbxPath} is not pure SPM: ${res.reason}`);
  }
  const marker = path.join(proj, '.spm-injected.json');
  if (!fs.existsSync(marker)) {
    failures.push(`SPM injection marker not found: ${marker}`);
  }
}

const IOS_CHECKS = {
  'pods-spm': verifyPodsSpm,
  'pods-spm-static': verifyPodsSpmStatic,
  pods: verifyPods,
  spm: verifySpm,
};
const IOS_MODES = Object.keys(IOS_CHECKS);

function captureExec(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function verifyIos({ appDir, mode, productsDir, appName }, exec = captureExec) {
  const check = IOS_CHECKS[mode];
  if (!check) return [`unknown iOS mode "${mode}"`];
  const appDot = path.join(productsDir, `${appName}.app`);
  // Debug builds put the app code into <App>.debug.dylib behind a stub
  // executable; the stub must still exist, so a missing one stays a failure
  const mainExecutable = path.join(appDot, appName);
  const debugDylib = path.join(appDot, `${appName}.debug.dylib`);
  const ctx = {
    appDir,
    appName,
    appDot,
    executable:
      fs.existsSync(mainExecutable) && fs.existsSync(debugDylib)
        ? debugDylib
        : mainExecutable,
  };
  const failures = [];
  check(ctx, exec, failures);
  return failures;
}

function findPackageList(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const hit = findPackageList(full);
      if (hit) return hit;
    } else if (e.name === 'PackageList.java' || e.name === 'PackageList.kt') {
      return full;
    }
  }
  return null;
}

const ANDROID_CONFIGS = ['release', 'debug'];

// release: R8 mapping must keep the classes; debug: no R8, the APK must exist
function verifyAndroid({ appDir, config = 'release' }) {
  const failures = [];
  const genDir = path.join(appDir, 'android/app/build/generated/autolinking');
  const listPath = findPackageList(genDir);
  if (!listPath) {
    failures.push(`PackageList.java/.kt not found under ${genDir}`);
  } else if (!packageListRegistersAdapty(fs.readFileSync(listPath, 'utf8'))) {
    failures.push(
      `${listPath}: getPackages() does not construct AdaptyPackage`,
    );
  }
  if (config === 'debug') {
    const apk = path.join(
      appDir,
      'android/app/build/outputs/apk/debug/app-debug.apk',
    );
    if (!fs.existsSync(apk)) failures.push(`debug APK not found: ${apk}`);
    return failures;
  }
  const mappingPath = path.join(
    appDir,
    'android/app/build/outputs/mapping/release/mapping.txt',
  );
  const mapping = readOrFail(mappingPath, failures, 'R8 mapping');
  if (mapping !== null) {
    const missing = keptUnrenamed(mapping, REQUIRED_ANDROID_CLASSES);
    if (missing.length) {
      failures.push(
        `${mappingPath}: renamed or removed by R8: ${missing.join(', ')}`,
      );
    }
  }
  return failures;
}

module.exports = {
  REQUIRED_IOS_CLASSES,
  REQUIRED_ANDROID_CLASSES,
  IOS_MODES,
  ANDROID_CONFIGS,
  definedObjcClasses,
  specRepoPods,
  resolvedHasAdaptyIos,
  pbxprojIsPureSpm,
  pbxprojTargetProductType,
  packageListRegistersAdapty,
  keptUnrenamed,
  captureExec,
  verifyIos,
  verifyAndroid,
};
