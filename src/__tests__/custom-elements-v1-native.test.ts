/**
 * Pins the native side of custom elements v1: the RN adapters only bind Fabric
 * children to native slots (sizing policy, offers and the slot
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

describe.each(ADAPTERS)('$platform v1 adapter', ({ platform, file }) => {
  const source = code(read(file));

  it('binds through the minimal session contract', () => {
    for (const call of [
      'session.bind(marker.handle',
      '.isBound',
      '.submitMeasuredSize(',
      '.unbind()',
    ]) {
      expect(source).toContain(call);
    }
    for (const gone of [
      'beginBinding',
      'mountPoint',
      'didMount()',
      'releaseBinding',
    ]) {
      expect(source).not.toContain(gone);
    }
  });

  it('knows a slot by its handle alone', () => {
    // Comments included: the marker is documented as `<handle>:<token>`
    expect(read(file)).not.toMatch(/epoch|SlotKey/);
    expect(read(file)).toContain('nativeID "<handle>:<token>"');
  });

  it('splits the marker into exactly two parts', () => {
    expect(source).toMatch(
      platform === 'ios'
        ? /split\(separator: ":", omittingEmptySubsequences: false\)\s+guard parts\.count == 2,/
        : /split\(':'\)\s+if \(parts\.size != 2\) return null/,
    );
    expect(source).not.toContain('parts[2]');
  });

  it('samples only while the marker still names the bound handle', () => {
    const sample =
      source.match(/private fun(c)? sample\([\s\S]*?\n {4}\}/)?.[0] ?? '';
    const check = sample.search(
      platform === 'ios'
        ? /guard let marker = AdaptyCustomElementsV1\.slotMarker\(of: child\), marker\.handle == entry\.handle else \{ return \}/
        : /slotMarkerV1\(child\)\?\.takeIf \{ it\.handle == entry\.handle \}\?\.token \?: return/,
    );
    expect(check).toBeGreaterThanOrEqual(0);
    // Before the child is touched; the origin correction precedes the size deduplication
    const order = [
      check,
      sample.indexOf('"v1_slot_origin"'),
      sample.search(/sample [!=]= entry\.last/),
      sample.indexOf('submitMeasuredSize('),
    ];
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('counts only the children bound right now', () => {
    expect(source).toMatch(
      platform === 'ios'
        ? /var boundCount: Int \{ bound\.filter \{ \$0\.binding\.isBound \}\.count \}/
        : /val boundCount: Int get\(\) = bound\.count \{ it\.binding\.isBound \}/,
    );
  });

  it('numbers its host objects from 1 and never tells the SDK', () => {
    expect(source).toMatch(
      platform === 'ios'
        ? /private static var lastHostId = 0[\s\S]*Self\.lastHostId \+= 1\s+hostId = Self\.lastHostId/
        : /val hostId: Int = \+\+lastHostId[\s\S]*private var lastHostId = 0/,
    );
    expect(source).toContain('"host"');
    expect(source).not.toMatch(/(session|binding)\.\w+\([^\n]*hostId/);
  });

  it('keeps the view id of its own, which the session no longer has', () => {
    expect(source).not.toMatch(/session\??\.viewId/);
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

  it('closes the previous session, then opens one for the declared types', () => {
    const setup =
      manager.match(/private fun setupView\([\s\S]*?\n {4}\}/)?.[0] ?? '';
    const order = [
      'state.v1?.close()',
      'state.session?.close()',
      '?.open(viewId, setup.types)',
      'CustomElementsV1Host(viewId, session)',
      'setupFlowView(',
    ].map(call => setup.indexOf(call));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(manager).not.toContain('openForSetup');
  });

  it('drops only the declared types that are not strings, an empty one stays', () => {
    const setter =
      manager.match(/fun setCustomElementTypes\([\s\S]*?\n {4}\}/)?.[0] ?? '';
    expect(setter).toMatch(
      /\.filter \{ array\.getType\(it\) == ReadableType\.String \}\s+\.mapNotNull \{ array\.getString\(it\) \}\s+\.toSet\(\)/,
    );
    expect(setter).not.toMatch(/isNotEmpty|isNotBlank|isNullOr/);
  });

  it('sets up every flow through one call that follows the session', () => {
    expect(manager.match(/flowUiManager\.setupFlowView\(/g)).toHaveLength(1);
    expect(manager).toMatch(
      /setupFlowView\(\s*view,\s*activityOwner,\s*setup\.flowJson,\s*viewId,\s*onEvent,\s*session\?\.resolver,\s*\{ token\.isActive && session\?\.isOpen != false \},\s*\)/,
    );
  });

  it('releases the bindings and closes the session on drop, before clearFlowView', () => {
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

  it('continues the teardown when one release throws', () => {
    expect(adapter).toMatch(
      /runCatching \{ entry\.binding\.unbind\(\) \}\s*\.onFailure \{ Log\.w\(/,
    );
    const closes = manager.match(/session\?\.close\(\)/g) ?? [];
    const guarded =
      manager.match(/runCatching \{ state\??\.session\?\.close\(\) \}/g) ?? [];
    expect(closes).toHaveLength(2);
    expect(guarded).toHaveLength(2);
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

  it('uses AdaptyPlugin only, not the UIBuilder module', () => {
    const files = fs
      .readdirSync(path.join(ROOT, 'ios'))
      .filter(name => /\.(swift|mm|m|h)$/.test(name));
    for (const file of files) {
      expect(read(`ios/${file}`)).not.toContain('AdaptyUIBuilder');
    }
    expect(read('Package.swift')).not.toContain('"AdaptyUIBuilder"');
  });

  it('declares the slot-set event, delivered outside the pending queue', () => {
    expect(impl).toContain('"flow_view_custom_elements_changed"');
    expect(impl).not.toMatch(/emitPluginEvent\([^)]*CustomElementsChanged/);
  });

  it('opens its own session and loads with the session resolver', () => {
    expect(wrapper).not.toContain('AdaptyPluginFlowSetup');
    expect(wrapper).toMatch(
      /customElementSessions\.open\(viewId: id, types: types\)/,
    );
    expect(wrapper).toContain(
      'AdaptyCustomElementsV1Host(viewId: id, session: session)',
    );
    expect(wrapper).toMatch(
      /getFlowViewConfiguration\(\s*withJson: json,\s*customElementsResolver: session\.resolver\s*\)/,
    );
    // An ordinary flow uses the public overload
    expect(wrapper).toMatch(/getFlowViewConfiguration\(withJson: json\)/);
    expect(wrapper).not.toContain('customElementsResolver: nil');
  });

  it('presents or reports only for a current setup with an open session', () => {
    const load = wrapper.match(/setupTask = Task[\s\S]*?\n {8}\}\n/)?.[0] ?? '';
    const [success = '', failure = ''] = load.split('catch');
    const guard =
      /isCurrentSetup\(generation, id\), session\?\.isOpen != false else \{ return \}\s+self\./;
    expect(success).toMatch(guard);
    expect(success).toContain('self.present(');
    expect(failure).toMatch(guard);
    expect(failure).toContain('self.reportSetupError(');
  });

  it('releases the bindings, then closes the session on drop and re-setup', () => {
    const teardown =
      wrapper.match(/private func teardown\(\)[\s\S]*?\n {4}\}/)?.[0] ?? '';
    const order = ['v1Host?.close()', 'session?.close()'].map(call =>
      teardown.indexOf(call),
    );
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(wrapper).toMatch(/private func setupView\(\)[\s\S]*?teardown\(\)/);
    expect(wrapper).toMatch(/deinit[\s\S]*session\?\.close\(\)/);
  });

  it('keeps RN-to-attachment order: one main hop, synchronous decode and dispatch, no per-call Task', () => {
    const handle =
      impl.match(/public func handle\([\s\S]*?\n {4}\}\n/)?.[0] ?? '';
    const from = handle.indexOf('orderedMethods');
    const ordered = handle.slice(from, handle.lastIndexOf('Task {'));
    expect(ordered).toMatch(/orderedMethods\.contains\(method\)/);
    expect(ordered).toMatch(
      /DispatchQueue\.main\.async[\s\S]*MainActor\.assumeIsolated[\s\S]*AdaptyPlugin\.executeCustomElementRequest\(\s*method: method/,
    );
    expect(ordered.match(/DispatchQueue/g)).toHaveLength(1);
    expect(ordered).not.toMatch(/\bTask\b|\bawait\b/);
    const methods =
      adapter.match(/orderedMethods: Set<String> = \[([\s\S]*?)\]/)?.[1] ?? '';
    expect(methods.match(/\w+/g)).toEqual([
      'adapty_ui_get_custom_elements',
      'adapty_ui_send_custom_element_message',
      'adapty_ui_surrender_custom_element',
    ]);
    expect(adapter).not.toContain('SlotWire');
  });

  // The queue of the ordered requests: before the first request of JS, so a list
  // lost earlier is covered by its reply, and never past a newer module
  it('registers the event handler in the module initialiser, on the queue of the requests', () => {
    const init =
      impl.match(/public init\(sendEvent:[\s\S]*?\n {4}\}\n/)?.[0] ?? '';
    expect(init).toMatch(
      /DispatchQueue\.main\.async \{\s*MainActor\.assumeIsolated \{[\s\S]*AdaptyPlugin\.register\(eventHandler:/,
    );
    expect(init).not.toMatch(/\bTask\b/);
  });

  it('orders the DEBUG trace latch call on the same main queue hop', () => {
    const handle =
      impl.match(/public func handle\([\s\S]*?\n {4}\}\n/)?.[0] ?? '';
    const debug = handle.slice(
      handle.indexOf('AdaptyCustomElementsV1Debug.method'),
      handle.indexOf('#endif'),
    );
    expect(debug).toMatch(
      /DispatchQueue\.main\.async[\s\S]*MainActor\.assumeIsolated/,
    );
    expect(debug).not.toMatch(/\bTask\b/);
  });

  it('leaves physical removal of a slot child to the adapter', () => {
    const unmount =
      component.match(/unmountChildComponentView[\s\S]*?\n\}/)?.[0] ?? '';
    expect(unmount).toContain('unmountCustomElementChild:childComponentView');
    expect(unmount).not.toContain('removeFromSuperview');
  });

  it('swallows marker-like children only for a custom element host', () => {
    expect(wrapper).toMatch(
      /isCustomElementHost: Bool \{\s*!customElementTypes\.isEmpty && AdaptyCustomElementsV1\.protocolVersion != nil/,
    );
    expect(wrapper).toMatch(
      /mountCustomElementChild[\s\S]*guard isCustomElementHost, let marker/,
    );
    // Unmount answers for the children this wrapper swallowed, session or not
    expect(wrapper).toMatch(
      /unmountCustomElementChild[\s\S]*swallowedSlots\.contains\(child\)[\s\S]*return swallowed\b/,
    );
    expect(wrapper).not.toMatch(
      /return AdaptyCustomElementsV1\.slotMarker\(of: child\) != nil/,
    );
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
