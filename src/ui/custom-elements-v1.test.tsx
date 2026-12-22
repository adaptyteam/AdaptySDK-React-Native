import React, { createRef, Profiler, useEffect, useLayoutEffect } from 'react';
import { TurboModuleRegistry, View } from 'react-native';
import renderer, {
  act,
  ReactTestInstance,
  ReactTestRenderer,
} from 'react-test-renderer';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID,
  type SlotOfferV1,
  type SlotRecordV1,
  type SlotSetV1,
} from '@adapty/core';
import type { AdaptyFlow } from '@/types';
import { Log, LogScope } from '@/logger';
import type {
  AdaptyCustomElementProps,
  AdaptyCustomElements,
} from './custom-elements-types';
import type {
  AdaptyFlowMessageValue,
  NativeAdaptyFlowViewProps,
} from './types';

jest.mock('@/coders/factory', () => ({
  coderFactory: {
    createFlowCoder: () => ({
      encode: (flow: { id: string; version: number }) => ({ ...flow }),
    }),
    createUiCreateFlowViewParamsCoder: () => ({
      encode: (params: Record<string, unknown>) => ({ ...params }),
    }),
  },
}));

jest.mock('@/utils', () => ({
  ...jest.requireActual('@/utils'),
  shouldEnableMock: () => false,
}));

// Same marker format as the real module (pinned in native-components.test.ts)
jest.mock('./native-components', () => ({
  AdaptyFlowViewHost: 'AdaptyFlowView',
  customElementSlotMarker: (epoch: number, handle: string, token: number) =>
    `${epoch}:${handle}:${token}`,
}));

type Listener = (data: unknown) => void;
const mockListeners = new Map<string, Set<Listener>>();
const mockLog: string[] = [];
const mockRawOptions: [string, unknown][] = [];

jest.mock('@/bridge', () => {
  const add = (
    event: string,
    cb: (data: unknown) => void,
    options?: unknown,
  ) => {
    mockRawOptions.push([event, options]);
    mockLog.push(`subscribe:${event}`);
    const set = mockListeners.get(event) ?? new Set();
    mockListeners.set(event, set);
    set.add(cb);
    return {
      remove: () => {
        mockLog.push(`unsubscribe:${event}`);
        set.delete(cb);
      },
    };
  };
  return {
    $bridge: {
      addEventListener: add,
      addRawEventListener: add,
      request: jest.fn(async () => true),
    },
  };
});

import { $bridge } from '@/bridge';
import { AdaptyFlowView, type AdaptyFlowViewRef } from './AdaptyFlowView';
import {
  compareSlotSets,
  customElementsProtocol,
  mergeSlotSet,
  parseSlotSet,
  resetCustomElementsProtocol,
  customElementsTraceState,
  resubscribeCustomElements,
  setCustomElementsTraceObserver,
  slotKeyV1,
  type CustomElementsTraceDelivery,
  type CustomElementsTraceEvent,
} from './custom-elements-v1';

const EVENT = FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID;
const SUBSCRIBE = 'adapty_ui_subscribe_custom_elements';
const UNSUBSCRIBE = 'adapty_ui_unsubscribe_custom_elements';
const SEND = 'adapty_ui_send_custom_element_message';
const SURRENDER = 'adapty_ui_surrender_custom_element';

// Wire fixtures of @adapty/core (AdaptySDK-JS-Core fixtures/custom-elements-v1)
const FIXTURES = path.join(
  __dirname,
  '../__tests__/fixtures/custom-elements-v1',
);
const fixture = <T,>(name: string): T =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8')) as T;
type EventFixture = { snapshot: SlotSetV1 };
type RpcFixture = {
  request: Record<string, unknown>;
  response: Record<string, unknown>;
};

// ---- fake native module ----

type PendingSubscribe = {
  viewId: string;
  subscriptionId: string;
  resolve: (raw: string) => void;
  reject: (error: unknown) => void;
};

let subscribes: PendingSubscribe[];
let constants: Record<string, unknown>;
let sendResponse: () => Promise<string>;
const mockGetConstants = jest.fn(() => constants);
const mockHandle = jest.fn(
  (method: string, params: { args: string }): Promise<string> => {
    const args = JSON.parse(params.args) as Record<string, unknown>;
    mockLog.push(`handle:${method}`);
    switch (method) {
      case SUBSCRIBE:
        return new Promise((resolve, reject) => {
          subscribes.push({
            viewId: args['view_id'] as string,
            subscriptionId: args['subscription_id'] as string,
            resolve,
            reject,
          });
        });
      case UNSUBSCRIBE:
        return Promise.resolve(JSON.stringify({ success: true }));
      case SEND:
        return sendResponse();
      case SURRENDER:
        return Promise.resolve(JSON.stringify({ success: true }));
      default:
        return Promise.resolve('{}');
    }
  },
);
const getModule = TurboModuleRegistry.get as jest.Mock;

const requests = (method: string) =>
  mockHandle.mock.calls
    .filter(([name]) => name === method)
    .map(([, params]) => JSON.parse(params.args) as Record<string, unknown>);

// ---- rendering ----

const flowA = (): AdaptyFlow =>
  ({ id: 'a', version: 1 }) as unknown as AdaptyFlow;
const flowB = (): AdaptyFlow =>
  ({ id: 'b', version: 1 }) as unknown as AdaptyFlow;

let rendered: AdaptyCustomElementProps[];
let mounts: number;
let unmounts: number;
const Card: React.FC<AdaptyCustomElementProps> = props => {
  rendered.push(props);
  useEffect(() => {
    mounts += 1;
    return () => {
      unmounts += 1;
    };
  }, []);
  return <View />;
};
const CARDS: AdaptyCustomElements = { review_card: Card };

let tree: ReactTestRenderer | undefined;
let commits: number;

// StrictMode stays the root: the test renderer double-invokes effects only then
const render = async (element: React.ReactElement) => {
  const profile = (child: React.ReactNode) => (
    <Profiler id="flow" onRender={() => (commits += 1)}>
      {child}
    </Profiler>
  );
  const profiled =
    element.type === React.StrictMode ? (
      <React.StrictMode>
        {profile((element.props as { children: React.ReactNode }).children)}
      </React.StrictMode>
    ) : (
      profile(element)
    );
  await act(async () => {
    if (tree) tree.update(profiled);
    else tree = renderer.create(profiled);
  });
};

const view = (
  props: Partial<React.ComponentProps<typeof AdaptyFlowView>> = {},
) => (
  <AdaptyFlowView
    params={{ preferredLocales: [] }}
    flow={flowA()}
    customElements={CARDS}
    {...props}
  />
);

const hosts = () => tree!.root.findAllByType('AdaptyFlowView' as never);
const hostProps = (index = 0) =>
  hosts()[index]!.props as NativeAdaptyFlowViewProps;
const hostViewId = (index = 0) => hostProps(index).viewId;

const slotNodes = (root?: ReactTestInstance): ReactTestInstance[] =>
  (root ?? tree!.root).findAll(
    node =>
      node.type === ('View' as never) &&
      typeof node.props['nativeID'] === 'string',
  );
const nativeIds = (root?: ReactTestInstance) =>
  slotNodes(root).map(node => node.props['nativeID'] as string);
const lastProps = () => rendered[rendered.length - 1]!;
const listenerCount = (event: string) => mockListeners.get(event)?.size ?? 0;

// ---- wire builders ----

const baseSlot = (): SlotRecordV1 =>
  fixture<EventFixture>('event-first-offer').snapshot.slots[0]!;
const slot = (overrides: Partial<SlotRecordV1> = {}): SlotRecordV1 => ({
  ...baseSlot(),
  ...overrides,
});
const offer = (overrides: Partial<SlotOfferV1> = {}): SlotOfferV1 => ({
  ...baseSlot().offer!,
  ...overrides,
});
const slotSet = (
  epoch: number | null,
  version: number,
  slots: SlotRecordV1[],
  viewId = hostViewId(),
): SlotSetV1 => ({ view_id: viewId, epoch, version, slots });
// Fixture snapshot addressed to the mounted view
const fixtureSet = (name: string, viewId = hostViewId()): SlotSetV1 => ({
  ...fixture<EventFixture>(name).snapshot,
  view_id: viewId,
});

// A malformed fixture must also be newer than the mounted (1, 3), else it is
// only stale; an out-of-range version (counter overflow) is the malformation
const newerThanMounted = (set: SlotSetV1): SlotSetV1 =>
  Number.isSafeInteger(set.version) && set.version <= 3
    ? { ...set, version: 99 }
    : set;

const lastSubscribe = () => subscribes[subscribes.length - 1]!;

const reply = async (index: number, snapshot: unknown) => {
  const pending = subscribes[index]!;
  await act(async () => {
    pending.resolve(
      JSON.stringify({
        success: { subscription_id: pending.subscriptionId, snapshot },
      }),
    );
  });
};

const emitSet = async (
  snapshot: unknown,
  subscriptionId = lastSubscribe().subscriptionId,
) => {
  await act(async () => {
    const raw = JSON.stringify({
      id: EVENT,
      subscription_id: subscriptionId,
      snapshot,
    });
    mockListeners.get(EVENT)?.forEach(cb => cb(raw));
  });
};

// Mounts a custom element flow and answers its subscribe with `snapshot`
const mountWith = async (
  snapshot: (viewId: string) => SlotSetV1,
  element = view(),
) => {
  await render(element);
  await reply(subscribes.length - 1, snapshot(lastSubscribe().viewId));
};

beforeEach(() => {
  tree = undefined;
  commits = 0;
  subscribes = [];
  rendered = [];
  mounts = 0;
  unmounts = 0;
  mockListeners.clear();
  mockLog.length = 0;
  mockRawOptions.length = 0;
  mockHandle.mockClear();
  mockGetConstants.mockClear();
  ($bridge.request as unknown as jest.Mock).mockClear();
  constants = { customElementsProtocol: 1 };
  sendResponse = async () => JSON.stringify({ success: true });
  getModule.mockImplementation(() => ({
    handle: mockHandle,
    getConstants: mockGetConstants,
  }));
  resetCustomElementsProtocol();
});

afterEach(async () => {
  if (tree) await act(async () => tree!.unmount());
});

describe('custom elements v1: protocol selection and first commit', () => {
  it.each([
    ['without a map', undefined],
    ['with an empty map', {}],
  ])('ordinaryFlowStartsNoSession (%s)', async (_name, customElements) => {
    await render(view({ customElements }));

    expect(hosts()).toHaveLength(1);
    expect(commits).toBe(1);
    expect('customElementTypes' in hostProps()).toBe(false);
    expect(mockHandle).not.toHaveBeenCalled();
    expect(mockGetConstants).not.toHaveBeenCalled();
    expect(listenerCount(EVENT)).toBe(0);
    expect(listenerCount('flow_view_did_appear')).toBe(1);
  });

  it('customFlowHostInFirstCommit', async () => {
    await render(view({ style: { flex: 1 }, testID: 'flow' }));

    // Subscribe still unanswered: the host is from the first commit
    expect(subscribes).toHaveLength(1);
    expect(hosts()).toHaveLength(1);
    expect(commits).toBe(1);
    expect(hostProps().customElementTypes).toEqual(['review_card']);
    expect(hostProps().style).toEqual([{ flex: 1 }, { direction: 'ltr' }]);
    expect(hostProps().testID).toBe('flow');

    // Listener first, then subscribe with a fresh id for this view
    expect(mockLog.indexOf(`subscribe:${EVENT}`)).toBeLessThan(
      mockLog.indexOf(`handle:${SUBSCRIBE}`),
    );
    expect(requests(SUBSCRIBE)).toEqual([
      {
        method: SUBSCRIBE,
        view_id: hostViewId(),
        subscription_id: expect.any(String),
      },
    ]);
    expect(slotNodes()).toHaveLength(0);
  });

  it('originBoundaryOverridesUserDirection', async () => {
    const userStyle = { direction: 'rtl' as const };
    await render(view({ style: userStyle }));

    expect(hostProps().style).toEqual([userStyle, { direction: 'ltr' }]);
  });

  it('originBoundaryWithoutUserStyle', async () => {
    await render(view());

    expect(hostProps().style).toEqual([undefined, { direction: 'ltr' }]);
  });

  it.each<[string, () => void]>([
    [
      'no getConstants',
      () => getModule.mockImplementation(() => ({ handle: mockHandle })),
    ],
    ['no constant', () => (constants = {})],
    ['a null constant', () => (constants = { customElementsProtocol: null })],
    ['an unknown protocol', () => (constants = { customElementsProtocol: 2 })],
  ])('protocolNullIsAnOrdinaryFlow (%s)', async (_name, setup) => {
    setup();
    await render(view({ children: <View testID="caller" /> }));

    // No custom element path at all: the flow of dev, caller children forwarded
    expect(hosts()).toHaveLength(1);
    expect('customElementTypes' in hostProps()).toBe(false);
    expect(
      tree!.root.findAll(node => node.props['testID'] === 'caller'),
    ).toHaveLength(1);
    expect(mockLog.filter(entry => entry.startsWith('handle:'))).toEqual([]);
    expect(listenerCount(EVENT)).toBe(0);
    expect(requests(SUBSCRIBE)).toEqual([]);
  });

  it('reads the protocol once per runtime and keeps it for later presentations', async () => {
    expect(customElementsProtocol()).toBe(1);
    constants = {};
    expect(customElementsProtocol()).toBe(1);
    await render(
      <>
        {view()}
        {view({ flow: flowB() })}
      </>,
    );
    expect(mockGetConstants).toHaveBeenCalledTimes(1);
    expect(requests(SUBSCRIBE)).toHaveLength(2);
  });

  it('reads a constant exposed as a module property (legacy interop)', () => {
    getModule.mockImplementation(() => ({
      handle: mockHandle,
      customElementsProtocol: 1,
    }));
    expect(customElementsProtocol()).toBe(1);
  });

  it('resolves null when the module is missing or getConstants throws', () => {
    getModule.mockImplementation(() => null);
    expect(customElementsProtocol()).toBeNull();
    resetCustomElementsProtocol();
    getModule.mockImplementation(() => ({
      handle: mockHandle,
      getConstants: () => {
        throw new Error('boom');
      },
    }));
    expect(customElementsProtocol()).toBeNull();
  });

  it('renders only slots in a custom element flow, without caller children', async () => {
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      view({ children: <View testID="loading" /> }),
    );
    expect(nativeIds()).toEqual(['1:h1:7']);
    expect(
      tree!.root.findAll(node => node.props['testID'] === 'loading'),
    ).toHaveLength(0);
  });

  it('serves the ref from the first commit', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    await render(view({ ref }));
    await ref.current!.sendAppMessage({ a: 1 });
    const body = JSON.parse(
      (
        ($bridge.request as unknown as jest.Mock).mock.calls[0] as unknown[]
      )[1] as string,
    ) as Record<string, unknown>;
    expect(body['id']).toBe(hostViewId());
  });
});

describe('custom elements v1: snapshot store', () => {
  it('appliesInitialSet', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));

    expect(nativeIds()).toEqual(['1:h1:7']);
    expect(lastProps()).toMatchObject({
      id: 'r',
      type: 'review_card',
      payload: { variant: 'compact' },
      rawPayload: '{"variant":"compact"}',
      strings: { title: 'Reviews' },
      bindings: { rating: 4, comment: null },
      assets: { accent: { type: 'color', value: '#334455FF' } },
      constraints: { maxWidth: 240 },
    });
    expect(mounts).toBe(1);
  });

  it('applies an event that arrives before the subscribe reply', async () => {
    await render(view());
    await emitSet(fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['1:h1:7']);
  });

  it('olderSnapshotIgnored', async () => {
    await render(view());
    // Event v3 first, then the reply of an older state v2
    await emitSet(fixtureSet('event-first-offer'));
    await reply(
      0,
      slotSet(1, 2, [slot({ offer: offer({ token: 6, max_width: 100 }) })]),
    );
    expect(nativeIds()).toEqual(['1:h1:7']);

    // A newer epoch wins regardless of version; the old epoch never returns
    await emitSet(fixtureSet('event-epoch-replaced'));
    await emitSet(slotSet(1, 99, [slot({ handle: 'h9' })]));
    await emitSet(slotSet(null, 0, []));
    expect(nativeIds()).toEqual(['2:h1:1']);
  });

  it('duplicateSnapshotDoesNotRemount', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const node = slotNodes()[0];
    const renders = rendered.length;

    await emitSet(fixtureSet('event-first-offer'));
    await emitSet(fixtureSet('event-first-offer'));

    expect(slotNodes()[0]).toBe(node);
    expect(rendered).toHaveLength(renders);
    expect(mounts).toBe(1);
  });

  it('epochChangeClearsRetiredSlots', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const oldSend = lastProps().sendMessage;

    await emitSet(fixtureSet('event-epoch-replaced'));
    expect(nativeIds()).toEqual(['2:h1:1']);
    expect(mounts).toBe(2);
    expect(unmounts).toBe(1);

    mockHandle.mockClear();
    await expect(oldSend({ a: 1 })).resolves.toBe(false);
    expect(mockHandle).not.toHaveBeenCalled();

    await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(true);
    expect(requests(SEND)).toEqual([
      expect.objectContaining({ epoch: 2, handle: 'h1' }),
    ]);

    // Host closed without a replacement: empty set under its own epoch
    await emitSet(slotSet(2, 2, []));
    expect(nativeIds()).toEqual([]);
  });

  describe('malformedSetKeepsLastValidAndReportsFallback', () => {
    it.each([
      'event-duplicate-handle.invalid',
      'event-bad-handle-charset.invalid',
      'event-counter-overflow.invalid',
    ])('%s', async name => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await mountWith(id => fixtureSet('event-first-offer', id));

        // Newer than the mounted (1, 3), else it is only a stale delivery
        await emitSet(newerThanMounted(fixtureSet(name)));

        // Reported; the rendered slot is surrendered and leaves the tree
        expect(warn).toHaveBeenCalledTimes(1);
        expect(requests(SURRENDER)).toEqual([
          {
            method: SURRENDER,
            view_id: hostViewId(),
            epoch: 1,
            handle: 'h1',
          },
        ]);
        expect(nativeIds()).toEqual([]);
        expect(unmounts).toBe(1);
        // The subscription stays
        expect(requests(UNSUBSCRIBE)).toEqual([]);
        expect(listenerCount(EVENT)).toBe(1);

        // The last valid set stays the ordering reference
        await emitSet(slotSet(1, 2, [slot({ handle: 'h2' })]));
        expect(nativeIds()).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    it('an unidentifiable subscribe reply keeps the rendered slots and resubscribes', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(fixtureSet('event-first-offer'));
        // A late reply whose epoch cannot be ordered: nothing proves it newer
        await reply(0, {
          view_id: hostViewId(),
          epoch: 'A',
          version: 1,
          slots: [],
        });

        expect(warn).toHaveBeenCalledTimes(1);
        expect(requests(SURRENDER)).toEqual([]);
        expect(nativeIds()).toEqual(['1:h1:7']);
        expect(requests(UNSUBSCRIBE)).toEqual([]);
        // Same subscription asked again for its snapshot
        expect(subscribes).toHaveLength(2);
        expect(subscribes[1]!.subscriptionId).toBe(
          subscribes[0]!.subscriptionId,
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('a malformed set before any valid one surrenders nothing', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(fixtureSet('event-duplicate-handle.invalid'));
        expect(warn).toHaveBeenCalledTimes(1);
        expect(requests(SURRENDER)).toEqual([]);
        await emitSet(fixtureSet('event-first-offer'));
        expect(nativeIds()).toEqual(['1:h1:7']);
      } finally {
        warn.mockRestore();
      }
    });

    it('surrenderedHandleIsNotRenderedAndCannotSend', async () => {
      await mountWith(id => fixtureSet('event-first-offer', id));
      const send = lastProps().sendMessage;

      await emitSet(fixtureSet('event-duplicate-handle.invalid'));
      expect(slotNodes()).toHaveLength(0);
      expect(unmounts).toBe(1);

      await expect(send({ a: 1 })).resolves.toBe(false);
      expect(requests(SEND)).toEqual([]);
    });

    it('laterValidSetRendersNewHandlesAfterMalformed', async () => {
      await mountWith(id =>
        slotSet(1, 3, [slot(), slot({ handle: 'h2', offer: null })], id),
      );
      expect(nativeIds()).toEqual(['1:h1:7']);

      await emitSet(fixtureSet('event-duplicate-handle.invalid'));
      // Only rendered slots are surrendered: h2 had no offer yet
      expect(requests(SURRENDER)).toEqual([
        expect.objectContaining({ handle: 'h1' }),
      ]);

      await emitSet(
        slotSet(1, 9, [
          slot({ handle: 'h2', offer: offer({ token: 4 }) }),
          slot({ handle: 'h3', custom_id: 'q', offer: offer({ token: 5 }) }),
        ]),
      );
      expect(nativeIds()).toEqual(['1:h2:4', '1:h3:5']);
      await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(true);
      expect(requests(SEND)).toEqual([
        expect.objectContaining({ epoch: 1, handle: 'h3' }),
      ]);
    });

    it('surrenderedHandleReappearingStaysUnrendered', async () => {
      const activity = (mode: 'visible' | 'hidden') => (
        <React.Activity mode={mode}>{view()}</React.Activity>
      );
      await mountWith(
        id => fixtureSet('event-first-offer', id),
        activity('visible'),
      );
      await emitSet(fixtureSet('event-duplicate-handle.invalid'));

      // Same (epoch, handle) with a new offer and new content: still surrendered
      await emitSet(
        slotSet(1, 9, [
          slot({
            offer: offer({ token: 8 }),
            content_version: 2,
            context: { ...baseSlot().context, bindings: { rating: 5 } },
          }),
        ]),
      );
      expect(nativeIds()).toEqual([]);

      // Also after a re-subscribe of the same view
      await render(activity('hidden'));
      await render(activity('visible'));
      await reply(1, slotSet(1, 10, [slot({ offer: offer({ token: 9 }) })]));
      expect(nativeIds()).toEqual([]);
      expect(requests(SURRENDER)).toHaveLength(1);

      // The same handle string under a new epoch is a new occurrence
      await emitSet(fixtureSet('event-epoch-replaced'));
      expect(nativeIds()).toEqual(['2:h1:1']);
    });
  });

  it.each<[string, (pending: PendingSubscribe) => void]>([
    [
      'an error reply',
      pending =>
        pending.resolve(
          JSON.stringify({ error: { adapty_code: 0, message: 'x' } }),
        ),
    ],
    ['a rejected call', pending => pending.reject(new Error('native'))],
  ])('%s keeps the host and logs', async (_name, fail) => {
    const warn = jest.spyOn(Log, 'warn');
    try {
      await render(view());
      await act(async () => fail(subscribes[0]!));
      expect(hosts()).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(requests(SURRENDER)).toEqual([]);
      // A later event still applies
      await emitSet(fixtureSet('event-first-offer'));
      expect(nativeIds()).toEqual(['1:h1:7']);
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores events of another subscription', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet(fixtureSet('event-epoch-replaced'), 'other');
    expect(nativeIds()).toEqual(['1:h1:7']);
  });

  it('unmountBeforeSubscribeResponseUnsubscribes', async () => {
    await render(view());
    const { subscriptionId } = lastSubscribe();
    await act(async () => tree!.unmount());
    tree = undefined;
    expect(listenerCount(EVENT)).toBe(0);

    await act(async () => {
      subscribes[0]!.resolve(
        JSON.stringify({
          success: {
            subscription_id: subscriptionId,
            snapshot: fixtureSet('event-first-offer', subscribes[0]!.viewId),
          },
        }),
      );
    });
    expect(requests(UNSUBSCRIBE)).toEqual([
      { method: UNSUBSCRIBE, subscription_id: subscriptionId },
    ]);
  });

  it('unsubscribes on unmount after the reply', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const { subscriptionId } = lastSubscribe();
    await act(async () => tree!.unmount());
    tree = undefined;
    expect(requests(UNSUBSCRIBE)).toEqual([
      { method: UNSUBSCRIBE, subscription_id: subscriptionId },
    ]);
    expect(requests(SURRENDER)).toEqual([]);
  });

  it('strictModeLeavesOneSubscription', async () => {
    await render(<React.StrictMode>{view()}</React.StrictMode>);
    expect(subscribes).toHaveLength(2);
    expect(listenerCount(EVENT)).toBe(1);

    // The ended run's reply is not applied and its subscription is released
    await reply(0, fixtureSet('event-epoch-replaced'));
    expect(nativeIds()).toEqual([]);
    expect(requests(UNSUBSCRIBE)).toEqual([
      { method: UNSUBSCRIBE, subscription_id: subscribes[0]!.subscriptionId },
    ]);

    await reply(1, fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['1:h1:7']);
    expect(requests(SUBSCRIBE).length - requests(UNSUBSCRIBE).length).toBe(1);
  });

  it('re-subscribes on <Activity> show and keeps the slots of the same view', async () => {
    const activity = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}>{view()}</React.Activity>
    );
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      activity('visible'),
    );
    const node = slotNodes()[0];

    await render(activity('hidden'));
    expect(listenerCount(EVENT)).toBe(0);
    expect(requests(UNSUBSCRIBE)).toHaveLength(1);

    await render(activity('visible'));
    expect(subscribes).toHaveLength(2);
    expect(subscribes[1]!.subscriptionId).not.toBe(
      subscribes[0]!.subscriptionId,
    );
    expect(slotNodes()[0]).toBe(node);

    // Re-subscribe returns the newest set; the slot stays mounted
    const mountsAfterShow = mounts;
    await reply(1, slotSet(1, 4, [slot({ offer: offer({ token: 8 }) })]));
    expect(slotNodes()[0]).toBe(node);
    expect(nativeIds()).toEqual(['1:h1:8']);
    expect(mounts).toBe(mountsAfterShow);
  });

  it('re-subscribes with the same id when the app returns to the foreground', async () => {
    const appStateListeners = new Set<(status: string) => void>();
    // The module object itself: an `import *` namespace is a copy
    const RN = jest.requireMock<{ AppState?: unknown }>('react-native');
    const saved = RN.AppState;
    RN.AppState = {
      addEventListener: (_type: string, cb: (status: string) => void) => {
        appStateListeners.add(cb);
        return { remove: () => appStateListeners.delete(cb) };
      },
    };
    try {
      await mountWith(id => fixtureSet('event-first-offer', id));
      const { subscriptionId } = lastSubscribe();

      await act(async () => appStateListeners.forEach(cb => cb('background')));
      expect(subscribes).toHaveLength(1);

      await act(async () => appStateListeners.forEach(cb => cb('active')));
      expect(subscribes).toHaveLength(2);
      expect(subscribes[1]!.subscriptionId).toBe(subscriptionId);
      await reply(1, slotSet(1, 5, [slot({ offer: offer({ token: 9 }) })]));
      expect(nativeIds()).toEqual(['1:h1:9']);

      await act(async () => tree!.unmount());
      tree = undefined;
      expect(appStateListeners.size).toBe(0);
    } finally {
      RN.AppState = saved;
    }
  });

  it('starts from scratch for a new view id', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const oldId = hostViewId();
    const oldSubscription = lastSubscribe().subscriptionId;

    await render(view({ flow: flowB() }));
    expect(hostViewId()).not.toBe(oldId);
    expect(nativeIds()).toEqual([]);
    expect(lastSubscribe().viewId).toBe(hostViewId());
    expect(requests(UNSUBSCRIBE)).toEqual([
      { method: UNSUBSCRIBE, subscription_id: oldSubscription },
    ]);

    await reply(1, fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['1:h1:7']);
  });

  it('drops and releases a late reply of the previous view id', async () => {
    await render(view());
    const old = lastSubscribe();
    await render(view({ flow: flowB() }));
    expect(requests(UNSUBSCRIBE)).toEqual([]);

    await reply(0, fixtureSet('event-first-offer', old.viewId));
    expect(nativeIds()).toEqual([]);
    expect(requests(UNSUBSCRIBE)).toEqual([
      { method: UNSUBSCRIBE, subscription_id: old.subscriptionId },
    ]);
  });

  it('switching the map: empty → non-empty subscribes with the host at once, back to empty releases it', async () => {
    await render(view({ customElements: {} }));
    const ordinaryHost = hosts()[0];
    await render(view());
    expect(hosts()).toHaveLength(1);
    expect(hosts()[0]).not.toBe(ordinaryHost);
    expect(lastSubscribe().viewId).toBe(hostViewId());
    expect(listenerCount(EVENT)).toBe(1);
    await reply(0, fixtureSet('event-first-offer'));

    await render(view({ customElements: {} }));
    expect(listenerCount(EVENT)).toBe(0);
    expect(nativeIds()).toEqual([]);
    expect(requests(UNSUBSCRIBE)).toEqual([
      { method: UNSUBSCRIBE, subscription_id: subscribes[0]!.subscriptionId },
    ]);
  });

  it('passes the sorted map keys as a stable customElementTypes and keeps flowJson across snapshots', async () => {
    const Other = () => <View />;
    await render(view({ customElements: { b: Other, review_card: Card } }));
    const types = hostProps().customElementTypes;
    const flowJson = hostProps().flowJson;
    expect(types).toEqual(['b', 'review_card']);

    await reply(0, fixtureSet('event-first-offer'));
    await render(
      view({ customElements: { review_card: Card, b: () => null } }),
    );
    expect(hostProps().customElementTypes).toBe(types);
    expect(hostProps().flowJson).toBe(flowJson);
    expect(requests(SUBSCRIBE)).toHaveLength(1);
  });

  it('keeps two occurrences of one custom_id apart', async () => {
    await mountWith(id =>
      slotSet(
        1,
        1,
        [slot(), slot({ handle: 'h2', offer: offer({ token: 3 }) })],
        id,
      ),
    );
    expect(nativeIds()).toEqual(['1:h1:7', '1:h2:3']);
    expect(mounts).toBe(2);
    expect(rendered.map(p => p.id)).toEqual(['r', 'r']);
  });

  it('sameCustomIdOnTwoViewsIsIndependent', async () => {
    const PerView: React.FC<AdaptyCustomElementProps> = props => {
      rendered.push(props);
      return <View testID={`card-${String(props.bindings['rating'])}`} />;
    };
    const map = { review_card: PerView };
    await render(
      <>
        {view({ customElements: map })}
        {view({ customElements: map, flow: flowB() })}
      </>,
    );
    const [subA, subB] = subscribes;
    await reply(0, slotSet(1, 1, [slot()], subA!.viewId));
    await reply(
      1,
      slotSet(
        2,
        1,
        [slot({ context: { ...baseSlot().context, bindings: { rating: 2 } } })],
        subB!.viewId,
      ),
    );
    expect(nativeIds(hosts()[0])).toEqual(['1:h1:7']);
    expect(nativeIds(hosts()[1])).toEqual(['2:h1:7']);

    // A change for view A leaves view B alone
    await emitSet(
      slotSet(
        1,
        2,
        [
          slot({
            content_version: 2,
            context: { ...baseSlot().context, bindings: { rating: 5 } },
          }),
        ],
        subA!.viewId,
      ),
      subA!.subscriptionId,
    );
    expect(
      hosts()[0]!.findAll(n => n.props['testID'] === 'card-5'),
    ).toHaveLength(1);
    expect(
      hosts()[1]!.findAll(n => n.props['testID'] === 'card-2'),
    ).toHaveLength(1);

    // Sends are addressed to their own view and epoch
    const sendOf = (index: number) =>
      (hosts()[index]!.findByType(PerView).props as AdaptyCustomElementProps)
        .sendMessage;
    await sendOf(0)({ from: 'a' });
    await sendOf(1)({ from: 'b' });
    expect(requests(SEND)).toEqual([
      expect.objectContaining({
        view_id: subA!.viewId,
        epoch: 1,
        payload: { from: 'a' },
      }),
      expect.objectContaining({
        view_id: subB!.viewId,
        epoch: 2,
        payload: { from: 'b' },
      }),
    ]);
  });
});

describe('custom elements v1: structure sharing', () => {
  const prevSet = (): SlotSetV1 =>
    slotSet(1, 1, [slot(), slot({ handle: 'h2', custom_id: 'q' })], 'v1');
  const parsed = (set: SlotSetV1) => {
    const result = parseSlotSet(JSON.parse(JSON.stringify(set)), set.view_id);
    if (typeof result === 'string') throw new Error(result);
    return result;
  };

  it('unchangedSlotKeepsRecordIdentity', async () => {
    const prev = parsed(prevSet());
    const next = mergeSlotSet(
      prev,
      parsed(
        slotSet(
          1,
          2,
          [
            slot(),
            slot({
              handle: 'h2',
              custom_id: 'q',
              content_version: 2,
              context: { ...baseSlot().context, bindings: { rating: 1 } },
            }),
          ],
          'v1',
        ),
      ),
    );
    expect(next).not.toBe(prev);
    expect(next.slots[0]).toBe(prev.slots[0]);
    expect(next.slots[1]).not.toBe(prev.slots[1]);
    expect(next.slots[1]!.offer).toBe(prev.slots[1]!.offer);

    // Through the component: the unchanged element is not re-rendered
    const ByHandle: React.FC<AdaptyCustomElementProps> = props => {
      rendered.push(props);
      return <View />;
    };
    await mountWith(
      id => ({ ...prevSet(), view_id: id }),
      view({ customElements: { review_card: ByHandle } }),
    );
    const before = rendered.filter(p => p.id === 'r').length;
    await emitSet({
      ...prevSet(),
      view_id: hostViewId(),
      version: 2,
      slots: next.slots,
    });
    expect(rendered.filter(p => p.id === 'r')).toHaveLength(before);
    expect(rendered.filter(p => p.id === 'q').pop()!.bindings).toEqual({
      rating: 1,
    });
  });

  it('offerOnlyDeliveryKeepsContextIdentity', async () => {
    const prev = parsed(prevSet());
    const next = mergeSlotSet(
      prev,
      parsed(
        slotSet(
          1,
          2,
          [
            slot({ offer: offer({ token: 8, max_width: 200 }) }),
            slot({ handle: 'h2', custom_id: 'q' }),
          ],
          'v1',
        ),
      ),
    );
    expect(next.slots[0]).not.toBe(prev.slots[0]);
    expect(next.slots[0]!.context).toBe(prev.slots[0]!.context);
    expect(next.slots[1]).toBe(prev.slots[1]);

    // Through the component: same props objects, new constraints
    await mountWith(id => fixtureSet('event-first-offer', id));
    const first = lastProps();
    await emitSet(
      slotSet(1, 4, [slot({ offer: offer({ token: 8, max_width: 200 }) })]),
    );
    const second = lastProps();
    expect(second.constraints).toEqual({ maxWidth: 200 });
    expect(second.constraints).not.toBe(first.constraints);
    for (const key of ['strings', 'bindings', 'assets', 'payload'] as const) {
      expect(second[key]).toBe(first[key]);
    }
    expect(second.sendMessage).toBe(first.sendMessage);
    expect(mounts).toBe(1);
  });

  it.each([{ max_width: 180 }, { direction: 'rtl' as const }])(
    'replaces the offer on %o under the same token',
    change => {
      const prev = parsed(prevSet());
      const next = mergeSlotSet(
        prev,
        parsed(
          slotSet(
            1,
            2,
            [
              slot({ offer: offer(change) }),
              slot({ handle: 'h2', custom_id: 'q' }),
            ],
            'v1',
          ),
        ),
      );
      expect(next.slots[0]!.offer).not.toBe(prev.slots[0]!.offer);
      expect(next.slots[0]!.offer).toEqual({
        ...prev.slots[0]!.offer,
        ...change,
      });
      expect(next.slots[0]!.context).toBe(prev.slots[0]!.context);
      expect(next.slots[1]).toBe(prev.slots[1]);
    },
  );

  it('does not share records across epochs with the same handle', () => {
    const prev = parsed(prevSet());
    const next = mergeSlotSet(prev, parsed({ ...prevSet(), epoch: 2 }));
    expect(next.slots[0]).not.toBe(prev.slots[0]);
    expect(next.slots[0]!.context).not.toBe(prev.slots[0]!.context);
  });

  it('returns the previous set for a duplicate or an older set', () => {
    const prev = parsed(prevSet());
    expect(mergeSlotSet(prev, parsed(prevSet()))).toBe(prev);
    expect(mergeSlotSet(prev, parsed({ ...prevSet(), version: 0 }))).toBe(prev);
    expect(
      mergeSlotSet(
        prev,
        parsed({ ...prevSet(), epoch: null, version: 0, slots: [] }),
      ),
    ).toBe(prev);
  });

  it('orders sets by (epoch, version) with null below every epoch', () => {
    const at = (epoch: number | null, version: number) =>
      slotSet(epoch, version, [], 'v1');
    expect(compareSlotSets(at(null, 0), at(0, 0))).toBeLessThan(0);
    expect(compareSlotSets(at(2, 1), at(1, 99))).toBeGreaterThan(0);
    expect(compareSlotSets(at(1, 3), at(1, 2))).toBeGreaterThan(0);
    expect(compareSlotSets(at(1, 3), at(1, 3))).toBe(0);
  });
});

describe('custom elements v1: slots', () => {
  it('slotWithNullOfferIsNotRendered', async () => {
    await mountWith(id => fixtureSet('event-offer-null', id));
    expect(slotNodes()).toHaveLength(0);
    expect(rendered).toHaveLength(0);

    await emitSet(slotSet(1, 2, [slot()]));
    expect(nativeIds()).toEqual(['1:h1:7']);
  });

  it('slotKeyStableAcrossOfferAndContent', async () => {
    expect(slotKeyV1(1, 'h1')).toBe('1:h1');
    await mountWith(id => fixtureSet('event-first-offer', id));
    const node = slotNodes()[0];

    await emitSet(slotSet(1, 4, [slot({ offer: offer({ token: 8 }) })]));
    await emitSet(
      slotSet(1, 5, [
        slot({
          offer: offer({ token: 8 }),
          content_version: 2,
          context: { ...baseSlot().context, bindings: { rating: 5 } },
        }),
      ]),
    );

    expect(slotNodes()[0]).toBe(node);
    expect(nativeIds()).toEqual(['1:h1:8']);
    expect(lastProps().bindings).toEqual({ rating: 5 });
    expect(mounts).toBe(1);
  });

  it('places the slot at the start with maxWidth and direction, never width or height', async () => {
    await mountWith(id => fixtureSet('event-offer-unlimited', id));
    expect(slotNodes().map(node => node.props['style'])).toEqual([
      { position: 'absolute', start: 0, top: 0, direction: 'ltr' },
      { position: 'absolute', start: 0, top: 0, direction: 'rtl' },
    ]);
    expect(rendered.map(p => p.constraints)).toEqual([
      { maxWidth: undefined },
      { maxWidth: undefined },
    ]);

    // unlimited → limited on the same handle: same slot, new cap
    const node = slotNodes()[0];
    await emitSet(slotSet(1, 5, [slot()]));
    expect(slotNodes()[0]).toBe(node);
    expect(slotNodes()[0]!.props['style']).toEqual({
      position: 'absolute',
      start: 0,
      top: 0,
      maxWidth: 240,
      direction: 'ltr',
    });
    expect(slotNodes()[0]!.props['collapsable']).toBe(false);
  });

  it('keeps constraints identity across content-only changes', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const first = lastProps().constraints;
    await emitSet(
      slotSet(1, 4, [
        slot({
          content_version: 2,
          context: { ...baseSlot().context, bindings: { rating: 1 } },
        }),
      ]),
    );
    expect(lastProps().constraints).toBe(first);
  });

  it('passes nulls and unsupported assets through', async () => {
    await mountWith(id => fixtureSet('event-nulls-and-unsupported', id));
    expect(lastProps()).toMatchObject({
      payload: null,
      rawPayload: null,
      strings: { title: null, subtitle: '4.8 of 5' },
      assets: {
        accent: null,
        hero: { type: 'unsupported' },
        logo: { type: 'image', url: 'https://example.com/logo.png' },
      },
      constraints: { maxWidth: 187.5 },
    });
    expect(lastProps().bindings['count']).toBe(9007199254740991);
  });

  it.each([
    ['a primitive', '42', 42],
    ['an array', '[1,"a"]', [1, 'a']],
    ['JSON null', 'null', null],
    ['an absent payload', null, null],
    ['broken JSON', '{"a":', null],
  ])('parses %s', async (_name, raw, expected) => {
    await mountWith(id =>
      slotSet(
        1,
        1,
        [slot({ context: { ...baseSlot().context, payload: raw } })],
        id,
      ),
    );
    expect(lastProps().payload).toEqual(expected);
    expect(lastProps().rawPayload).toBe(raw);
  });

  it('keeps the slot and its sendMessage when the component under the key is replaced', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const node = slotNodes()[0];
    const send = lastProps().sendMessage;
    const Other: React.FC<AdaptyCustomElementProps> = props => {
      rendered.push(props);
      return null;
    };
    await render(view({ customElements: { review_card: Other } }));
    expect(slotNodes()[0]).toBe(node);
    expect(lastProps().sendMessage).toBe(send);
    await expect(send({ a: 1 })).resolves.toBe(true);
  });
});

describe('custom elements v1: sendMessage', () => {
  it('sends the wire request of the slot', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const { request } = fixture<RpcFixture>('send-accepted');
    const payload = request['payload'] as Record<
      string,
      AdaptyFlowMessageValue
    >;
    await expect(lastProps().sendMessage(payload)).resolves.toBe(true);
    expect(requests(SEND)).toEqual([{ ...request, view_id: hostViewId() }]);
  });

  it.each<[string, unknown, boolean]>([
    ['true', true, true],
    ['false', false, false],
    ['a status object', { status: 'accepted' }, false],
  ])('maps success %s', async (_name, success, expected) => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    sendResponse = async () => JSON.stringify({ success });
    await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(expected);
  });

  it.each<[string, () => Promise<string>]>([
    [
      'an error response',
      async () => JSON.stringify({ error: { message: 'x' } }),
    ],
    ['a rejected call', () => Promise.reject(new Error('native'))],
    ['a non-JSON response', async () => 'oops'],
  ])('resolves false on %s', async (_name, response) => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    sendResponse = response;
    await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(false);
  });

  it('resolves false when the message cannot be serialised or the module is missing', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const cyclic: Record<string, AdaptyFlowMessageValue> = {};
    cyclic['self'] = cyclic;
    await expect(lastProps().sendMessage(cyclic)).resolves.toBe(false);

    getModule.mockImplementation(() => null);
    await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(false);
  });

  it('logs a failed send and still resolves false', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const failed = jest.spyOn(LogScope.prototype, 'failed');
    const error = new Error('native');
    sendResponse = () => Promise.reject(error);
    try {
      await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(false);
      expect(failed).toHaveBeenCalledTimes(1);
      const args = failed.mock.calls[0]?.[0];
      const logged = typeof args === 'function' ? args() : args;
      expect(logged).toEqual(expect.objectContaining({ error }));
    } finally {
      failed.mockRestore();
    }
  });

  it('accepts only JSON messages', () => {
    const typeCheck = (send: AdaptyCustomElementProps['sendMessage']) => {
      // @ts-expect-error functions are not JSON
      void send({ f: () => 1 });
      // @ts-expect-error undefined is not JSON: omit the key or use null
      void send({ d: undefined });
      void send({ n: null, list: [1, 'a', { b: true }] });
    };
    expect(typeCheck).toBeInstanceOf(Function);
  });
});

describe('custom elements v1: renderer failure', () => {
  let consoleError: jest.SpyInstance;
  let throwing: boolean;
  let boomRenders: number;
  const Boom: React.FC<AdaptyCustomElementProps> = () => {
    boomRenders += 1;
    if (throwing) throw new Error('boom');
    return <View testID="boom" />;
  };
  const stars = (overrides: Partial<SlotRecordV1> = {}) =>
    slot({
      handle: 'h2',
      custom_type: 'star_rating',
      custom_id: 'stars',
      ...overrides,
    });
  const failing = () =>
    view({ customElements: { review_card: Boom, star_rating: Card } });

  beforeEach(() => {
    throwing = true;
    boomRenders = 0;
    // React reports the caught error
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => consoleError.mockRestore());

  it('throwingComponentSurrenders', async () => {
    const warn = jest.spyOn(Log, 'warn');
    await mountWith(id => slotSet(1, 1, [slot(), stars()], id), failing());

    const details = warn.mock.calls.map(call => call[2]?.());
    expect(details).toContainEqual(
      expect.objectContaining({
        handle: 'h1',
        error: expect.objectContaining({ message: 'boom' }),
      }),
    );
    warn.mockRestore();

    expect(requests(SURRENDER)).toEqual([
      {
        method: SURRENDER,
        view_id: hostViewId(),
        epoch: 1,
        handle: 'h1',
      },
    ]);
    // Only the failed slot loses its content; the other element stays mounted
    expect(tree!.root.findAll(n => n.props['testID'] === 'boom')).toHaveLength(
      0,
    );
    expect(mounts).toBe(1);
    expect(lastProps().id).toBe('stars');

    // A later delivery neither retries the component nor surrenders again
    throwing = false;
    const renders = boomRenders;
    await emitSet(
      slotSet(1, 2, [
        slot({ content_version: 2, offer: offer({ token: 8 }) }),
        stars({ content_version: 2 }),
      ]),
    );
    expect(boomRenders).toBe(renders);
    expect(requests(SURRENDER)).toHaveLength(1);
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
  });

  it('surrenders once under StrictMode', async () => {
    await render(<React.StrictMode>{failing()}</React.StrictMode>);
    await reply(subscribes.length - 1, slotSet(1, 1, [slot(), stars()]));

    expect(requests(SURRENDER)).toEqual([
      {
        method: SURRENDER,
        view_id: hostViewId(),
        epoch: 1,
        handle: 'h1',
      },
    ]);
  });

  it('a throwing effect surrenders too', async () => {
    const EffectBoom: React.FC<AdaptyCustomElementProps> = () => {
      useEffect(() => {
        throw new Error('effect boom');
      }, []);
      return <View />;
    };
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      view({ customElements: { review_card: EffectBoom } }),
    );
    expect(requests(SURRENDER)).toEqual([
      expect.objectContaining({ epoch: 1, handle: 'h1' }),
    ]);
  });

  it('a slot of a new epoch with the same handle renders again', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id), failing());
    expect(requests(SURRENDER)).toHaveLength(1);

    throwing = false;
    await emitSet(slotSet(2, 1, [slot()]));
    expect(tree!.root.findAll(n => n.props['testID'] === 'boom')).toHaveLength(
      1,
    );
    expect(requests(SURRENDER)).toHaveLength(1);
  });
});

describe('custom elements v1: sendMessage and the slot lifetime (Rev 8 §1)', () => {
  let results: Promise<boolean>[];
  const settled = () => Promise.all(results);
  const EffectSender: React.FC<AdaptyCustomElementProps> = ({
    sendMessage,
  }) => {
    useEffect(() => {
      results.push(sendMessage({ from: 'effect' }));
    }, [sendMessage]);
    return <View />;
  };
  const LayoutSender: React.FC<AdaptyCustomElementProps> = ({
    sendMessage,
  }) => {
    useLayoutEffect(() => {
      results.push(sendMessage({ from: 'layout' }));
    }, [sendMessage]);
    return <View />;
  };
  const activityView = (
    mode: 'visible' | 'hidden',
    Component: React.ComponentType<AdaptyCustomElementProps>,
  ) => (
    <React.Activity mode={mode}>
      {view({ customElements: { review_card: Component } })}
    </React.Activity>
  );

  beforeEach(() => {
    results = [];
  });

  it('mounted ref starts true: sends from the mount effect of the first mount', async () => {
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      view({ customElements: { review_card: EffectSender } }),
    );
    await expect(settled()).resolves.toEqual([true]);
    expect(requests(SEND)).toEqual([
      expect.objectContaining({ handle: 'h1', payload: { from: 'effect' } }),
    ]);
  });

  it('sends from both StrictMode effect runs', async () => {
    await render(
      <React.StrictMode>
        {view({ customElements: { review_card: EffectSender } })}
      </React.StrictMode>,
    );
    await reply(1, fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['1:h1:7']);
    await expect(settled()).resolves.toEqual([true, true]);
  });

  it('sends from a mount effect after <Activity> show with a retained slot', async () => {
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      activityView('visible', EffectSender),
    );
    await render(activityView('hidden', EffectSender));
    await render(activityView('visible', EffectSender));
    await reply(1, fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['1:h1:7']);
    await expect(settled()).resolves.toEqual([true, true]);
  });

  // Documented limit: child layout effects run before the slot's one
  it('a child layout effect on re-show gets false', async () => {
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      activityView('visible', LayoutSender),
    );
    await render(activityView('hidden', LayoutSender));
    await render(activityView('visible', LayoutSender));
    await expect(settled()).resolves.toEqual([true, false]);
  });

  it('a saved callback called from a sibling layout effect during slot deletion resolves false without a bridge call', async () => {
    let saved: AdaptyCustomElementProps['sendMessage'] | undefined;
    const Saver: React.FC<AdaptyCustomElementProps> = ({ sendMessage }) => {
      saved = sendMessage;
      return <View />;
    };
    const Sibling: React.FC<{ phase: number }> = ({ phase }) => {
      useLayoutEffect(() => {
        if (phase === 2) results.push(saved!({ from: 'sibling' }));
      }, [phase]);
      return null;
    };
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      <>
        <Sibling phase={1} />
        {view({ customElements: { review_card: Saver } })}
      </>,
    );
    expect(nativeIds()).toEqual(['1:h1:7']);
    mockHandle.mockClear();

    await render(
      <>
        <Sibling phase={2} />
        {null}
      </>,
    );
    await expect(settled()).resolves.toEqual([false]);
    expect(requests(SEND)).toEqual([]);
  });
});

describe('custom elements v1: wire fixtures', () => {
  const names = fs
    .readdirSync(FIXTURES)
    .filter(name => name.endsWith('.json'))
    .map(name => name.replace(/\.json$/, ''));

  it('matches the manifest of @adapty/core', () => {
    const manifest = fs
      .readFileSync(path.join(FIXTURES, 'MANIFEST.sha256'), 'utf8')
      .trim()
      .split('\n')
      .map(line => line.split(/\s+/) as [string, string]);
    expect(manifest.map(([, name]) => name).sort()).toEqual(
      names.map(name => `${name}.json`).sort(),
    );
    for (const [hash, name] of manifest) {
      const bytes = fs.readFileSync(path.join(FIXTURES, name));
      expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(
        hash,
      );
    }
  });

  it.each(
    names.filter(
      name => name.startsWith('event-') && !name.endsWith('.invalid'),
    ),
  )('accepts %s', name => {
    const { snapshot } = fixture<EventFixture>(name);
    expect(typeof parseSlotSet(snapshot, 'v1')).toBe('object');
  });

  it.each([
    ['event-duplicate-handle.invalid', /duplicate handle/],
    ['event-bad-handle-charset.invalid', /handle/],
    ['event-counter-overflow.invalid', /version/],
  ])('rejects %s', (name, message) => {
    const { snapshot } = fixture<EventFixture>(name);
    expect(parseSlotSet(snapshot, 'v1')).toEqual(
      expect.stringMatching(message),
    );
  });

  it('accepts a zero cap and null', () => {
    const snapshot = fixture<EventFixture>('event-first-offer').snapshot;
    for (const max_width of [0, null]) {
      const set = {
        ...snapshot,
        slots: [slot({ offer: offer({ max_width }) })],
      };
      expect(parseSlotSet(set, 'v1')).toBe(set);
    }
  });

  it('passes additive offer and slot fields', () => {
    const snapshot = fixture<EventFixture>('event-first-offer').snapshot;
    const additive = {
      ...snapshot,
      slots: [
        {
          ...slot(),
          visibility: 'whatever',
          offer: { ...offer(), kind: 'whatever', proposed_height: -1 },
        },
      ],
    };
    expect(parseSlotSet(additive, 'v1')).toBe(additive);
  });

  it('accepts the no-host reply and rejects a no-host set with slots', () => {
    const { response } = fixture<RpcFixture>('subscribe-no-host');
    const snapshot = (response['success'] as { snapshot: SlotSetV1 }).snapshot;
    expect(parseSlotSet(snapshot, 'v1')).toEqual(snapshot);
    expect(typeof parseSlotSet({ ...snapshot, slots: [slot()] }, 'v1')).toBe(
      'string',
    );
    expect(typeof parseSlotSet({ ...snapshot, version: 1 }, 'v1')).toBe(
      'string',
    );
  });

  it.each<[string, (s: Record<string, unknown>) => unknown]>([
    ['another view_id', s => ({ ...s, view_id: 'v2' })],
    ['a string epoch', s => ({ ...s, epoch: 'A' })],
    ['a negative version', s => ({ ...s, version: -1 })],
    [
      'a negative cap',
      s => ({ ...s, slots: [slot({ offer: offer({ max_width: -1 }) })] }),
    ],
    [
      'an offer without max_width',
      s => ({
        ...s,
        slots: [slot({ offer: { ...offer(), max_width: undefined as never } })],
      }),
    ],
    [
      'an unknown direction',
      s => ({
        ...s,
        slots: [slot({ offer: offer({ direction: 'up' as never }) })],
      }),
    ],
    [
      'a NaN binding',
      s => ({
        ...s,
        slots: [
          slot({ context: { ...baseSlot().context, bindings: { x: NaN } } }),
        ],
      }),
    ],
    [
      'an unknown asset type',
      s => ({
        ...s,
        slots: [
          slot({
            context: {
              ...baseSlot().context,
              assets: { a: { type: 'video' } },
            } as unknown as SlotRecordV1['context'],
          }),
        ],
      }),
    ],
    ['a non-object', () => 'oops'],
  ])('rejects %s', (_name, change) => {
    const snapshot = fixture<EventFixture>('event-first-offer').snapshot;
    expect(
      typeof parseSlotSet(
        change(snapshot as unknown as Record<string, unknown>),
        'v1',
      ),
    ).toBe('string');
  });
});

describe('custom elements v1: fix wave (I4 I5 I6 I9)', () => {
  const asProps = (
    overrides: Partial<SlotRecordV1['context']>,
  ): SlotRecordV1['context'] => ({ ...baseSlot().context, ...overrides });

  describe('I9: enabled reaches the renderer', () => {
    it('passes is_enabled as enabled and follows its changes', async () => {
      await mountWith(id => fixtureSet('event-first-offer', id));
      expect(lastProps().enabled).toBe(true);

      await emitSet(
        slotSet(1, 9, [
          slot({
            content_version: 9,
            context: asProps({ is_enabled: false }),
          }),
        ]),
      );
      expect(lastProps().enabled).toBe(false);
      expect(mounts).toBe(1);

      await emitSet(
        slotSet(1, 10, [
          slot({
            content_version: 10,
            context: asProps({ is_enabled: true }),
          }),
        ]),
      );
      expect(lastProps().enabled).toBe(true);
    });

    // RN Android hit-tests JS touches from the React root through the view
    // tree, past native gating of the host: the slot itself must block them
    it('a disabled slot takes no touches and is hidden from accessibility, restored on enable', async () => {
      await mountWith(id => fixtureSet('event-first-offer', id));
      const gate = () => {
        const props = slotNodes()[0]!.props;
        return {
          pointerEvents: props['pointerEvents'],
          importantForAccessibility: props['importantForAccessibility'],
          accessibilityElementsHidden: props['accessibilityElementsHidden'],
        };
      };
      const open = {
        pointerEvents: 'auto',
        importantForAccessibility: 'auto',
        accessibilityElementsHidden: false,
      };
      expect(gate()).toEqual(open);
      const marker = nativeIds()[0];

      await emitSet(
        slotSet(1, 9, [
          slot({
            content_version: 9,
            context: asProps({ is_enabled: false }),
          }),
        ]),
      );
      expect(gate()).toEqual({
        pointerEvents: 'none',
        importantForAccessibility: 'no-hide-descendants',
        accessibilityElementsHidden: true,
      });
      // Same slot view: native keeps its binding
      expect(nativeIds()[0]).toBe(marker);
      expect(mounts).toBe(1);

      await emitSet(
        slotSet(1, 10, [
          slot({
            content_version: 10,
            context: asProps({ is_enabled: true }),
          }),
        ]),
      );
      expect(gate()).toEqual(open);
      expect(nativeIds()[0]).toBe(marker);
    });
  });

  describe('I4: a new subscription run starts from the native baseline', () => {
    const activity = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}>{view()}</React.Activity>
    );

    it('a no-host first reply after reveal clears the kept set', async () => {
      await mountWith(
        id => fixtureSet('event-first-offer', id),
        activity('visible'),
      );
      expect(nativeIds()).toEqual(['1:h1:7']);

      await render(activity('hidden'));
      await render(activity('visible'));
      await reply(1, slotSet(null, 0, []));
      expect(nativeIds()).toEqual([]);

      // Same epoch, lower version than the cleared set: it applies because the
      // baseline reset the store
      await emitSet(slotSet(1, 1, [slot({ offer: offer({ token: 3 }) })]));
      expect(nativeIds()).toEqual(['1:h1:3']);
    });

    it('a no-host reply after an event of the same run is stale', async () => {
      await mountWith(
        id => fixtureSet('event-first-offer', id),
        activity('visible'),
      );
      await render(activity('hidden'));
      await render(activity('visible'));
      await emitSet(slotSet(1, 9, [slot({ offer: offer({ token: 8 }) })]));
      await reply(1, slotSet(null, 0, []));
      expect(nativeIds()).toEqual(['1:h1:8']);
    });

    it('a late no-host reply of the same run does not clear the live set', async () => {
      const appStateListeners = new Set<(status: string) => void>();
      const RN = jest.requireMock<{ AppState?: unknown }>('react-native');
      const saved = RN.AppState;
      RN.AppState = {
        addEventListener: (_type: string, cb: (status: string) => void) => {
          appStateListeners.add(cb);
          return { remove: () => appStateListeners.delete(cb) };
        },
      };
      try {
        await render(view());
        // Second subscribe in the same run
        await act(async () => appStateListeners.forEach(cb => cb('active')));
        expect(subscribes).toHaveLength(2);

        // Replies arrive reordered: #2 first, then the late #1
        await reply(1, slotSet(1, 4, [slot({ offer: offer({ token: 4 }) })]));
        expect(nativeIds()).toEqual(['1:h1:4']);
        await reply(0, slotSet(null, 0, []));
        expect(nativeIds()).toEqual(['1:h1:4']);
      } finally {
        RN.AppState = saved;
      }
    });

    it('a no-host first reply of the very first run changes nothing', async () => {
      await render(view());
      await emitSet(fixtureSet('event-first-offer'));
      await reply(0, slotSet(null, 0, []));
      expect(nativeIds()).toEqual(['1:h1:7']);
    });
  });

  describe('I5: ordering comes before validation', () => {
    it('a late malformed set older than the applied one never surrenders', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(slotSet(1, 20, [slot()]));
        expect(nativeIds()).toEqual(['1:h1:7']);

        // duplicate handle, but (1, 6) is behind (1, 20)
        await reply(0, fixtureSet('event-duplicate-handle.invalid'));

        expect(requests(SURRENDER)).toEqual([]);
        expect(nativeIds()).toEqual(['1:h1:7']);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('a malformed newer set still surrenders', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(slotSet(1, 2, [slot()]));
        await emitSet(fixtureSet('event-duplicate-handle.invalid'));
        expect(requests(SURRENDER)).toHaveLength(1);
        expect(nativeIds()).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    it('traces a stale malformed delivery as stale', async () => {
      const seen: CustomElementsTraceDelivery[] = [];
      setCustomElementsTraceObserver(event => {
        if (event.type === 'delivery') seen.push(event);
      });
      try {
        await render(view());
        await emitSet(slotSet(1, 20, [slot()]));
        await reply(0, fixtureSet('event-duplicate-handle.invalid'));
        expect(seen.map(d => d.outcome)).toEqual(['applied', 'stale']);
      } finally {
        setCustomElementsTraceObserver(null);
      }
    });
  });

  describe('I5 remainder: an unidentifiable envelope never surrenders', () => {
    it('an event with an unidentifiable envelope keeps the handles and resubscribes once', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await mountWith(id => fixtureSet('event-first-offer', id));
        const send = lastProps().sendMessage;

        await emitSet({ ...fixtureSet('event-first-offer'), epoch: 'A' });
        expect(requests(SURRENDER)).toEqual([]);
        expect(nativeIds()).toEqual(['1:h1:7']);
        expect(unmounts).toBe(0);
        expect(subscribes).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(1);

        // While that resubscribe is open, another one only logs
        await emitSet({ ...fixtureSet('event-first-offer'), version: 'x' });
        expect(subscribes).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(2);
        expect(requests(SURRENDER)).toEqual([]);

        // The current handle still sends
        await expect(send({ a: 1 })).resolves.toBe(true);

        // The resubscribe reply applies, and a later unidentifiable one may resubscribe again
        await reply(1, slotSet(1, 4, [slot()]));
        expect(nativeIds()).toEqual(['1:h1:7']);
        await emitSet({ ...fixtureSet('event-first-offer'), view_id: 'other' });
        expect(subscribes).toHaveLength(3);
        expect(requests(SURRENDER)).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    it('a subscribe reply of another subscription keeps the handles and resubscribes', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(fixtureSet('event-first-offer'));
        await act(async () => {
          subscribes[0]!.resolve(
            JSON.stringify({
              success: { subscription_id: 'other', snapshot: null },
            }),
          );
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(requests(SURRENDER)).toEqual([]);
        expect(nativeIds()).toEqual(['1:h1:7']);
        expect(subscribes).toHaveLength(2);
      } finally {
        warn.mockRestore();
      }
    });

    it('traces an unidentifiable delivery as malformed', async () => {
      const seen: CustomElementsTraceDelivery[] = [];
      setCustomElementsTraceObserver(event => {
        if (event.type === 'delivery') seen.push(event);
      });
      try {
        await render(view());
        await emitSet(slotSet(1, 2, [slot()]));
        await emitSet({ ...slotSet(1, 3, [slot()]), epoch: 'A' });
        expect(seen.map(d => d.outcome)).toEqual(['applied', 'malformed']);
        expect(seen[1]!.problem).toMatch(/unidentifiable/);
      } finally {
        setCustomElementsTraceObserver(null);
      }
    });
  });

  describe('I6: the listener survives removeAllListeners', () => {
    it('subscribes as persistent', async () => {
      await render(view());
      expect(mockRawOptions).toContainEqual([EVENT, { persistent: true }]);
    });
  });
});

describe('custom elements v1: debug trace hooks (__DEV__ only)', () => {
  const dev = globalThis as unknown as { __DEV__: boolean };
  let deliveries: CustomElementsTraceDelivery[];
  let events: CustomElementsTraceEvent[];
  const observe = (event: CustomElementsTraceEvent) => {
    events.push(event);
    if (event.type === 'delivery') deliveries.push(event);
  };

  beforeEach(() => {
    deliveries = [];
    events = [];
    setCustomElementsTraceObserver(observe);
  });

  afterEach(() => {
    setCustomElementsTraceObserver(null);
    dev.__DEV__ = true;
  });

  it('reports every delivery with its outcome', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const { subscriptionId, viewId } = lastSubscribe();
    await emitSet(fixtureSet('event-first-offer'));
    await emitSet(slotSet(1, 1, []));
    await emitSet({ view_id: viewId, epoch: 1, version: 'x', slots: [] });

    expect(
      deliveries.map(({ delivery, outcome }) => `${delivery}:${outcome}`),
    ).toEqual([
      'reply:applied',
      'event:stale',
      'event:stale',
      'event:malformed',
    ]);
    expect(deliveries[0]).toMatchObject({
      viewId,
      subscriptionId,
      set: { epoch: 1, version: 3 },
    });
    expect(deliveries[3]!.set).toBeNull();
    expect(deliveries[3]!.problem).toEqual(expect.any(String));
  });

  it('re-subscribes every live subscription with its own id', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const { subscriptionId } = lastSubscribe();

    let count = 0;
    await act(async () => {
      count = resubscribeCustomElements();
    });
    expect(count).toBe(1);
    expect(subscribes).toHaveLength(2);
    expect(subscribes[1]!.subscriptionId).toBe(subscriptionId);

    // The newest set arrives without a further mutation
    await reply(1, slotSet(1, 5, [slot({ offer: offer({ token: 9 }) })]));
    expect(nativeIds()).toEqual(['1:h1:9']);

    await act(async () => tree!.unmount());
    tree = undefined;
    expect(resubscribeCustomElements()).toBe(0);
  });

  it('does nothing in a release bundle', async () => {
    dev.__DEV__ = false;
    await mountWith(id => fixtureSet('event-first-offer', id));
    setCustomElementsTraceObserver(observe);
    await emitSet(slotSet(1, 4, [slot()]));
    await lastProps().sendMessage({ probe: 'A' });

    expect(events).toEqual([]);
    expect(resubscribeCustomElements()).toBe(0);
    expect(customElementsTraceState()).toBeNull();
    expect(subscribes).toHaveLength(1);
  });

  it('reports the native answer every send settled with', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const viewId = lastSubscribe().viewId;
    await lastProps().sendMessage({ probe: 'A' });
    sendResponse = async () => JSON.stringify({ success: false });
    await lastProps().sendMessage({ probe: 'B' });
    sendResponse = async () => {
      throw new Error('bridge down');
    };
    await lastProps().sendMessage({ probe: 'C' });

    expect(events.filter(event => event.type === 'send')).toEqual([
      {
        type: 'send',
        viewId,
        epoch: 1,
        handle: 'h1',
        payload: { probe: 'A' },
        accepted: true,
      },
      {
        type: 'send',
        viewId,
        epoch: 1,
        handle: 'h1',
        payload: { probe: 'B' },
        accepted: false,
      },
      expect.objectContaining({
        payload: { probe: 'C' },
        accepted: null,
        error: expect.stringContaining('bridge down'),
      }),
    ]);
  });

  it('counts live subscriptions and sends waiting for native', async () => {
    expect(customElementsTraceState()).toEqual({
      subscriptions: 0,
      pendingSends: 0,
    });
    await mountWith(id => fixtureSet('event-first-offer', id));
    let settle: (raw: string) => void = () => undefined;
    sendResponse = () =>
      new Promise<string>(resolve => {
        settle = resolve;
      });
    const sent = lastProps().sendMessage({ probe: 'A' });
    await act(async () => undefined);
    expect(customElementsTraceState()).toEqual({
      subscriptions: 1,
      pendingSends: 1,
    });

    settle(JSON.stringify({ success: true }));
    await expect(sent).resolves.toBe(true);
    expect(customElementsTraceState()).toEqual({
      subscriptions: 1,
      pendingSends: 0,
    });

    await act(async () => tree!.unmount());
    tree = undefined;
    expect(customElementsTraceState()).toEqual({
      subscriptions: 0,
      pendingSends: 0,
    });
  });

  it('is not part of the public API', () => {
    const ui = jest.requireActual<Record<string, unknown>>('./index');
    const root = jest.requireActual<Record<string, unknown>>('@/index');
    for (const name of [
      'setCustomElementsTraceObserver',
      'resubscribeCustomElements',
      'customElementsTraceState',
    ]) {
      expect(ui).not.toHaveProperty(name);
      expect(root).not.toHaveProperty(name);
    }
  });
});
