/**
 * Pins the native side of custom elements v1: the RN adapters only bind Fabric
 * children to native slot leases (sizing policy, offers and the slot
 * lifetime live in the native SDK), and the protocol constant is exported.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const read = (file: string): string =>
  fs.readFileSync(path.join(ROOT, file), 'utf8');

const KOTLIN = 'android/src/main/kotlin/com/adapty/react';
// Comments may name what the adapter no longer does
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const ADAPTERS = [
  { platform: 'android', file: `${KOTLIN}/AdaptyCustomElementsV1.kt` },
  { platform: 'ios', file: 'ios/AdaptyCustomElementsV1.swift' },
];

describe.each(ADAPTERS)('$platform v1 adapter', ({ file }) => {
  const source = code(read(file));

  it('binds through the lease API', () => {
    for (const call of [
      'beginBinding(',
      '.mountPoint',
      '.didMount()',
      '.submitMeasuredSize(',
      '.releaseBinding()',
    ]) {
      expect(source).toContain(call);
    }
  });

  it('owns no sizing policy and no legacy sync', () => {
    expect(source).not.toMatch(/\bLayout\b/);
    expect(source).not.toMatch(/\bMeasurePolicy\b/);
    expect(source).not.toContain('flow_view_sync');
    expect(source).not.toMatch(/\bonMeasure\b/);
  });

  it('never sends through the void element context', () => {
    expect(source).not.toMatch(/\bcontext\.send\(/);
    expect(source).not.toContain('AdaptyCustomElementContext');
  });
});

describe('android v1 wiring', () => {
  const manager = code(read(`${KOTLIN}/AdaptyFlowViewManager.kt`));
  const module = code(read(`${KOTLIN}/AdaptyReactModule.kt`));
  const adapter = code(read(`${KOTLIN}/AdaptyCustomElementsV1.kt`));

  it('exports the protocol constant from one source, only on the new architecture', () => {
    expect(module).toMatch(
      /"customElementsProtocol" to AdaptyCustomElementsV1\.protocol/,
    );
    expect(adapter).toMatch(
      /val protocol: Int\?\s*=\s*if \(BuildConfig\.IS_NEW_ARCHITECTURE_ENABLED\) 1 else null/,
    );
  });

  it('closes the runtime on module invalidation', () => {
    expect(module).toMatch(
      /override fun invalidate\(\)[\s\S]*AdaptyCustomElementsV1\.closeRuntime\(\)/,
    );
  });

  it('opens the session through the plugin facade with the exported protocol', () => {
    expect(manager).toContain(
      'openForSetup(setup.viewId, setup.types, AdaptyCustomElementsV1.protocol)',
    );
    // The session overload of the plugin setup; it records and closes the session
    expect(manager).toMatch(
      /setupFlowView\(\s*view,\s*activityOwner,\s*setup\.flowJson,\s*viewId,\s*session,/,
    );
  });

  it('closes the session and releases the leases on drop, before clearFlowView', () => {
    const drop =
      manager.match(/override fun onDropViewInstance[\s\S]*?\n {4}\}/)?.[0] ??
      '';
    const order = [
      'v1?.close()',
      'session?.close()',
      'clearFlowView(view)',
    ].map(call => drop.indexOf(call));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('samples bound slots after every Fabric mount batch', () => {
    expect(manager).toMatch(/didMountItems\(uiManager: UIManager\)/);
  });
});

describe('ios v1 wiring', () => {
  const impl = code(read('ios/RNAdaptyImpl.swift'));
  const objc = code(read('ios/RNAdapty.mm'));
  const wrapper = code(read('ios/AdaptyFlowWrapperView.swift'));
  const component = code(read('ios/AdaptyFlowComponentView.mm'));
  const adapter = code(read('ios/AdaptyCustomElementsV1.swift'));

  it('exports the protocol constant from one source, only on the new architecture', () => {
    expect(adapter).toMatch(
      /#if RCT_NEW_ARCH_ENABLED\s+nonisolated static let protocolVersion: Int\? = 1\s+#else\s+nonisolated static let protocolVersion: Int\? = nil\s+#endif/,
    );
    expect(impl).toMatch(
      /customElementsProtocol: NSNumber\?[\s\S]*AdaptyCustomElementsV1\.protocolVersion/,
    );
    // TurboModule typed constants and the bridge fallback read the same value
    expect(objc).toMatch(
      /- \(facebook::react::ModuleConstants<JS::NativeRNAdapty::Constants>\)getConstants[\s\S]*RNAdaptyImpl\.customElementsProtocol/,
    );
    expect(objc).toMatch(
      /- \(facebook::react::ModuleConstants<JS::NativeRNAdapty::Constants>\)constantsToExport/,
    );
  });

  it('closes the runtime on module invalidation', () => {
    expect(objc).toMatch(/- \(void\)invalidate[\s\S]*\[_impl invalidate\]/);
    expect(impl).toMatch(
      /@objc\(invalidate\)[\s\S]*AdaptyCustomElementsV1\.closeRuntime\(\)/,
    );
    expect(adapter).toContain('customElementSessions.closeRuntime()');
  });

  it('declares the slot-set event, delivered outside the pending queue', () => {
    expect(impl).toContain('"flow_view_custom_elements_changed"');
    expect(impl).not.toMatch(/emitPluginEvent\([^)]*CustomElementsChanged/);
  });

  it('opens the session through the plugin setup owner with the exported protocol', () => {
    expect(wrapper).toContain('AdaptyPluginFlowSetup()');
    expect(wrapper).toMatch(
      /\.begin\(viewId: id, types: types, protocol: AdaptyCustomElementsV1\.protocolVersion\)/,
    );
    expect(wrapper).toMatch(
      /\.loadConfiguration\(\s*withJson: json,\s*for: ticket,/,
    );
  });

  it('releases the leases, then ends the setup on drop and re-setup', () => {
    const teardown =
      wrapper.match(/private func teardown\(\)[\s\S]*?\n {4}\}/)?.[0] ?? '';
    const order = ['v1Host?.close()', 'flowSetup?.end()'].map(call =>
      teardown.indexOf(call),
    );
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(wrapper).toMatch(/deinit[\s\S]*\.end\(\)/);
  });

  it('routes Fabric children and transactions to the v1 host', () => {
    expect(component).toMatch(
      /mountChildComponentView[\s\S]*\[_wrapper mountCustomElementChild:childComponentView\]/,
    );
    expect(component).toMatch(
      /unmountChildComponentView[\s\S]*\[_wrapper unmountCustomElementChild:childComponentView\]/,
    );
    expect(component).toMatch(
      /mountingTransactionDidMount[\s\S]*\[_wrapper customElementsDidMount\]/,
    );
  });
});
