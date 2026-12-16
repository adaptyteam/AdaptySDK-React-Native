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
