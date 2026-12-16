/**
 * Pins the debug latches of the slot conformance trace (design input §4,
 * Task 10): each hook exists on both platforms and is compiled only into
 * debug builds (Swift `#if DEBUG`, Kotlin `BuildConfig.DEBUG`, a compile-time
 * `false` in a release variant), so release builds carry none of them.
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
const KOTLIN_DEBUG = `${KOTLIN}/CustomElementsV1Debug.kt`;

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

/** Per line: under `BuildConfig.DEBUG`, on the same line or in an `if (BuildConfig.DEBUG …) {` block. */
function kotlinGuardedLines(source: string): boolean[] {
  let depth = 0;
  let guardDepth: number | null = null;
  return source.split('\n').map(line => {
    const guarded = guardDepth !== null || line.includes('BuildConfig.DEBUG');
    if (
      guardDepth === null &&
      /\bif \(BuildConfig\.DEBUG\b.*\{\s*$/.test(line)
    ) {
      guardDepth = depth;
    }
    depth +=
      (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    if (guardDepth !== null && depth <= guardDepth) guardDepth = null;
    return guarded;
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
  const files = fs
    .readdirSync(path.join(ROOT, KOTLIN))
    .filter(name => name.endsWith('.kt'))
    .map(name => `${KOTLIN}/${name}`);

  it.each(files.filter(file => file !== KOTLIN_DEBUG))(
    '%s reaches the hooks only under BuildConfig.DEBUG',
    file => {
      const source = code(read(file));
      const guarded = kotlinGuardedLines(source);
      const outside = source
        .split('\n')
        .filter(
          (line, index) =>
            /\bCustomElementsV1Debug\.|\bDebugHostControl\(/.test(line) &&
            !guarded[index],
        );
      expect(outside).toEqual([]);
    },
  );

  it('wires every latch of the trace', () => {
    const adapter = code(read(`${KOTLIN}/AdaptyCustomElementsV1.kt`));
    const module = code(read(`${KOTLIN}/AdaptyReactModule.kt`));
    const manager = code(read(`${KOTLIN}/AdaptyFlowViewManager.kt`));
    expect(adapter).toMatch(
      /fun mount\(child: View\)[\s\S]*?CustomElementsV1Debug\.holdsBind\(/,
    );
    expect(adapter).toMatch(
      /private fun sample\([\s\S]*?CustomElementsV1Debug\.holdsSample\(/,
    );
    expect(adapter).toMatch(
      /private inline fun telemetry\([\s\S]*?CustomElementsV1Debug\.trace\(/,
    );
    // Dropped in the plugin event callback, before the JS emitter
    expect(module).toMatch(
      /CrossplatformHelper\.init\([\s\S]*?CustomElementsV1Debug\.dropsEvent\(eventName, eventData\)[\s\S]*?\.emit\(/,
    );
    expect(module).toMatch(/method == CustomElementsV1Debug\.METHOD/);
    expect(manager).toMatch(/fun replaceHost\(viewId: String\)/);
    expect(manager).toMatch(/fun closeRetired\(viewId: String\?\)/);
  });

  it('declares the debug object and its method', () => {
    const source = code(read(KOTLIN_DEBUG));
    expect(source).toMatch(/internal object CustomElementsV1Debug\b/);
    expect(source).toContain(
      'const val METHOD = "adapty_debug_custom_elements"',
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
