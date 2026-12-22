/**
 * Pins the debug latches of the slot conformance trace (design input §4,
 * Task 10): each hook exists on both platforms and is compiled only into
 * debug builds (Swift `#if DEBUG`; Android: the debug source set implements
 * the seam, the release source set binds it to null), so release builds carry
 * none of the latch code.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const read = (file: string): string =>
  fs.readFileSync(path.join(ROOT, file), 'utf8');

// Comments may name the hooks
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const KOTLIN = 'android/src/main/kotlin/com/adapty/react';
const IOS_DEBUG = 'ios/AdaptyCustomElementsV1Debug.swift';
const KOTLIN_DEBUG_DIR = 'android/src/debug/kotlin/com/adapty/react';
const KOTLIN_RELEASE_DIR = 'android/src/release/kotlin/com/adapty/react';
const KOTLIN_DEBUG = `${KOTLIN_DEBUG_DIR}/CustomElementsV1Debug.kt`;
const SEAM = 'customElementsV1DebugHooks';

/** Per line: compiled only with DEBUG (inside the `#if DEBUG` branch of an enclosing block). */
function swiftDebugLines(source: string): boolean[] {
  const stack: { debug: boolean; inElse: boolean }[] = [];
  return source.split('\n').map(line => {
    const directive = line.trim();
    if (/^#if\b/.test(directive)) {
      stack.push({ debug: /^#if\s+DEBUG\s*$/.test(directive), inElse: false });
      return true;
    }
    if (/^#(else|elseif)\b/.test(directive)) {
      const top = stack[stack.length - 1];
      if (top) top.inElse = true;
      return true;
    }
    if (/^#endif\b/.test(directive)) {
      stack.pop();
      return true;
    }
    return stack.some(frame => frame.debug && !frame.inElse);
  });
}

const SWIFT_HOOK = /\bAdaptyCustomElementsV1Debug\b|\bdebug[A-Z]\w*/;

describe('ios debug latches', () => {
  const files = fs
    .readdirSync(path.join(ROOT, 'ios'))
    .filter(name => name.endsWith('.swift'))
    .map(name => `ios/${name}`);

  it('keeps the whole debug file under #if DEBUG', () => {
    const lines = code(read(IOS_DEBUG))
      .split('\n')
      .filter(line => line.trim() !== '');
    expect(lines[0]!.trim()).toBe('#if DEBUG');
    expect(lines[lines.length - 1]!.trim()).toBe('#endif');
    const debug = swiftDebugLines(lines.join('\n'));
    expect(debug.every(Boolean)).toBe(true);
  });

  it.each(files.filter(file => file !== IOS_DEBUG))(
    '%s reaches the hooks only under #if DEBUG',
    file => {
      const source = code(read(file));
      const debug = swiftDebugLines(source);
      const outside = source
        .split('\n')
        .filter((line, index) => SWIFT_HOOK.test(line) && !debug[index]);
      expect(outside).toEqual([]);
    },
  );

  it('builds the debug file with SwiftPM too', () => {
    expect(read('Package.swift')).toContain(
      '"AdaptyCustomElementsV1Debug.swift"',
    );
  });

  it('wires every latch of the trace', () => {
    const adapter = code(read('ios/AdaptyCustomElementsV1.swift'));
    const impl = code(read('ios/RNAdaptyImpl.swift'));
    const wrapper = code(read('ios/AdaptyFlowWrapperView.swift'));
    // Hold a bind, delay a sample
    expect(adapter).toMatch(
      /func mount\([\s\S]*?AdaptyCustomElementsV1Debug\.holdsBind\(/,
    );
    expect(adapter).toMatch(
      /private func sample\([\s\S]*?AdaptyCustomElementsV1Debug\.holdsSample\(/,
    );
    // Drop a snapshot event before it reaches JS
    expect(impl).toMatch(
      /private func handlePluginEvent[\s\S]*?AdaptyCustomElementsV1Debug\.dropsPluginEvent\(event\)[\s\S]*?send\(\.plugin\(event\)\)/,
    );
    // The method and the trace event exist only in debug builds
    expect(impl).toContain('AdaptyCustomElementsV1Debug.method');
    expect(impl).toContain('AdaptyCustomElementsV1Debug.traceEvent');
    // Force a host replacement under the same view id
    expect(wrapper).toMatch(/func debugReplaceHost\(\)/);
    expect(wrapper).toMatch(/func debugCloseRetired\(\)/);
    // The trace reuses the adapter telemetry
    expect(adapter).toMatch(
      /private func telemetry\([\s\S]*?AdaptyCustomElementsV1Debug\.forward\(/,
    );
  });
});

describe('android debug latches', () => {
  const ktFiles = (dir: string) =>
    fs
      .readdirSync(path.join(ROOT, dir))
      .filter(name => name.endsWith('.kt'))
      .map(name => `${dir}/${name}`);

  it.each(ktFiles(KOTLIN))(
    '%s carries no latch code, only the null-safe seam',
    file => {
      const source = code(read(file));
      expect(source).not.toMatch(/\bCustomElementsV1Debug\b(?!Hooks)/);
      expect(source).not.toMatch(
        /adapty_debug_custom_elements|custom_elements_debug_trace|DebugHostControl|\bretired\b|bindReleased|replaceHost|BuildConfig\.DEBUG\s*&&/,
      );
      // Every use of the seam is a safe call: null in release builds
      const uses = source.match(new RegExp(`\\b${SEAM}\\b.?.?`, 'g')) ?? [];
      expect(uses.every(use => use === `${SEAM}?.`)).toBe(true);
    },
  );

  it('binds the seam to null in the release source set and nothing else', () => {
    expect(ktFiles(KOTLIN_RELEASE_DIR)).toEqual([
      `${KOTLIN_RELEASE_DIR}/CustomElementsV1DebugBinding.kt`,
    ]);
    const lines = code(
      read(`${KOTLIN_RELEASE_DIR}/CustomElementsV1DebugBinding.kt`),
    )
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    expect(lines).toEqual([
      'package com.adapty.react',
      `internal val ${SEAM}: CustomElementsV1DebugHooks? = null`,
    ]);
  });

  it('implements the seam in the debug source set only', () => {
    expect(
      code(read(`${KOTLIN_DEBUG_DIR}/CustomElementsV1DebugBinding.kt`)),
    ).toContain(
      `internal val ${SEAM}: CustomElementsV1DebugHooks? = CustomElementsV1Debug`,
    );
    expect(code(read(KOTLIN_DEBUG))).toMatch(
      /internal object CustomElementsV1Debug : CustomElementsV1DebugHooks\b/,
    );
    expect(code(read(KOTLIN_DEBUG))).toContain(
      'const val METHOD = "adapty_debug_custom_elements"',
    );
  });

  it('compiles the debug source set into debug variants and the release one into release', () => {
    const gradle = code(read('android/build.gradle'));
    for (const line of [
      "debug.java.srcDirs += 'src/debug/kotlin'",
      "libDebug.java.srcDirs += 'src/debug/kotlin'",
      "release.java.srcDirs += 'src/release/kotlin'",
    ]) {
      expect(gradle).toContain(line);
    }
    expect(gradle).not.toMatch(/main\.java\.srcDirs \+= 'src\/(debug|release)/);
  });

  it('wires every latch of the trace through the seam', () => {
    const adapter = code(read(`${KOTLIN}/AdaptyCustomElementsV1.kt`));
    const module = code(read(`${KOTLIN}/AdaptyReactModule.kt`));
    const manager = code(read(`${KOTLIN}/AdaptyFlowViewManager.kt`));
    expect(adapter).toMatch(
      new RegExp(
        `fun mount\\(child: View\\)[\\s\\S]*?${SEAM}\\?\\.holdsBind\\(`,
      ),
    );
    expect(adapter).toMatch(
      new RegExp(`private fun sample\\([\\s\\S]*?${SEAM}\\?\\.holdsSample\\(`),
    );
    expect(adapter).toMatch(
      new RegExp(
        `private inline fun telemetry\\([\\s\\S]*?${SEAM}\\?\\.trace\\(`,
      ),
    );
    // Dropped in the plugin event callback, before the JS emitter
    expect(module).toMatch(
      new RegExp(
        `CrossplatformHelper\\.init\\([\\s\\S]*?${SEAM}\\?\\.dropsEvent\\(eventName, eventData\\)[\\s\\S]*?\\.emit\\(`,
      ),
    );
    expect(module).toContain(`${SEAM}?.handle(method,`);
    expect(manager).toContain(`${SEAM}?.attachManager(this)`);
    expect(manager).toContain(`${SEAM}?.childRemoved(child)`);
    expect(manager).toContain(`${SEAM}?.viewDropped(view)`);
  });
});

describe.each([IOS_DEBUG, KOTLIN_DEBUG])('%s latches', file => {
  const source = code(read(file));

  it('uses the minimal session contract', () => {
    expect(source).not.toMatch(/session\??\.viewId/);
    for (const gone of [
      'beginBinding',
      'mountPoint',
      'releaseBinding',
      'pending_sends',
      'deadlines',
      'sendQueue',
      'readiness',
    ]) {
      expect(source).not.toContain(gone);
    }
    expect(source).toContain('"view_id"');
  });

  it('names a host by its number', () => {
    // Comments included: the command list documents the format
    expect(read(file)).not.toMatch(/epoch|subscription|SlotKey/);
    for (const field of [
      '"host"',
      '"retired_host"',
      '"hosts"',
      '"handles"',
      '"replaced"',
    ]) {
      expect(source).toContain(field);
    }
  });

  it('keeps the number of the host with a held bind, not the host object', () => {
    const held =
      source.match(/private (final )?class HeldBind[\s\S]*?\n {4}\}/)?.[0] ??
      '';
    expect(held).toMatch(/hostId = host\.hostId/);
    expect(held).toMatch(
      file === IOS_DEBUG
        ? /weak var host: AdaptyCustomElementsV1Host\?/
        : /val host = WeakReference\(host\)/,
    );
    expect(source).toMatch(
      /fields\((viewId: )?entry\.viewId, (hostId: )?entry\.hostId, /,
    );
  });

  it('probes with a fresh view, never with the held child', () => {
    expect(source).toContain('"child_removed"');
    expect(source).toMatch(
      /session\.bind\(entry\.marker\.handle, (child: UIView\(\)|View\()/,
    );
    expect(source).not.toMatch(
      /session\.bind\([^\n]*entry\.child(?!\.context)/,
    );
    expect(source).not.toMatch(/entry\.removed \|\|/);
  });

  // A removed child of an ended session is probed too. A host gone or closed says nothing about
  // its session: a probe of a live one could displace a live binding
  it('probes native only once the held session has ended', () => {
    const rule =
      file === IOS_DEBUG
        ? /if !entry\.session\.isOpen \{\s+outcome = probe\(entry\)\s+\} else if let host, !host\.isClosed \{\s+outcome = entry\.removed \? "child_removed" : host\.bindReleased\([^\n]*\s+\} else \{\s+outcome = host == nil \? "host_gone" : "host_closed"/
        : /!entry\.session\.isOpen -> probe\(entry\)\s+host == null -> "host_gone"\s+host\.isClosed -> "host_closed"\s+entry\.removed -> "child_removed"/;
    expect(source).toMatch(rule);
    for (const field of [
      '"child_removed"',
      '"host_closed"',
      '"session_open"',
    ]) {
      expect(source).toContain(field);
    }
  });

  it('clears everything held when the runtime closes, without replaying it', () => {
    const closed =
      source.match(/(func|fun) runtimeClosed\(\)[\s\S]*?\n {4}\}/)?.[0] ?? '';
    for (const state of [
      'bindHold',
      'sampleDelay',
      'snapshotDrop',
      'heldBinds',
      'heldSamples',
    ]) {
      expect(closed).toContain(state);
    }
    expect(closed).toMatch(/retired|debugDropRetired/);
    expect(closed).not.toMatch(/release(Binds|Samples)|submit|\.close\(\)/);
  });
});

describe('replace_host', () => {
  it('retires the Android host only after a successful setup', () => {
    const debug = code(read(KOTLIN_DEBUG));
    const replace =
      debug.match(/private fun replaceHost\([\s\S]*?\n {4}\}/)?.[0] ?? '';
    // The pair leaves the state so that the setup does not close it; a failed setup puts it back
    expect(replace).toMatch(
      /state\.session = null\s+state\.v1 = null\s+if \(!manager\.applySetup\(view, state, setup\)\) \{\s+state\.session = session\s+state\.v1 = host\s+return null\s+\}\s+retired\.getOrPut\(view\) \{ mutableListOf\(\) \} \+= Retired\(session, host\)/,
    );
    // The setup stops the observer itself, once nothing can fail
    expect(replace).not.toContain('stopObserving');
    expect(debug).toMatch(
      /if \(replaced\.isNull\("host"\)\) return error\([\s\S]*?result\.put\("replaced", replaced\)/,
    );
  });

  it('relies on an Android setup that fails before it touches the state', () => {
    const setup =
      code(read(`${KOTLIN}/AdaptyFlowViewManager.kt`)).match(
        /private fun setupView\([\s\S]*?\n {4}\}/,
      )?.[0] ?? '';
    const firstChange = setup.indexOf('state.token?.close()');
    expect(firstChange).toBeGreaterThan(setup.lastIndexOf('return false'));
    expect(setup.slice(0, firstChange)).not.toContain('state.');
    expect(setup.indexOf('state.stopObserving?.invoke()')).toBeGreaterThan(
      firstChange,
    );
  });

  it('keeps an iOS host whose view no longer declares types', () => {
    expect(code(read('ios/AdaptyFlowWrapperView.swift'))).toMatch(
      /func debugReplaceHost\(\)[^\n]*\n\s+guard let host = v1Host, !isDisposed, isCustomElementHost else \{ return nil \}/,
    );
  });
});

describe('debug latches follow the runtime', () => {
  it('see the current registrations of the Android module and view manager', () => {
    const kotlin = code(read(KOTLIN_DEBUG));
    expect(kotlin).toMatch(/@Volatile\s+private var context: WeakReference</);
    expect(kotlin).toMatch(/@Volatile\s+private var manager: WeakReference</);
  });

  it('are told when the runtime closes on both platforms', () => {
    expect(code(read('ios/AdaptyCustomElementsV1.swift'))).toMatch(
      /func closeRuntime\(\)[\s\S]*?AdaptyCustomElementsV1Debug\.runtimeClosed\(\)/,
    );
    expect(code(read(`${KOTLIN}/AdaptyCustomElementsV1.kt`))).toMatch(
      new RegExp(
        `fun closeRuntime\\(\\)[\\s\\S]*?${SEAM}\\?\\.runtimeClosed\\(\\)`,
      ),
    );
  });

  it('submit the first sample of a released bind at once on iOS', () => {
    expect(code(read('ios/AdaptyCustomElementsV1.swift'))).toMatch(
      /func bindReleased\([\s\S]*?sample\(entry\)[\s\S]*?\n {4}\}/,
    );
  });
});

describe('debug method and trace event names', () => {
  it('are the same on both platforms', () => {
    const swift = code(read(IOS_DEBUG));
    const kotlin = code(read(KOTLIN_DEBUG));
    for (const name of [
      'adapty_debug_custom_elements',
      'custom_elements_debug_trace',
    ]) {
      expect(swift).toContain(`"${name}"`);
      expect(kotlin).toContain(`"${name}"`);
    }
  });
});
