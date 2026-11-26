import React, { RefObject, useLayoutEffect } from 'react';
import TestRenderer, { act } from 'react-test-renderer';

// Mock the subscription factory so we can assert on call count + captured args
// without touching the native bridge.
jest.mock('./create-flow-event-handlers', () => ({
  createFlowEventHandlers: jest.fn(() => jest.fn()),
}));

import { useFlowEventSubscription } from './use-flow-event-subscription';
import { createFlowEventHandlers } from './create-flow-event-handlers';
import type { FlowEventHandlers } from './types';
import { adapty } from '@/adapty-instance';
import { Log } from '@/logger';

const mockCreate = createFlowEventHandlers as jest.MockedFunction<
  typeof createFlowEventHandlers
>;

// Host-less harness: returns null, so no native component is needed.
function Harness(props: {
  handlers: Partial<FlowEventHandlers>;
  viewId: string;
}): null {
  useFlowEventSubscription(props.handlers, props.viewId);
  return null;
}

const el = (handlers: Partial<FlowEventHandlers>, viewId: string) =>
  React.createElement(Harness, { handlers, viewId });

describe('useFlowEventSubscription', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('subscribes once across re-renders with new handler identities', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(el({ onAppeared: () => false }, 'v1'));
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);

    // New inline identity for onAppeared on every update.
    act(() => {
      renderer.update(el({ onAppeared: () => false }, 'v1'));
    });
    act(() => {
      renderer.update(el({ onAppeared: () => false }, 'v1'));
    });

    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('passes a full set of handler wrappers (one per default handler)', () => {
    act(() => {
      TestRenderer.create(el({}, 'v1'));
    });
    const passed = mockCreate.mock.calls[0]![0];
    expect(Object.keys(passed)).toHaveLength(21);
    expect(typeof passed.onCloseButtonPress).toBe('function');
  });

  it('invokes the latest handler identity via the ref', () => {
    const first = jest.fn(() => false);
    const second = jest.fn(() => false);

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(el({ onAppeared: first }, 'v1'));
    });
    const passed = mockCreate.mock.calls[0]![0]; // wrapper captured at mount

    act(() => {
      renderer.update(el({ onAppeared: second }, 'v1'));
    });

    (passed.onAppeared as () => boolean)();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('forwards call arguments to the live handler', () => {
    const handler = jest.fn(() => false);
    act(() => {
      TestRenderer.create(el({ onPurchaseCompleted: handler }, 'v1'));
    });
    const passed = mockCreate.mock.calls[0]![0];

    (passed.onPurchaseCompleted as (arg: { type: string }) => boolean)({
      type: 'user_cancelled',
    });
    expect(handler).toHaveBeenCalledWith({ type: 'user_cancelled' });
  });

  it('forwards the appeared view (with locale) to the live handler', () => {
    const handler = jest.fn(() => false);
    act(() => {
      TestRenderer.create(el({ onAppeared: handler }, 'v1'));
    });
    const passed = mockCreate.mock.calls[0]![0];

    (passed.onAppeared as (view: { id: string; locale?: string }) => boolean)({
      id: 'view-1',
      locale: 'es',
    });

    expect(handler).toHaveBeenCalledWith({ id: 'view-1', locale: 'es' });
  });

  it('falls back to the DEFAULT handler when a prop is omitted', () => {
    act(() => {
      TestRenderer.create(el({}, 'v1'));
    });
    const passed = mockCreate.mock.calls[0]![0];
    // DEFAULT onCloseButtonPress returns true.
    expect((passed.onCloseButtonPress as () => boolean)()).toBe(true);
  });

  it('preserves the async onRequestPermission return value', async () => {
    const handler = jest.fn(async () => ({
      status: 'denied' as const,
      detail: 'from-test',
    }));
    act(() => {
      TestRenderer.create(el({ onRequestPermission: handler }, 'v1'));
    });
    const passed = mockCreate.mock.calls[0]![0];

    await expect(
      (
        passed.onRequestPermission as () => Promise<{
          status: string;
          detail?: string;
        }>
      )(),
    ).resolves.toEqual({ status: 'denied', detail: 'from-test' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('re-subscribes when viewId changes', () => {
    const unsubscribe = jest.fn();
    mockCreate.mockReturnValue(unsubscribe);

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(el({}, 'v1'));
    });
    act(() => {
      renderer.update(el({}, 'v2'));
    });

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate.mock.calls[1]![1]).toBe('v2');
  });

  it('subscribes in the layout phase', () => {
    let callsInLayout: number | undefined;
    function LayoutProbe(): null {
      useFlowEventSubscription({}, 'v1');
      useLayoutEffect(() => {
        callsInLayout = mockCreate.mock.calls.length;
      }, []);
      return null;
    }

    act(() => {
      TestRenderer.create(React.createElement(LayoutProbe));
    });

    expect(callsInLayout).toBe(1);
  });

  it('exposes the committed view id and clears it on unmount', () => {
    const unsubscribe = jest.fn();
    mockCreate.mockReturnValue(unsubscribe);
    let idRef: RefObject<string | null> | undefined;
    function RefHarness(props: { viewId: string }): null {
      idRef = useFlowEventSubscription({}, props.viewId);
      return null;
    }

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(RefHarness, { viewId: 'v1' }),
      );
    });
    expect(idRef?.current).toBe('v1');

    act(() => {
      renderer.update(React.createElement(RefHarness, { viewId: 'v2' }));
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(idRef?.current).toBe('v2');

    const ref = idRef;
    act(() => {
      renderer.unmount();
    });
    expect(ref?.current).toBeNull();
  });

  it('keeps the id non-null for a sibling layout effect during a re-render', () => {
    const shared: { ref?: RefObject<string | null> } = {};
    const seen: (string | null | undefined)[] = [];
    function Sibling(_props: { tick: number }): null {
      useLayoutEffect(() => {
        seen.push(shared.ref?.current);
      });
      return null;
    }
    function RefHarness(props: { viewId: string }): null {
      shared.ref = useFlowEventSubscription({}, props.viewId);
      return null;
    }
    const tree = (tick: number) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Sibling, { tick }),
        React.createElement(RefHarness, { viewId: 'v1' }),
      );

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(tree(0));
    });
    act(() => {
      renderer.update(tree(1));
    });

    expect(seen[seen.length - 1]).toBe('v1');
  });

  it('clears the id while hidden by <Activity> and restores the latest on show', () => {
    let idRef: RefObject<string | null> | undefined;
    function RefHarness(props: { viewId: string }): null {
      idRef = useFlowEventSubscription({}, props.viewId);
      return null;
    }
    const tree = (mode: 'visible' | 'hidden', viewId: string) =>
      React.createElement(React.Activity, {
        mode,
        children: React.createElement(RefHarness, { viewId }),
      });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(tree('visible', 'v1'));
    });
    expect(idRef?.current).toBe('v1');

    act(() => {
      renderer.update(tree('hidden', 'v1'));
    });
    expect(idRef?.current).toBeNull();

    act(() => {
      renderer.update(tree('hidden', 'v2'));
    });
    expect(idRef?.current).toBeNull();

    act(() => {
      renderer.update(tree('visible', 'v2'));
    });
    expect(idRef?.current).toBe('v2');
  });

  it('calls the latest committed handler', () => {
    const h1 = jest.fn();
    const h2 = jest.fn();

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(el({ onError: h1 }, 'v1'));
    });
    act(() => {
      renderer.update(el({ onError: h2 }, 'v1'));
    });
    const passed = mockCreate.mock.calls[0]![0];

    (passed.onError as (error: unknown) => void)(new Error('boom'));
    expect(h2).toHaveBeenCalledTimes(1);
    expect(h1).not.toHaveBeenCalled();
  });

  it('falls back to the DEFAULT handler for a viewId that is no longer committed', () => {
    const onCloseButtonPress = jest.fn(() => false);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(el({ onCloseButtonPress }, 'v1'));
    });
    const oldWrappers = mockCreate.mock.calls[0]![0];
    act(() => {
      renderer.update(el({ onCloseButtonPress }, 'v2'));
    });
    const newWrappers = mockCreate.mock.calls[1]![0];

    // DEFAULT onCloseButtonPress returns true
    expect((oldWrappers.onCloseButtonPress as () => boolean)()).toBe(true);
    expect(onCloseButtonPress).not.toHaveBeenCalled();
    expect((newWrappers.onCloseButtonPress as () => boolean)()).toBe(false);
    expect(onCloseButtonPress).toHaveBeenCalledTimes(1);
  });
});

describe('useFlowEventSubscription: commit-published handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Renders the harness and, when `suspend`, a sibling that suspends after it
  function App(props: {
    handlers: Partial<FlowEventHandlers>;
    viewId: string;
    suspend: Promise<void> | null;
  }) {
    return React.createElement(
      React.Suspense,
      { fallback: null },
      el(props.handlers, props.viewId),
      props.suspend
        ? React.createElement(Suspender, { promise: props.suspend })
        : null,
    );
  }
  function Suspender({ promise }: { promise: Promise<void> }): null {
    React.use(promise);
    return null;
  }

  it.each([
    ['the same id', 'v1'],
    ['a new id', 'v2'],
  ])(
    'keeps the committed handlers while a transition to %s is suspended',
    async (_label, nextId) => {
      const first = jest.fn(() => false);
      const next = jest.fn(() => false);
      const pending = new Promise<void>(() => undefined);

      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(
          React.createElement(App, {
            handlers: { onAppeared: first },
            viewId: 'v1',
            suspend: null,
          }),
        );
      });
      const committed = mockCreate.mock.calls[0]![0];

      await act(async () => {
        React.startTransition(() => {
          renderer.update(
            React.createElement(App, {
              handlers: { onAppeared: next },
              viewId: nextId,
              suspend: pending,
            }),
          );
        });
      });
      // The transition did not commit: still one subscription for v1
      expect(mockCreate).toHaveBeenCalledTimes(1);

      (committed.onAppeared as (view: { id: string }) => boolean)({ id: 'v1' });
      expect(first).toHaveBeenCalledTimes(1);
      expect(next).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    },
  );

  it('skips user handlers and default UI actions for a stale id', async () => {
    const openWebUrl = jest
      .spyOn(adapty, 'openWebUrl')
      .mockResolvedValue(undefined);
    const requestAppReview = jest
      .spyOn(adapty, 'requestAppReview')
      .mockResolvedValue(undefined);
    const warn = jest.spyOn(Log, 'warn').mockImplementation(() => undefined);

    const user = {
      onUrlPress: jest.fn(() => false),
      onRequestAppReview: jest.fn(() => false),
      onRequestPermission: jest.fn(async () => ({
        status: 'granted' as const,
      })),
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(el(user, 'v1'));
    });
    const stale = mockCreate.mock.calls[0]![0];
    act(() => {
      renderer.update(el(user, 'v2'));
    });

    expect(stale.onUrlPress!('https://adapty.io', 'browser_out_app')).toBe(
      false,
    );
    expect(stale.onRequestAppReview!()).toBe(false);
    await expect(
      stale.onRequestPermission!('camera' as never, undefined as never),
    ).resolves.toEqual({ status: 'denied' });
    expect(
      stale.onObserverPurchaseInitiated!(
        {} as never,
        () => undefined,
        () => undefined,
      ),
    ).toBe(false);

    Object.values(user).forEach(fn => expect(fn).not.toHaveBeenCalled());
    expect(openWebUrl).not.toHaveBeenCalled();
    expect(requestAppReview).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    // Without user handlers the committed id still runs the defaults
    const fresh = mockCreate.mock.calls[1]![0];
    act(() => {
      renderer.update(el({}, 'v2'));
    });
    fresh.onUrlPress!('https://adapty.io', 'browser_out_app');
    expect(openWebUrl).toHaveBeenCalledTimes(1);
  });

  it('treats every id as stale after unmount', () => {
    const onCloseButtonPress = jest.fn(() => false);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(el({ onCloseButtonPress }, 'v1'));
    });
    const wrappers = mockCreate.mock.calls[0]![0];
    act(() => renderer.unmount());

    expect((wrappers.onCloseButtonPress as () => boolean)()).toBe(true);
    expect(onCloseButtonPress).not.toHaveBeenCalled();
  });
});

describe('useFlowEventSubscription: committed id across commits', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  type Probe = (committedId: string | null) => void;

  function IdHarness(props: {
    handlers: Partial<FlowEventHandlers>;
    viewId: string;
    probe: Probe;
  }) {
    const committedIdRef = useFlowEventSubscription(
      props.handlers,
      props.viewId,
    );
    return React.createElement(Sibling, {
      read: () => committedIdRef.current,
      probe: props.probe,
    });
  }
  // Child layout effects run before the parent's, so this reads the id as
  // left by the previous commit
  function Sibling(props: { read: () => string | null; probe: Probe }): null {
    React.useLayoutEffect(() => {
      props.probe(props.read());
    });
    return null;
  }

  const idEl = (
    handlers: Partial<FlowEventHandlers>,
    viewId: string,
    probe: Probe,
  ) => React.createElement(IdHarness, { handlers, viewId, probe });

  it('keeps the id and routes current-id events to user handlers during a same-id update', () => {
    const onAppeared = jest.fn(() => false);
    const seen: (string | null)[] = [];
    let wrappers: Partial<FlowEventHandlers> | undefined;
    const probe: Probe = id => {
      seen.push(id);
      // Event of the current id delivered inside the commit
      if (wrappers)
        (wrappers.onAppeared as (v: { id: string }) => boolean)({ id: 'x' });
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        idEl({ onAppeared }, 'v1', () => undefined),
      );
    });
    wrappers = mockCreate.mock.calls[0]![0];

    act(() => {
      renderer.update(idEl({ onAppeared }, 'v1', probe));
    });
    expect(seen).toEqual(['v1']);
    expect(onAppeared).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
  });

  it('clears the id when hidden by <Activity> and restores it when shown', () => {
    const onCloseButtonPress = jest.fn(() => false);
    let committed: (() => string | null) | undefined;
    function Capture(props: { viewId: string }) {
      const ref = useFlowEventSubscription(
        { onCloseButtonPress },
        props.viewId,
      );
      committed = () => ref.current;
      return null;
    }
    const activity = (mode: 'visible' | 'hidden') =>
      React.createElement(React.Activity, {
        mode,
        children: React.createElement(Capture, { viewId: 'v1' }),
      });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(activity('visible'));
    });
    const wrappers = mockCreate.mock.calls[0]![0];
    expect(committed!()).toBe('v1');

    act(() => renderer.update(activity('hidden')));
    expect(committed!()).toBeNull();
    expect((wrappers.onCloseButtonPress as () => boolean)()).toBe(true);
    expect(onCloseButtonPress).not.toHaveBeenCalled();

    act(() => renderer.update(activity('visible')));
    expect(committed!()).toBe('v1');
    act(() => renderer.unmount());
    expect(committed!()).toBeNull();
  });
});
