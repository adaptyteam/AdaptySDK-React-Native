/* eslint-env jest */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  REQUIRED_IOS_CLASSES,
  REQUIRED_ANDROID_CLASSES,
  definedObjcClasses,
  specRepoPods,
  resolvedHasAdaptyIos,
  pbxprojIsPureSpm,
  pbxprojTargetProductType,
  packageListRegistersAdapty,
  keptUnrenamed,
  verifyIos,
  verifyAndroid,
} = require('../rn-template-canary/verify.cjs');
const { runCli } = require('../rn-template-canary/cli.cjs');

const ADAPTY_SPECS =
  'https://github.com/adaptyteam/AdaptySDK-CocoaPods-Specs.git';

describe('definedObjcClasses', () => {
  const nm =
    '0000000000012345 S _OBJC_CLASS_$_RNAdapty\n' +
    '                 U _OBJC_CLASS_$_AdaptyFlowComponentView\n' +
    '0000000000012346 S _OBJC_CLASS_$_RNAdaptyImpl';

  test('keeps defined classes and drops undefined references', () => {
    const set = definedObjcClasses(nm);
    expect(set.has('RNAdapty')).toBe(true);
    expect(set.has('RNAdaptyImpl')).toBe(true);
    expect(set.has('AdaptyFlowComponentView')).toBe(false);
    expect(REQUIRED_IOS_CLASSES.filter(c => !set.has(c))).toEqual([
      'AdaptyFlowComponentView',
      'AdaptyOnboardingComponentView',
    ]);
  });

  test('a prefix of a defined class does not count', () => {
    const set = definedObjcClasses(
      '0000000000012346 S _OBJC_CLASS_$_RNAdaptyImpl',
    );
    expect(set.has('RNAdapty')).toBe(false);
  });
});

describe('specRepoPods', () => {
  const lock =
    'PODS:\n  - Adapty (3.0.0)\n\n' +
    'SPEC REPOS:\n' +
    `  ${ADAPTY_SPECS}:\n` +
    '    - Adapty\n    - AdaptyUI\n    - AdaptyPlugin\n' +
    '  trunk:\n    - SocketRocket\n\nCHECKSUMS:\n  Adapty: abc\n';

  test('lists pods under the given repo', () => {
    expect(specRepoPods(lock, ADAPTY_SPECS)).toEqual([
      'Adapty',
      'AdaptyUI',
      'AdaptyPlugin',
    ]);
    expect(specRepoPods(lock, 'trunk')).toEqual(['SocketRocket']);
  });

  test('a missing repo yields []', () => {
    expect(specRepoPods(lock, 'https://example.com/specs.git')).toEqual([]);
    expect(specRepoPods('PODS:\n  - A\n', 'trunk')).toEqual([]);
  });
});

describe('pbxprojTargetProductType', () => {
  const pbx = [
    '\t\tAAA /* RNScreens */ = {',
    '\t\t\tisa = PBXNativeTarget;',
    '\t\t\tname = RNScreens;',
    '\t\t\tproductType = "com.apple.product-type.framework";',
    '\t\t};',
    '\t\tBBB /* react-native-adapty-sdk */ = {',
    '\t\t\tisa = PBXNativeTarget;',
    '\t\t\tname = "react-native-adapty-sdk";',
    '\t\t\tproductType = "com.apple.product-type.library.static";',
    '\t\t};',
  ].join('\n');

  test('reads the productType of the named target, quoted or not', () => {
    expect(pbxprojTargetProductType(pbx, 'react-native-adapty-sdk')).toBe(
      'com.apple.product-type.library.static',
    );
    expect(pbxprojTargetProductType(pbx, 'RNScreens')).toBe(
      'com.apple.product-type.framework',
    );
  });

  test('an unknown target yields null', () =>
    expect(pbxprojTargetProductType(pbx, 'react-native')).toBeNull());
});

describe('resolvedHasAdaptyIos', () => {
  test('finds the adaptysdk-ios pin', () => {
    expect(
      resolvedHasAdaptyIos(
        '{"pins":[{"identity":"adaptysdk-ios","state":{"version":"4.6.0"}}],"version":3}',
      ),
    ).toBe(true);
  });

  test('empty pins or invalid JSON → false', () => {
    expect(resolvedHasAdaptyIos('{"pins":[],"version":3}')).toBe(false);
    expect(resolvedHasAdaptyIos('not json')).toBe(false);
  });
});

describe('pbxprojIsPureSpm', () => {
  const base =
    '/* XCSwiftPackageProductDependency section */\n' +
    'A1 /* ReactNativeAdapty */ = { isa = XCSwiftPackageProductDependency; };\n';

  test('SPM product dependency without CocoaPods leftovers → ok', () => {
    expect(pbxprojIsPureSpm(base)).toEqual({ ok: true });
  });

  test.each([
    ['Pods_CanaryApp.framework', 'Pods_'],
    ['libPods-CanaryApp.a', 'libPods-'],
    ['Pods-CanaryApp.release.xcconfig', 'Pods-'],
    ['[CP] Embed Pods Frameworks', '[CP] '],
  ])('leftover %s → not ok', (leftover, token) => {
    const res = pbxprojIsPureSpm(`${base}B1 /* ${leftover} */ = {};\n`);
    expect(res.ok).toBe(false);
    expect(res.reason).toContain(token);
    expect(res.reason).toContain(leftover);
  });

  test('without XCSwiftPackageProductDependency → not ok', () => {
    const res = pbxprojIsPureSpm('// nothing here\n');
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('XCSwiftPackageProductDependency');
  });
});

describe('packageListRegistersAdapty', () => {
  const java = body =>
    'package com.facebook.react;\n' +
    'import com.facebook.react.shell.MainReactPackage;\n' +
    'import com.adapty.react.AdaptyPackage;\n' +
    'public class PackageList {\n' +
    '  public ArrayList<ReactPackage> getPackages() {\n' +
    `    return new ArrayList<>(Arrays.<ReactPackage>asList(\n      new MainReactPackage(mConfig)${body}\n    ));\n` +
    '  }\n}\n';

  test('Java constructor call in getPackages → true', () => {
    expect(
      packageListRegistersAdapty(java(',\n      new AdaptyPackage()')),
    ).toBe(true);
    expect(
      packageListRegistersAdapty(
        java(',\n      new com.adapty.react.AdaptyPackage()'),
      ),
    ).toBe(true);
  });

  test('commented-out constructor calls → false', () => {
    expect(
      packageListRegistersAdapty(java(',\n      // new AdaptyPackage()')),
    ).toBe(false);
    expect(
      packageListRegistersAdapty(java('\n      /* , new AdaptyPackage() */')),
    ).toBe(false);
  });

  test('a commented-out getPackages does not hide the real one', () => {
    const src =
      'class PackageList {\n' +
      '  // fun getPackages() { return listOf() }\n' +
      '  fun getPackages(): ArrayList<ReactPackage> {\n' +
      '    return arrayListOf(AdaptyPackage())\n' +
      '  }\n}\n';
    expect(packageListRegistersAdapty(src)).toBe(true);
  });

  test('import only → false', () => {
    expect(packageListRegistersAdapty(java(''))).toBe(false);
  });

  test('Kotlin constructor call in getPackages → true', () => {
    const kt =
      'import com.adapty.react.AdaptyPackage\n' +
      'class PackageList {\n' +
      '  fun getPackages(): ArrayList<ReactPackage> {\n' +
      '    return arrayListOf(MainReactPackage(mConfig), AdaptyPackage())\n' +
      '  }\n}\n';
    expect(packageListRegistersAdapty(kt)).toBe(true);
  });

  test('a call outside getPackages does not count', () => {
    const src =
      'class PackageList {\n' +
      '  fun other() { AdaptyPackage() }\n' +
      '  fun getPackages(): ArrayList<ReactPackage> {\n' +
      '    return arrayListOf(MainReactPackage())\n' +
      '  }\n}\n';
    expect(packageListRegistersAdapty(src)).toBe(false);
  });
});

describe('keptUnrenamed', () => {
  test('returns the names R8 renamed or dropped', () => {
    expect(
      keptUnrenamed(
        'com.adapty.react.AdaptyPackage -> com.adapty.react.AdaptyPackage:\n' +
          'com.adapty.react.AdaptyReactModule -> a.b:\n',
        REQUIRED_ANDROID_CLASSES,
      ),
    ).toEqual([
      'com.adapty.react.AdaptyReactModule',
      'com.adapty.react.AdaptyFlowViewManager',
      'com.adapty.react.AdaptyOnboardingViewManager',
    ]);
  });
});

// Runners over a fake filesystem layout with stubbed tool output.
function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function put(root, rel, content = '') {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const NM_ALL = REQUIRED_IOS_CLASSES.map(
  c => `0000000000001000 S _OBJC_CLASS_$_${c}`,
).join('\n');

describe('verifyIos', () => {
  const appName = 'CanaryApp';

  function layout() {
    const appDir = tmpDir('canary-ios-');
    const productsDir = tmpDir('canary-products-');
    put(productsDir, `${appName}.app/${appName}`, 'bin');
    return { appDir, productsDir };
  }

  test('spm: passes on a pure SPM project', () => {
    const { appDir, productsDir } = layout();
    put(
      appDir,
      'ios/build/generated/autolinking/Package.swift',
      '.product(name: "ReactNativeAdapty")',
    );
    put(
      appDir,
      `ios/${appName}.xcodeproj/project.pbxproj`,
      'isa = XCSwiftPackageProductDependency;',
    );
    put(appDir, `ios/${appName}.xcodeproj/.spm-injected.json`, '{}');
    const exec = jest.fn(() => NM_ALL);
    expect(
      verifyIos({ appDir, mode: 'spm', productsDir, appName }, exec),
    ).toEqual([]);
    expect(exec).toHaveBeenCalledWith('nm', [
      path.join(productsDir, `${appName}.app`, appName),
    ]);
  });

  test('spm: missing files and classes are reported by path', () => {
    const { appDir, productsDir } = layout();
    const failures = verifyIos(
      { appDir, mode: 'spm', productsDir, appName },
      () => '0000000000001000 S _OBJC_CLASS_$_RNAdapty',
    );
    expect(failures.join('\n')).toContain('AdaptyFlowComponentView');
    expect(failures.join('\n')).toContain(
      path.join(appDir, 'ios/build/generated/autolinking/Package.swift'),
    );
    expect(failures.join('\n')).toContain('.spm-injected.json');
  });

  test('pods-spm: checks the framework, otool and Package.resolved', () => {
    const { appDir, productsDir } = layout();
    const fw = path.join(
      productsDir,
      `${appName}.app/Frameworks/react_native_adapty_sdk.framework/react_native_adapty_sdk`,
    );
    put(productsDir, path.relative(productsDir, fw), 'fw');
    put(
      appDir,
      `ios/${appName}.xcworkspace/xcshareddata/swiftpm/Package.resolved`,
      '{"pins":[{"identity":"adaptysdk-ios"}],"version":3}',
    );
    const exec = jest.fn((cmd, args) =>
      cmd === 'otool'
        ? `${args[1]}:\n\t@rpath/react_native_adapty_sdk.framework/react_native_adapty_sdk (compatibility version 1.0.0)\n`
        : NM_ALL,
    );
    expect(
      verifyIos({ appDir, mode: 'pods-spm', productsDir, appName }, exec),
    ).toEqual([]);
    expect(exec).toHaveBeenCalledWith('nm', [fw]);
  });

  test('pods-spm: a Package.resolved under Pods/ is ignored', () => {
    const { appDir, productsDir } = layout();
    put(
      productsDir,
      `${appName}.app/Frameworks/react_native_adapty_sdk.framework/react_native_adapty_sdk`,
      'fw',
    );
    put(
      appDir,
      `ios/${appName}.xcworkspace/xcshareddata/swiftpm/Package.resolved`,
      '{"pins":[],"version":3}',
    );
    // The only valid pin sits under Pods/
    put(
      appDir,
      'ios/Pods/x/Package.resolved',
      '{"pins":[{"identity":"adaptysdk-ios"}],"version":3}',
    );
    const exec = (cmd, args) =>
      cmd === 'otool'
        ? `${args[1]}:\n\t@rpath/react_native_adapty_sdk.framework/react_native_adapty_sdk\n`
        : NM_ALL;
    const failures = verifyIos(
      { appDir, mode: 'pods-spm', productsDir, appName },
      exec,
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('AdaptySDK-iOS is not pinned');
  });

  const podsPbx = (productType = 'com.apple.product-type.library.static') =>
    [
      '\t\tAAA /* react-native-adapty-sdk */ = {',
      '\t\t\tisa = PBXNativeTarget;',
      '\t\t\tname = "react-native-adapty-sdk";',
      `\t\t\tproductType = "${productType}";`,
      '\t\t};',
      '',
    ].join('\n');

  function podsSpmStaticProject(appDir, productType) {
    put(
      appDir,
      'ios/Pods/Pods.xcodeproj/project.pbxproj',
      podsPbx(productType),
    );
    put(
      appDir,
      `ios/${appName}.xcworkspace/xcshareddata/swiftpm/Package.resolved`,
      '{"pins":[{"identity":"adaptysdk-ios"}],"version":3}',
    );
  }

  test('pods-spm-static: a static-library pod, app classes and a pin pass', () => {
    const { appDir, productsDir } = layout();
    podsSpmStaticProject(appDir);
    const exec = jest.fn(() => NM_ALL);
    expect(
      verifyIos(
        { appDir, mode: 'pods-spm-static', productsDir, appName },
        exec,
      ),
    ).toEqual([]);
    expect(exec).toHaveBeenCalledWith('nm', [
      path.join(productsDir, `${appName}.app`, appName),
    ]);
  });

  test('pods-spm-static: a static framework target fails even with classes and a pin', () => {
    const { appDir, productsDir } = layout();
    podsSpmStaticProject(appDir, 'com.apple.product-type.framework');
    const failures = verifyIos(
      { appDir, mode: 'pods-spm-static', productsDir, appName },
      () => NM_ALL,
    );
    expect(failures).toEqual([
      `${path.join(
        appDir,
        'ios/Pods/Pods.xcodeproj/project.pbxproj',
      )}: react-native-adapty-sdk target is com.apple.product-type.framework, expected com.apple.product-type.library.static`,
    ]);
  });

  test('pods-spm-static: a missing Pods project, an embedded framework and a missing pin are failures', () => {
    const { appDir, productsDir } = layout();
    const fw = path.join(
      productsDir,
      `${appName}.app/Frameworks/react_native_adapty_sdk.framework`,
    );
    put(productsDir, path.relative(productsDir, path.join(fw, 'x')), 'fw');
    const failures = verifyIos(
      { appDir, mode: 'pods-spm-static', productsDir, appName },
      () => NM_ALL,
    );
    expect(failures).toHaveLength(3);
    expect(failures[0]).toContain('Pods.xcodeproj/project.pbxproj');
    expect(failures[1]).toBe(`${fw} is embedded, expected a static library`);
    expect(failures[2]).toBe(
      `no Package.resolved under ${path.join(
        appDir,
        'ios',
      )} (excluding Pods/ and build/)`,
    );
  });

  test('pods: a failing nm and a missing spec repo are failures', () => {
    const { appDir, productsDir } = layout();
    put(
      appDir,
      'ios/Podfile.lock',
      `SPEC REPOS:\n  ${ADAPTY_SPECS}:\n    - Adapty\n\nCHECKSUMS:\n`,
    );
    const failures = verifyIos(
      { appDir, mode: 'pods', productsDir, appName },
      () => {
        throw new Error('nm: boom');
      },
    );
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('nm failed');
    expect(failures[1]).toContain('AdaptyUI, AdaptyPlugin');
  });

  describe('Debug layout (<App>.debug.dylib next to a stub executable)', () => {
    const OTOOL_FW =
      '\t@rpath/react_native_adapty_sdk.framework/react_native_adapty_sdk (compatibility version 1.0.0)\n';

    function debugLayout() {
      const { appDir, productsDir } = layout();
      const appDot = path.join(productsDir, `${appName}.app`);
      const stub = path.join(appDot, appName);
      const dylib = path.join(appDot, `${appName}.debug.dylib`);
      put(productsDir, path.relative(productsDir, dylib), 'dylib');
      return { appDir, productsDir, stub, dylib };
    }

    function podsSpmLayout() {
      const l = debugLayout();
      const fw = path.join(
        l.productsDir,
        `${appName}.app/Frameworks/react_native_adapty_sdk.framework/react_native_adapty_sdk`,
      );
      put(l.productsDir, path.relative(l.productsDir, fw), 'fw');
      put(
        l.appDir,
        `ios/${appName}.xcworkspace/xcshareddata/swiftpm/Package.resolved`,
        '{"pins":[{"identity":"adaptysdk-ios"}],"version":3}',
      );
      return { ...l, fw };
    }

    test('pods-spm: passes when the dylib links the framework', () => {
      const { appDir, productsDir, stub, dylib, fw } = podsSpmLayout();
      // Only the dylib links the framework, as in a real Debug build
      const exec = jest.fn((cmd, args) =>
        cmd === 'otool'
          ? `${args[1]}:\n${args[1] === dylib ? OTOOL_FW : ''}`
          : NM_ALL,
      );
      expect(
        verifyIos({ appDir, mode: 'pods-spm', productsDir, appName }, exec),
      ).toEqual([]);
      expect(exec).toHaveBeenCalledWith('otool', ['-L', dylib]);
      expect(exec).toHaveBeenCalledWith('nm', [fw]);
      expect(exec).not.toHaveBeenCalledWith('otool', ['-L', stub]);
    });

    test('pods-spm: fails, naming the dylib, when it does not link the framework', () => {
      const { appDir, productsDir, dylib } = podsSpmLayout();
      // The stub links the framework, the dylib does not: the stub must not count
      const exec = (cmd, args) =>
        cmd === 'otool'
          ? `${args[1]}:\n${args[1] === dylib ? '' : OTOOL_FW}`
          : NM_ALL;
      const failures = verifyIos(
        { appDir, mode: 'pods-spm', productsDir, appName },
        exec,
      );
      expect(failures).toEqual([
        `${dylib} does not load react_native_adapty_sdk.framework`,
      ]);
    });

    test('pods-spm: a missing app executable fails even with the dylib', () => {
      const { appDir, productsDir, stub } = podsSpmLayout();
      fs.unlinkSync(stub);
      const exec = jest.fn((cmd, args) =>
        cmd === 'otool' ? `${args[1]}:\n${OTOOL_FW}` : NM_ALL,
      );
      const failures = verifyIos(
        { appDir, mode: 'pods-spm', productsDir, appName },
        exec,
      );
      expect(failures).toEqual([`binary not found: ${stub}`]);
    });

    function spmProject(appDir) {
      put(
        appDir,
        'ios/build/generated/autolinking/Package.swift',
        '.product(name: "ReactNativeAdapty")',
      );
      put(
        appDir,
        `ios/${appName}.xcodeproj/project.pbxproj`,
        'isa = XCSwiftPackageProductDependency;',
      );
      put(appDir, `ios/${appName}.xcodeproj/.spm-injected.json`, '{}');
    }

    test('spm: a full Debug layout passes with the classes in the dylib', () => {
      const { appDir, productsDir, stub, dylib } = debugLayout();
      spmProject(appDir);
      const exec = jest.fn((_cmd, args) => (args[0] === dylib ? NM_ALL : ''));
      expect(
        verifyIos({ appDir, mode: 'spm', productsDir, appName }, exec),
      ).toEqual([]);
      expect(exec).not.toHaveBeenCalledWith('nm', [stub]);
    });

    test('spm: Debug fails, naming the dylib, when it lacks the classes', () => {
      const { appDir, productsDir, dylib } = debugLayout();
      spmProject(appDir);
      // The stub defines them, the dylib does not: the stub must not count
      const failures = verifyIos(
        { appDir, mode: 'spm', productsDir, appName },
        (_cmd, args) => (args[0] === dylib ? '' : NM_ALL),
      );
      expect(failures).toEqual([
        `${dylib} does not define ObjC classes: ${REQUIRED_IOS_CLASSES.join(
          ', ',
        )}`,
      ]);
    });

    test('spm: Debug keeps the pbxproj and autolinking checks', () => {
      const { appDir, productsDir } = debugLayout();
      const failures = verifyIos(
        { appDir, mode: 'spm', productsDir, appName },
        () => NM_ALL,
      );
      expect(failures.join('\n')).toContain('autolinking Package.swift');
      expect(failures.join('\n')).toContain('project.pbxproj');
      expect(failures.join('\n')).toContain('.spm-injected.json');
    });

    test.each(['pods', 'spm'])(
      '%s: ObjC classes are looked up in the dylib, not the stub',
      mode => {
        const { appDir, productsDir, stub, dylib } = debugLayout();
        const exec = jest.fn((_cmd, args) => (args[0] === dylib ? NM_ALL : ''));
        const failures = verifyIos(
          { appDir, mode, productsDir, appName },
          exec,
        );
        expect(exec).toHaveBeenCalledWith('nm', [dylib]);
        expect(exec).not.toHaveBeenCalledWith('nm', [stub]);
        expect(failures.join('\n')).not.toContain('does not define ObjC');
      },
    );

    test('pods: classes missing from the dylib fail, naming the dylib', () => {
      const { appDir, productsDir, dylib } = debugLayout();
      const failures = verifyIos(
        { appDir, mode: 'pods', productsDir, appName },
        (_cmd, args) => (args[0] === dylib ? '' : NM_ALL),
      );
      expect(failures[0]).toBe(
        `${dylib} does not define ObjC classes: ${REQUIRED_IOS_CLASSES.join(
          ', ',
        )}`,
      );
    });
  });

  test('a missing app executable names the path without running nm', () => {
    const appDir = tmpDir('canary-ios-');
    const productsDir = tmpDir('canary-products-');
    put(appDir, 'ios/Podfile.lock', '');
    const exec = jest.fn();
    const failures = verifyIos(
      { appDir, mode: 'pods', productsDir, appName },
      exec,
    );
    expect(failures[0]).toContain(
      path.join(productsDir, `${appName}.app`, appName),
    );
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('verifyAndroid', () => {
  const MAPPING = 'android/app/build/outputs/mapping/release/mapping.txt';
  const PACKAGE_LIST =
    'android/app/build/generated/autolinking/src/main/java/com/facebook/react/PackageList.java';

  test('passes with a registered package and kept classes', () => {
    const appDir = tmpDir('canary-android-');
    put(
      appDir,
      PACKAGE_LIST,
      'class PackageList { public ArrayList<ReactPackage> getPackages() { return x(new AdaptyPackage()); } }',
    );
    put(
      appDir,
      MAPPING,
      REQUIRED_ANDROID_CLASSES.map(c => `${c} -> ${c}:`).join('\n'),
    );
    expect(verifyAndroid({ appDir })).toEqual([]);
  });

  test('missing PackageList and mapping are reported by path', () => {
    const appDir = tmpDir('canary-android-');
    const failures = verifyAndroid({ appDir });
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain(
      path.join(appDir, 'android/app/build/generated/autolinking'),
    );
    expect(failures[1]).toContain(path.join(appDir, MAPPING));
  });

  describe('debug config', () => {
    const APK = 'android/app/build/outputs/apk/debug/app-debug.apk';
    const withPackageList = () => {
      const appDir = tmpDir('canary-android-');
      put(
        appDir,
        PACKAGE_LIST,
        'class PackageList { public ArrayList<ReactPackage> getPackages() { return x(new AdaptyPackage()); } }',
      );
      return appDir;
    };

    test('passes with a registered package and the debug APK; mapping is not read', () => {
      const appDir = withPackageList();
      put(appDir, APK, 'apk');
      // A mapping that would fail the release check
      put(appDir, MAPPING, 'a -> b:');
      const read = jest.spyOn(fs, 'readFileSync');
      try {
        expect(verifyAndroid({ appDir, config: 'debug' })).toEqual([]);
        expect(read).not.toHaveBeenCalledWith(
          path.join(appDir, MAPPING),
          expect.anything(),
        );
      } finally {
        read.mockRestore();
      }
    });

    test('a missing debug APK fails, naming the path', () => {
      const appDir = withPackageList();
      expect(verifyAndroid({ appDir, config: 'debug' })).toEqual([
        `debug APK not found: ${path.join(appDir, APK)}`,
      ]);
    });

    test('a missing PackageList still fails', () => {
      const appDir = tmpDir('canary-android-');
      put(appDir, APK, 'apk');
      const failures = verifyAndroid({ appDir, config: 'debug' });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('PackageList');
    });

    test('release (explicit) still requires the mapping', () => {
      const appDir = withPackageList();
      put(appDir, APK, 'apk');
      const failures = verifyAndroid({ appDir, config: 'release' });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain(path.join(appDir, MAPPING));
    });
  });
});

describe('cli verify commands', () => {
  function sink() {
    const chunks = [];
    return { write: s => chunks.push(String(s)), text: () => chunks.join('') };
  }

  test('verify-android prints FATAL lines and returns 1', () => {
    const appDir = tmpDir('canary-android-');
    const stderr = sink();
    expect(runCli(['verify-android', appDir], { stderr })).toBe(1);
    const lines = stderr.text().trim().split('\n');
    expect(lines).toHaveLength(2);
    lines.forEach(l => expect(l).toMatch(/^FATAL: /));
  });

  test('verify-android rejects an unknown --config', () => {
    const stderr = sink();
    expect(
      runCli(['verify-android', '/x', '--config', 'profile'], { stderr }),
    ).toBe(2);
    expect(stderr.text()).toContain('invalid --config');
  });

  test('verify-android --config debug skips the R8 mapping', () => {
    const appDir = tmpDir('canary-android-');
    const stderr = sink();
    expect(
      runCli(['verify-android', appDir, '--config', 'debug'], { stderr }),
    ).toBe(1);
    const lines = stderr.text().trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('app-debug.apk');
    expect(stderr.text()).not.toContain('mapping');
  });

  test('verify-ios requires --mode, --products and --app-name', () => {
    const stderr = sink();
    expect(runCli(['verify-ios', '/x', '--mode', 'spm'], { stderr })).toBe(2);
    expect(
      runCli(
        [
          'verify-ios',
          '/x',
          '--mode',
          'android',
          '--products',
          '/p',
          '--app-name',
          'A',
        ],
        { stderr },
      ),
    ).toBe(2);
  });

  test('verify-ios passes through the capture dep', () => {
    const { appDir, productsDir } = {
      appDir: tmpDir('canary-ios-'),
      productsDir: tmpDir('canary-products-'),
    };
    put(productsDir, 'CanaryApp.app/CanaryApp', 'bin');
    put(
      appDir,
      'ios/Podfile.lock',
      `SPEC REPOS:\n  ${ADAPTY_SPECS}:\n    - Adapty\n    - AdaptyUI\n    - AdaptyPlugin\n`,
    );
    const stderr = sink();
    const capture = jest.fn(() => NM_ALL);
    expect(
      runCli(
        [
          'verify-ios',
          appDir,
          '--mode',
          'pods',
          '--products',
          productsDir,
          '--app-name',
          'CanaryApp',
        ],
        { stderr, capture },
      ),
    ).toBe(0);
    expect(stderr.text()).toBe('');
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
