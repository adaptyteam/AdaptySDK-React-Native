/* eslint-env jest */
'use strict';

/**
 * RNAdapty.mm declares the Swift RNAdaptyImpl class by hand instead of importing the
 * generated *-Swift.h. Nothing checks that declaration against Swift at compile time:
 * a renamed selector links fine and crashes with "unrecognized selector" at runtime.
 * This pins both sides to the same explicit ObjC names.
 */
const fs = require('fs');
const path = require('path');

const IOS = path.join(__dirname, '..', '..', 'ios');
const EXPECTED = [
  'customElementsProtocol',
  'handle:args:completion:',
  'hasListeners',
  'initWithSendEvent:',
  'invalidate',
  'supportedEvents',
];

/** Selectors of a hand-declared `@interface <cls> … @end`, minus NS_UNAVAILABLE ones. */
function declaredSelectors(source, cls) {
  const block = source.match(new RegExp(`@interface ${cls}\\s*:\\s*\\w+([\\s\\S]*?)@end`));
  expect(block).not.toBeNull();
  return block[1]
    .split(';')
    .map((decl) => decl.replace(/\s+/g, ' ').trim())
    .filter((decl) => /^[-+@]/.test(decl) && !decl.includes('NS_UNAVAILABLE'))
    .map((decl) => {
      if (decl.startsWith('@property')) {
        return decl.match(/(\w+)\s*$/)[1];
      }
      // Drop the return type, then collect `name:` parts, or the bare name of a unary selector.
      const signature = decl.replace(/^[-+]\s*\([^)]*\)\s*/, '');
      const parts = [...signature.matchAll(/(\w+)\s*:\s*\((?:[^()]|\([^()]*\))*\)\s*\w+/g)];
      return parts.length > 0 ? parts.map((m) => `${m[1]}:`).join('') : signature.match(/^\w+/)[0];
    })
    .sort();
}

describe('RNAdaptyImpl ObjC contract', () => {
  it('declares exactly the expected selectors in RNAdapty.mm', () => {
    const mm = fs.readFileSync(path.join(IOS, 'RNAdapty.mm'), 'utf8');
    expect(declaredSelectors(mm, 'RNAdaptyImpl')).toEqual(EXPECTED);
  });

  it('pins every selector with an explicit @objc name in RNAdaptyImpl.swift', () => {
    const swift = fs.readFileSync(path.join(IOS, 'RNAdaptyImpl.swift'), 'utf8');
    expect(swift).toContain('@objc(RNAdaptyImpl)');
    for (const name of EXPECTED) {
      expect(swift).toContain(`@objc(${name})`);
    }
  });
});

describe('Swift wrapper views ObjC contract', () => {
  // The Fabric component views declare the wrappers by hand too, and reach them by name
  const read = (file) => fs.readFileSync(path.join(IOS, file), 'utf8');
  const WRAPPERS = [
    {
      cls: 'AdaptyFlowWrapperView',
      swift: 'AdaptyFlowWrapperView.swift',
      mm: 'AdaptyFlowComponentView.mm',
      props: ['flowJson', 'viewId'],
      // other members, each with its Swift declaration
      extra: {
        customElementTypes: /@objc\(customElementTypes\) public var customElementTypes: \[String\]/,
        dispose: /@objc\(dispose\)\s*public func dispose\(\)/,
        // custom elements v1
        'mountCustomElementChild:': /@objc\(mountCustomElementChild:\)\s*public func mountCustomElementChild\(_ child: UIView\) -> Bool/,
        'unmountCustomElementChild:': /@objc\(unmountCustomElementChild:\)\s*public func unmountCustomElementChild\(_ child: UIView\) -> Bool/,
        customElementsDidMount: /@objc\(customElementsDidMount\)\s*public func customElementsDidMount\(\)/,
      },
    },
    {
      cls: 'AdaptyOnboardingWrapperView',
      swift: 'AdaptyOnboardingWrapperView.swift',
      mm: 'AdaptyOnboardingComponentView.mm',
      props: ['onboardingJson', 'viewId'],
      extra: {},
    },
  ];

  it.each(WRAPPERS)('pins $cls on both sides', ({ cls, swift, mm, props, extra }) => {
    expect(declaredSelectors(read(mm), cls)).toEqual([...props, ...Object.keys(extra)].sort());
    expect(read(swift)).toMatch(new RegExp(`@objc\\(${cls}\\)\\s*public final class ${cls}: UIView`));
    for (const p of props) expect(read(swift)).toMatch(new RegExp(`@objc\\(${p}\\) public var ${p}: NSString`));
    for (const pattern of Object.values(extra)) expect(read(swift)).toMatch(pattern);
  });
});

describe('iOS raw events stay out of the pending event queue', () => {
  // Raw (DEBUG trace) events are never queued: they are only meaningful while JS listens
  const swift = fs.readFileSync(path.join(IOS, 'RNAdaptyImpl.swift'), 'utf8');

  it('queues plugin events only', () => {
    const match = swift.match(/private enum PendingEvent \{([\s\S]*?)\n {4}\}/);
    expect(match).not.toBeNull();
    const cases = [...match[1].matchAll(/^ {8}case (\w+)/gm)].map((m) => m[1]);
    expect(cases).toEqual(['plugin']);
  });

  it('sends or drops raw records under pendingLock without the queue', () => {
    const match = swift.match(/\n {4}static func emitRawEvent\(_ name: String, _ body: String\) \{([\s\S]*?)\n {4}\}/);
    expect(match).not.toBeNull();
    const fn = match[1];
    expect(fn).not.toContain('emit(');
    expect(fn).not.toContain('pendingEvents');
    expect(fn).not.toContain('hasListeners');
    expect(fn).not.toMatch(/\bsend\(/);
    expect(fn).toContain('pendingLock.lock()');
    expect(fn).toContain('defer { pendingLock.unlock() }');
    expect(fn).toMatch(/if let impl = shared, impl\.listening \{/);
    expect(fn).toContain('impl.sendEvent(name, body)');
    expect(fn).toContain('Log.customElements.verbose("[RNAdapty] Dropping raw event (no JS listeners)")');
    expect(fn.indexOf('pendingLock.lock()')).toBeLessThan(fn.indexOf('listening'));
  });
});

describe('Android flow view owner matches dev', () => {
  // The SDK pins the inner view's lifecycle and saved state to this owner; a non-Activity owner breaks did-appear after a pop
  const kotlin = fs.readFileSync(
    path.join(__dirname, '..', '..', 'android', 'src', 'main', 'kotlin', 'com', 'adapty', 'react', 'AdaptyFlowViewManager.kt'),
    'utf8',
  );

  it('passes the Activity to setupFlowView', () => {
    const setup = kotlin.match(/\n {4}private fun setupView\(([\s\S]*?)\n {4}\}/);
    expect(setup).not.toBeNull();
    const fn = setup[1];
    const lookup = 'val activityOwner = reactContext.currentActivity as? ViewModelStoreOwner ?: return';
    expect(fn).toContain(lookup);
    // resolved before the previous setup is closed or the new one applied
    expect(fn.indexOf(lookup)).toBeLessThan(fn.indexOf('state.token?.close()'));
    expect(fn.indexOf(lookup)).toBeLessThan(fn.indexOf('state.applied = setup'));
    expect(fn).toMatch(/flowUiManager\.setupFlowView\(\s*view,\s*activityOwner,/);
  });

  it('re-runs the setup of an ordinary flow on every viewId / flowJson application', () => {
    // Fabric re-sends both props on an <Activity> reveal; dev re-presents the flow there
    const viewIdSetter = kotlin.match(/fun setViewId\(([\s\S]*?)\n {4}\}/);
    const flowJsonSetter = kotlin.match(/fun setFlowJson\(([\s\S]*?)\n {4}\}/);
    expect(viewIdSetter[1]).toContain('state.setupPropsApplied = true');
    expect(flowJsonSetter[1]).toContain('state.setupPropsApplied = true');
    expect(flowJsonSetter[1].indexOf('if (json.isNullOrEmpty()) return')).toBeLessThan(
      flowJsonSetter[1].indexOf('state.setupPropsApplied = true'),
    );
    const types = kotlin.match(/fun setCustomElementTypes\(([\s\S]*?)\n {4}\}/);
    expect(types[1]).not.toContain('setupPropsApplied');

    const after = kotlin.match(/override fun onAfterUpdateTransaction\(([\s\S]*?)\n {4}\}/);
    expect(after).not.toBeNull();
    // the flag is consumed in every transaction and turned into a pending re-run before any early return
    expect(after[1]).toMatch(
      /if \(state\.setupPropsApplied\) state\.rerunPending = true\s+state\.setupPropsApplied = false\s+applyPendingSetup\(view, state\)/,
    );
    const apply = kotlin.match(/private fun applyPendingSetup\(([\s\S]*?)\n {4}\}/);
    expect(apply).not.toBeNull();
    // custom element flows keep the dedupe (host and slots retained)
    expect(apply[1]).toContain('val rerun = state.rerunPending && setup.types.isEmpty()');
    expect(apply[1]).toContain('if (setup == state.applied && !rerun) {');
  });

  // Review sequence 1: a presented ordinary flow re-applies the same setup while the Activity is missing,
  // then an unrelated transaction arrives; the re-run must still happen
  it('keeps an unapplied setup pending until setupFlowView runs', () => {
    const setup = kotlin.match(/\n {4}private fun setupView\(([\s\S]*?)\n {4}\}/);
    expect(setup[0]).toContain('private fun setupView(view: FlowView, state: ViewState, setup: Setup): Boolean');
    expect(setup[1]).toContain('val activityOwner = reactContext.currentActivity as? ViewModelStoreOwner ?: return false');
    expect(setup[1]).not.toMatch(/\?: return\n/);

    const apply = kotlin.match(/private fun applyPendingSetup\(([\s\S]*?)\n {4}\}/)[1];
    // the pending re-run is cleared only when nothing is due or after a successful setup
    const clears = apply.split('state.rerunPending = false').length - 1;
    expect(clears).toBe(2);
    expect(apply).toMatch(/if \(setup == state\.applied && !rerun\) \{\s+state\.rerunPending = false\s+cancelAttachRetry\(view, state\)\s+return\s+\}/);
    expect(apply).toMatch(/if \(setupView\(view, state, setup\)\) \{\s+state\.rerunPending = false\s+cancelAttachRetry\(view, state\)\s+\} else/);
    const after = kotlin.match(/override fun onAfterUpdateTransaction\(([\s\S]*?)\n {4}\}/)[1];
    expect(after).not.toContain('rerunPending = false');
  });

  // Review sequence 2: Fabric applies props before window attachment and the Activity appears in between;
  // dev's view.post looked the owner up on attach
  it('retries a pending setup on window attachment and cancels the retry on drop', () => {
    const apply = kotlin.match(/private fun applyPendingSetup\(([\s\S]*?)\n {4}\}/)[1];
    const fallback = apply.slice(apply.indexOf('} else'));
    expect(fallback).toContain('state.attachRetry == null');
    expect(fallback).toContain('view.addOnAttachStateChangeListener(retry)');
    expect(fallback).toMatch(/override fun onViewAttachedToWindow\(v: View\) \{\s+if \(states\[view\] === state\) applyPendingSetup\(view, state\)/);

    const cancel = kotlin.match(/private fun cancelAttachRetry\(([\s\S]*?)\n {4}\}/)[1];
    expect(cancel).toContain('state.attachRetry?.let(view::removeOnAttachStateChangeListener)');
    expect(cancel).toContain('state.attachRetry = null');

    const drop = kotlin.match(/override fun onDropViewInstance\(([\s\S]*?)\n {4}\}/)[1];
    const removeRetry = drop.indexOf('state?.attachRetry?.let(view::removeOnAttachStateChangeListener)');
    expect(removeRetry).toBeGreaterThan(drop.indexOf('states.remove(view)'));
    // the close order of the applied setup is unchanged
    const order = ['state?.token?.close()', 'state?.stopObserving?.invoke()', 'flowUiManager?.clearFlowView(view)'];
    const positions = order.map(s => drop.indexOf(s));
    expect(positions.every(p => p > removeRetry)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('installs no view model store owner of its own', () => {
    expect(kotlin).not.toContain('HostViewModelStoreOwner');
    expect(kotlin).not.toContain('setViewTreeViewModelStoreOwner');
    expect(kotlin).not.toContain('ViewModelStore()');
  });
});
