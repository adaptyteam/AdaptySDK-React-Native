import React, {
  createRef,
  lazy,
  Profiler,
  startTransition,
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useState,
  useTransition,
} from 'react';
import { TurboModuleRegistry, View } from 'react-native';
import renderer, {
  act,
  ReactTestInstance,
  ReactTestRenderer,
  type ReactTestRendererJSON,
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

jest.mock('@/utils', () => {
  const actual = jest.requireActual<typeof import('@/utils')>('@/utils');
  return {
    ...actual,
    generateId: jest.fn(actual.generateId),
    shouldEnableMock: () => false,
  };
});

// Same marker format as the real module (pinned in native-components.test.ts)
jest.mock('./native-components', () => ({
  AdaptyFlowViewHost: 'AdaptyFlowView',
  customElementSlotMarker: (handle: string, token: number) =>
    `${handle}:${token}`,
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
import { generateId } from '@/utils';
import { AdaptyFlowView, type AdaptyFlowViewRef } from './AdaptyFlowView';
import {
  customElementsProtocol,
  customElementsTraceState,
  refreshCustomElements,
  resetCustomElementsProtocol,
  setCustomElementsTraceObserver,
  type CustomElementsTraceDelivery,
  type CustomElementsTraceEvent,
} from './custom-elements-v1';
import {
  mergeSlotSet,
  parseSlotSet,
  resetSlotStore,
  slotStore,
} from './custom-elements-store';

const EVENT = FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID;
const GET = 'adapty_ui_get_custom_elements';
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

type PendingGet = {
  viewId: string;
  resolve: (raw: string) => void;
  reject: (error: unknown) => void;
};

let gets: PendingGet[];
let constants: Record<string, unknown>;
let sendResponse: () => Promise<string>;
const mockGetConstants = jest.fn(() => constants);
const mockHandle = jest.fn(
  (method: string, params: { args: string }): Promise<string> => {
    const args = JSON.parse(params.args) as Record<string, unknown>;
    mockLog.push(`handle:${method}`);
    switch (method) {
      case GET:
        return new Promise((resolve, reject) => {
          gets.push({
            viewId: args['view_id'] as string,
            resolve,
            reject,
          });
        });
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

// Absent from the `react-native` mock; the module object itself, because an
// `import *` namespace is a copy
const RN = jest.requireMock<{ AppState?: unknown }>('react-native');
const appStateListeners = new Set<(status: string) => void>();
const appState = (status: string) =>
  act(async () => appStateListeners.forEach(cb => cb(status)));

const views = () => customElementsTraceState()!.views;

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

// `bindings.n` of every run of an effect without dependencies
let seen: unknown[];
const Recorder: React.FC<AdaptyCustomElementProps> = ({ bindings }) => {
  useEffect(() => {
    seen.push(bindings['n']);
  });
  return <View />;
};

let tree: ReactTestRenderer | undefined;
let commits: number;
let onCommit: () => void;

const profile = (child: React.ReactNode) => (
  <Profiler
    id="flow"
    onRender={() => {
      commits += 1;
      onCommit();
    }}
  >
    {child}
  </Profiler>
);
// StrictMode stays the root: the test renderer double-invokes effects only then
const profiled = (element: React.ReactElement) =>
  element.type === React.StrictMode ? (
    <React.StrictMode>
      {profile((element.props as { children: React.ReactNode }).children)}
    </React.StrictMode>
  ) : (
    profile(element)
  );
const render = async (element: React.ReactElement) => {
  await act(async () => {
    if (tree) tree.update(profiled(element));
    else tree = renderer.create(profiled(element));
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

const activity = (
  mode: 'visible' | 'hidden',
  child: React.ReactNode = view(),
) => <React.Activity mode={mode}>{child}</React.Activity>;
const unmount = async () => {
  await act(async () => tree!.unmount());
  tree = undefined;
};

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
  version: number,
  slots: SlotRecordV1[],
  viewId = hostViewId(),
): SlotSetV1 => ({ view_id: viewId, version, slots });
const content = (n: number): Partial<SlotRecordV1> => ({
  content_version: n,
  context: { ...baseSlot().context, bindings: { n } },
});
// Fixture snapshot addressed to the mounted view
const fixtureSet = (name: string, viewId = hostViewId()): SlotSetV1 => ({
  ...fixture<EventFixture>(name).snapshot,
  view_id: viewId,
});

// A malformed fixture must also be newer than the mounted 3, else it is only
// stale
const newerThanMounted = (set: SlotSetV1): SlotSetV1 =>
  set.version <= 3 ? { ...set, version: 99 } : set;

const lastGet = () => gets[gets.length - 1]!;

const reply = async (index: number, list: unknown) => {
  await act(async () => {
    gets[index]!.resolve(JSON.stringify({ success: list }));
  });
};

// `OVERFLOW` becomes the literal 1e400, which JSON.parse reads as Infinity
const OVERFLOW = '@overflow';
const emitRaw = (snapshot: unknown) => {
  const raw = JSON.stringify({ id: EVENT, snapshot }).replace(
    new RegExp(`"${OVERFLOW}"`, 'g'),
    '1e400',
  );
  mockListeners.get(EVENT)?.forEach(cb => cb(raw));
};
const emitSet = async (snapshot: unknown) => {
  await act(async () => emitRaw(snapshot));
};

// Mounts a custom element flow and answers its request with `snapshot`
const mountWith = async (
  snapshot: (viewId: string) => SlotSetV1,
  element = view(),
) => {
  await render(element);
  await reply(gets.length - 1, snapshot(lastGet().viewId));
};

beforeEach(() => {
  tree = undefined;
  commits = 0;
  onCommit = () => undefined;
  seen = [];
  resetSlotStore();
  appStateListeners.clear();
  RN.AppState = {
    addEventListener: (_type: string, cb: (status: string) => void) => {
      appStateListeners.add(cb);
      return { remove: () => appStateListeners.delete(cb) };
    },
  };
  gets = [];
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
  delete RN.AppState;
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
    expect(views()).toBe(0);
    expect(listenerCount('flow_view_did_appear')).toBe(1);
  });

  it('customFlowHostInFirstCommit', async () => {
    await render(view({ style: { flex: 1 }, testID: 'flow' }));

    // Request still unanswered: the host is from the first commit
    expect(gets).toHaveLength(1);
    expect(hosts()).toHaveLength(1);
    expect(commits).toBe(1);
    expect(hostProps().customElementTypes).toEqual(['review_card']);
    expect(hostProps().style).toEqual([{ flex: 1 }, { direction: 'ltr' }]);
    expect(hostProps().testID).toBe('flow');

    // Listener first, then the request of this view
    expect(mockLog.indexOf(`subscribe:${EVENT}`)).toBeLessThan(
      mockLog.indexOf(`handle:${GET}`),
    );
    expect(requests(GET)).toEqual([{ method: GET, view_id: hostViewId() }]);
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
    expect(views()).toBe(0);
    expect(requests(GET)).toEqual([]);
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
    expect(requests(GET)).toHaveLength(2);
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
    expect(nativeIds()).toEqual(['h1:7']);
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

    expect(nativeIds()).toEqual(['h1:7']);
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

  it('applies an event that arrives before the reply', async () => {
    await render(view());
    await emitSet(fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['h1:7']);
  });

  it('olderSnapshotIgnored', async () => {
    await render(view());
    // Event v3 first, then the reply of an older state v2
    await emitSet(fixtureSet('event-first-offer'));
    await reply(
      0,
      slotSet(2, [slot({ offer: offer({ token: 6, max_width: 100 }) })]),
    );
    expect(nativeIds()).toEqual(['h1:7']);

    // A new session goes on with the same counter; its older lists never return
    await emitSet(fixtureSet('event-host-replaced'));
    await emitSet(slotSet(3, [slot({ handle: 'h9' })]));
    await emitSet(slotSet(1, []));
    expect(nativeIds()).toEqual(['h2:7']);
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

  it('hostChangeClearsRetiredSlots', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet(fixtureSet('event-host-replaced'));
    expect(nativeIds()).toEqual(['h2:7']);

    // Host closed without a replacement
    await emitSet(slotSet(5, []));
    expect(nativeIds()).toEqual([]);
    expect(unmounts).toBe(2);
  });

  describe('malformedSetKeepsLastValidAndReportsFallback', () => {
    it.each([
      'event-duplicate-handle.invalid',
      'event-bad-handle-charset.invalid',
    ])('%s', async name => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await mountWith(id => fixtureSet('event-first-offer', id));

        // Newer than the mounted 3, else it is only a stale delivery
        await emitSet(newerThanMounted(fixtureSet(name)));

        // Reported; the rendered slot is surrendered and leaves the tree
        expect(warn).toHaveBeenCalledTimes(1);
        expect(requests(SURRENDER)).toEqual([
          {
            method: SURRENDER,
            handle: 'h1',
          },
        ]);
        expect(nativeIds()).toEqual([]);
        expect(unmounts).toBe(1);
        expect(listenerCount(EVENT)).toBe(1);
        expect(views()).toBe(1);

        // The last valid set stays the ordering reference
        await emitSet(slotSet(2, [slot({ handle: 'h2' })]));
        expect(nativeIds()).toEqual([]);
        // ...so a version between it and the malformed one still applies
        await emitSet(slotSet(4, [slot({ handle: 'h3' })]));
        expect(nativeIds()).toEqual(['h3:7']);
      } finally {
        warn.mockRestore();
      }
    });

    it('an unreadable reply keeps the rendered slots and asks again', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(fixtureSet('event-first-offer'));
        // A late reply that cannot be ordered: nothing proves it newer
        await reply(0, {
          view_id: hostViewId(),
          version: 'x',
          slots: [],
        });

        expect(warn).toHaveBeenCalledTimes(1);
        expect(requests(SURRENDER)).toEqual([]);
        expect(nativeIds()).toEqual(['h1:7']);
        expect(gets).toHaveLength(2);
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
        expect(nativeIds()).toEqual(['h1:7']);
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
        slotSet(3, [slot(), slot({ handle: 'h2', offer: null })], id),
      );
      expect(nativeIds()).toEqual(['h1:7']);

      await emitSet(fixtureSet('event-duplicate-handle.invalid'));
      // Only rendered slots are surrendered: h2 had no offer yet
      expect(requests(SURRENDER)).toEqual([
        expect.objectContaining({ handle: 'h1' }),
      ]);

      await emitSet(
        slotSet(9, [
          slot({ handle: 'h2', offer: offer({ token: 4 }) }),
          slot({ handle: 'h3', custom_id: 'q', offer: offer({ token: 5 }) }),
        ]),
      );
      expect(nativeIds()).toEqual(['h2:4', 'h3:5']);
      await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(true);
      expect(requests(SEND)).toEqual([
        expect.objectContaining({ handle: 'h3' }),
      ]);
    });

    it('surrenderedHandleReappearingStaysUnrendered', async () => {
      await mountWith(
        id => fixtureSet('event-first-offer', id),
        activity('visible'),
      );
      await emitSet(fixtureSet('event-duplicate-handle.invalid'));

      // Same handle with a new offer and new content: still surrendered
      await emitSet(
        slotSet(9, [
          slot({
            offer: offer({ token: 8 }),
            content_version: 2,
            context: { ...baseSlot().context, bindings: { rating: 5 } },
          }),
        ]),
      );
      expect(nativeIds()).toEqual([]);

      // Also after the same view was shown again
      await render(activity('hidden'));
      await render(activity('visible'));
      await reply(1, slotSet(10, [slot({ offer: offer({ token: 9 }) })]));
      expect(nativeIds()).toEqual([]);
      expect(requests(SURRENDER)).toHaveLength(1);

      // The handle of a new session is a new occurrence
      await emitSet({ ...fixtureSet('event-host-replaced'), version: 11 });
      expect(nativeIds()).toEqual(['h2:7']);
    });
  });

  it.each<[string, (pending: PendingGet) => void]>([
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
      await act(async () => fail(gets[0]!));
      expect(hosts()).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(requests(SURRENDER)).toEqual([]);
      // A later event still applies
      await emitSet(fixtureSet('event-first-offer'));
      expect(nativeIds()).toEqual(['h1:7']);
    } finally {
      warn.mockRestore();
    }
  });

  it('asks again on <Activity> show and keeps the slots of the same view', async () => {
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      activity('visible'),
    );
    const node = slotNodes()[0];

    await render(activity('hidden'));
    expect(listenerCount(EVENT)).toBe(1);
    expect(gets).toHaveLength(1);

    await render(activity('visible'));
    expect(gets).toHaveLength(2);
    expect(slotNodes()[0]).toBe(node);

    // The reply is the newest list; the slot stays mounted
    const mountsAfterShow = mounts;
    await reply(1, slotSet(4, [slot({ offer: offer({ token: 8 }) })]));
    expect(slotNodes()[0]).toBe(node);
    expect(nativeIds()).toEqual(['h1:8']);
    expect(mounts).toBe(mountsAfterShow);
  });

  it('asks again when the app returns to the foreground', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await appState('background');
    expect(gets).toHaveLength(1);

    await appState('active');
    expect(requests(GET)[1]).toEqual({ method: GET, view_id: hostViewId() });
    await reply(1, slotSet(5, [slot({ offer: offer({ token: 9 }) })]));
    expect(nativeIds()).toEqual(['h1:9']);

    await unmount();
    expect(appStateListeners.size).toBe(0);
  });

  it('starts from scratch for a new view id', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const oldId = hostViewId();

    await render(view({ flow: flowB() }));
    expect(hostViewId()).not.toBe(oldId);
    expect(nativeIds()).toEqual([]);
    expect(lastGet().viewId).toBe(hostViewId());
    expect(views()).toBe(1);

    await reply(1, fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['h1:7']);
  });

  it('drops a late reply of the previous view id', async () => {
    await render(view());
    const old = lastGet();
    await render(view({ flow: flowB() }));

    await reply(0, fixtureSet('event-first-offer', old.viewId));
    expect(nativeIds()).toEqual([]);
    expect(gets).toHaveLength(2);
  });

  it('switching the map: empty → non-empty asks with the host at once, back to empty drops the entry', async () => {
    await render(view({ customElements: {} }));
    const ordinaryHost = hosts()[0];
    await render(view());
    expect(hosts()).toHaveLength(1);
    expect(hosts()[0]).not.toBe(ordinaryHost);
    expect(lastGet().viewId).toBe(hostViewId());
    expect(listenerCount(EVENT)).toBe(1);
    await reply(0, fixtureSet('event-first-offer'));

    await render(view({ customElements: {} }));
    expect(views()).toBe(0);
    expect(nativeIds()).toEqual([]);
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
    expect(requests(GET)).toHaveLength(1);
  });

  it('keeps two occurrences of one custom_id apart', async () => {
    await mountWith(id =>
      slotSet(
        1,
        [slot(), slot({ handle: 'h2', offer: offer({ token: 3 }) })],
        id,
      ),
    );
    expect(nativeIds()).toEqual(['h1:7', 'h2:3']);
    expect(mounts).toBe(2);
    expect(rendered.map(p => p.id)).toEqual(['r', 'r']);
  });

  it('sameCustomIdOnTwoViewsIsIndependent', async () => {
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const PerView: React.FC<AdaptyCustomElementProps> = ({ bindings }) => {
      if (bindings['boom']) throw new Error('boom');
      return <View testID={`card-${String(bindings['rating'])}`} />;
    };
    const cards = (host: ReactTestInstance, rating: number) =>
      host.findAll(n => n.props['testID'] === `card-${rating}`);
    const withBindings = (
      handle: string,
      content_version: number,
      bindings: SlotRecordV1['context']['bindings'],
    ) =>
      slot({
        handle,
        content_version,
        context: { ...baseSlot().context, bindings },
      });
    const map = { review_card: PerView };
    try {
      await render(
        <>
          {view({ customElements: map })}
          {view({ customElements: map, flow: flowB() })}
        </>,
      );
      const [a, b] = [gets[0]!.viewId, gets[1]!.viewId];
      await reply(0, slotSet(1, [withBindings('h1', 1, { rating: 4 })], a));
      await reply(1, slotSet(2, [withBindings('h2', 1, { rating: 2 })], b));
      expect(nativeIds(hosts()[0])).toEqual(['h1:7']);
      expect(nativeIds(hosts()[1])).toEqual(['h2:7']);

      // A change for view A leaves view B alone
      await emitSet(slotSet(3, [withBindings('h1', 2, { rating: 5 })], a));
      expect(cards(hosts()[0]!, 5)).toHaveLength(1);
      expect(cards(hosts()[1]!, 2)).toHaveLength(1);

      // Sends are addressed to their own slot
      const sendOf = (index: number) =>
        (hosts()[index]!.findByType(PerView).props as AdaptyCustomElementProps)
          .sendMessage;
      await sendOf(0)({ from: 'a' });
      await sendOf(1)({ from: 'b' });
      expect(requests(SEND)).toEqual([
        { method: SEND, handle: 'h1', payload: { from: 'a' } },
        { method: SEND, handle: 'h2', payload: { from: 'b' } },
      ]);

      // A throwing component gives up its own slot only
      await emitSet(slotSet(4, [withBindings('h1', 3, { boom: true })], a));
      expect(requests(SURRENDER)).toEqual([
        { method: SURRENDER, handle: 'h1' },
      ]);
      expect(cards(hosts()[1]!, 2)).toHaveLength(1);
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('custom elements v1: structure sharing', () => {
  const prevSet = (): SlotSetV1 =>
    slotSet(1, [slot(), slot({ handle: 'h2', custom_id: 'q' })], 'v1');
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
      slotSet(4, [slot({ offer: offer({ token: 8, max_width: 200 }) })]),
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

  it('does not share records across handles', () => {
    const prev = parsed(prevSet());
    const next = mergeSlotSet(
      prev,
      parsed(slotSet(2, [slot({ handle: 'h9' })], 'v1')),
    );
    expect(next.slots[0]).not.toBe(prev.slots[0]);
    expect(next.slots[0]!.context).not.toBe(prev.slots[0]!.context);
  });

  it('returns the previous set for a duplicate or an older set', () => {
    const prev = parsed(prevSet());
    expect(mergeSlotSet(prev, parsed(prevSet()))).toBe(prev);
    expect(mergeSlotSet(prev, parsed({ ...prevSet(), version: 0 }))).toBe(prev);
    expect(
      mergeSlotSet(prev, parsed({ ...prevSet(), version: 0, slots: [] })),
    ).toBe(prev);
  });

  it('orders sets by the version alone', () => {
    const at = (version: number, slots: SlotRecordV1[] = []) =>
      slotSet(version, slots, 'v1');
    const prev = at(3, [slot()]);
    expect(mergeSlotSet(prev, at(4)).slots).toEqual([]);
    expect(mergeSlotSet(prev, at(2, [slot({ handle: 'h2' })]))).toBe(prev);
    expect(mergeSlotSet(null, at(0))).toEqual(at(0));
  });
});

describe('custom elements v1: slots', () => {
  it('slotWithNullOfferIsNotRendered', async () => {
    await mountWith(id => fixtureSet('event-offer-null', id));
    expect(slotNodes()).toHaveLength(0);
    expect(rendered).toHaveLength(0);

    await emitSet(slotSet(2, [slot()]));
    expect(nativeIds()).toEqual(['h1:7']);
  });

  it('slotKeyStableAcrossOfferAndContent', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const node = slotNodes()[0];

    await emitSet(slotSet(4, [slot({ offer: offer({ token: 8 }) })]));
    await emitSet(
      slotSet(5, [
        slot({
          offer: offer({ token: 8 }),
          content_version: 2,
          context: { ...baseSlot().context, bindings: { rating: 5 } },
        }),
      ]),
    );

    expect(slotNodes()[0]).toBe(node);
    expect(nativeIds()).toEqual(['h1:8']);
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
    await emitSet(slotSet(5, [slot()]));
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
      slotSet(4, [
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
    expect(requests(SEND)).toEqual([request]);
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
    await mountWith(id => slotSet(1, [slot(), stars()], id), failing());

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
      slotSet(2, [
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
    await reply(gets.length - 1, slotSet(1, [slot(), stars()]));

    expect(requests(SURRENDER)).toEqual([
      {
        method: SURRENDER,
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
    expect(requests(SURRENDER)).toEqual([{ method: SURRENDER, handle: 'h1' }]);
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
    expect(nativeIds()).toEqual(['h1:7']);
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
    expect(nativeIds()).toEqual(['h1:7']);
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
    expect(nativeIds()).toEqual(['h1:7']);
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

  it.each(['get-empty', 'get-list'])('accepts the reply of %s', name => {
    const { request, response } = fixture<RpcFixture>(name);
    expect(request).toEqual({ method: GET, view_id: 'v1' });
    const list = response['success'] as SlotSetV1;
    expect(parseSlotSet(list, 'v1')).toBe(list);
  });

  it.each<[string, (s: Record<string, unknown>) => unknown]>([
    ['another view_id', s => ({ ...s, view_id: 'v2' })],
    ['a string version', s => ({ ...s, version: '3' })],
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
        slotSet(9, [
          slot({
            content_version: 9,
            context: asProps({ is_enabled: false }),
          }),
        ]),
      );
      expect(lastProps().enabled).toBe(false);
      expect(mounts).toBe(1);

      await emitSet(
        slotSet(10, [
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
        slotSet(9, [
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
        slotSet(10, [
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

  describe('I4: empty lists are ordered like any other', () => {
    it('a newer empty reply after reveal clears the kept set', async () => {
      await mountWith(
        id => fixtureSet('event-first-offer', id),
        activity('visible'),
      );
      expect(nativeIds()).toEqual(['h1:7']);

      await render(activity('hidden'));
      await render(activity('visible'));
      await reply(1, slotSet(4, []));
      expect(nativeIds()).toEqual([]);

      await emitSet(
        slotSet(5, [slot({ handle: 'h2', offer: offer({ token: 3 }) })]),
      );
      expect(nativeIds()).toEqual(['h2:3']);
    });

    it('a late empty reply does not clear the live set', async () => {
      await render(view());
      await appState('active');
      expect(gets).toHaveLength(2);

      // Replies arrive reordered: #2 first, then the late #1
      await reply(1, slotSet(4, [slot({ offer: offer({ token: 4 }) })]));
      expect(nativeIds()).toEqual(['h1:4']);
      await reply(0, slotSet(1, []));
      expect(nativeIds()).toEqual(['h1:4']);
    });
  });

  describe('I5: ordering comes before validation', () => {
    it('a late malformed set older than the applied one never surrenders', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(slotSet(20, [slot()]));
        expect(nativeIds()).toEqual(['h1:7']);

        // duplicate handle, but 6 is behind 20
        await reply(0, fixtureSet('event-duplicate-handle.invalid'));

        expect(requests(SURRENDER)).toEqual([]);
        expect(nativeIds()).toEqual(['h1:7']);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('a malformed newer set still surrenders', async () => {
      const warn = jest.spyOn(Log, 'warn');
      try {
        await render(view());
        await emitSet(slotSet(2, [slot()]));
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
        await emitSet(slotSet(20, [slot()]));
        await reply(0, fixtureSet('event-duplicate-handle.invalid'));
        expect(seen.map(d => d.outcome)).toEqual(['applied', 'stale']);
      } finally {
        setCustomElementsTraceObserver(null);
      }
    });
  });

  describe('I5 remainder: an unreadable version never surrenders', () => {
    it('an event with an unreadable version keeps the handles and asks once', async () => {
      const warn = jest.spyOn(Log, 'warn');
      const unreadable = () => ({
        ...fixtureSet('event-first-offer'),
        version: 'x',
      });
      try {
        await mountWith(id => fixtureSet('event-first-offer', id));
        const send = lastProps().sendMessage;

        await emitSet(unreadable());
        expect(requests(SURRENDER)).toEqual([]);
        expect(nativeIds()).toEqual(['h1:7']);
        expect(unmounts).toBe(0);
        expect(gets).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(1);

        // While that request is open, another one only logs
        await emitSet(unreadable());
        expect(gets).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(2);

        // The current handle still sends
        await expect(send({ a: 1 })).resolves.toBe(true);

        // A readable list ends the recovery
        await reply(1, slotSet(4, [slot()]));
        await emitSet(unreadable());
        expect(gets).toHaveLength(3);
        expect(requests(SURRENDER)).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    it('traces an unreadable delivery as malformed', async () => {
      const seen: CustomElementsTraceDelivery[] = [];
      setCustomElementsTraceObserver(event => {
        if (event.type === 'delivery') seen.push(event);
      });
      try {
        await render(view());
        await emitSet(slotSet(2, [slot()]));
        await emitSet({ ...slotSet(3, [slot()]), version: 'x' });
        expect(seen.map(d => d.outcome)).toEqual(['applied', 'malformed']);
        expect(seen[1]!.problem).toMatch(/unreadable/);
      } finally {
        setCustomElementsTraceObserver(null);
      }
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
    const { viewId } = lastGet();
    await emitSet(fixtureSet('event-first-offer'));
    await emitSet(slotSet(1, []));
    await emitSet({ view_id: viewId, version: 'x', slots: [] });

    expect(
      deliveries.map(({ delivery, outcome }) => `${delivery}:${outcome}`),
    ).toEqual([
      'reply:applied',
      'event:stale',
      'event:stale',
      'event:malformed',
    ]);
    expect(deliveries[0]).toEqual({
      type: 'delivery',
      viewId,
      delivery: 'reply',
      outcome: 'applied',
      set: fixtureSet('event-first-offer'),
    });
    expect(deliveries[3]!.set).toBeNull();
    expect(deliveries[3]!.problem).toEqual(expect.any(String));
  });

  it('asks once per live view', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));

    let count = 0;
    await act(async () => {
      count = refreshCustomElements();
    });
    expect(count).toBe(1);
    expect(gets.map(get => get.viewId)).toEqual([hostViewId(), hostViewId()]);

    // The newest list arrives without a further mutation
    await reply(1, slotSet(5, [slot({ offer: offer({ token: 9 }) })]));
    expect(nativeIds()).toEqual(['h1:9']);

    await unmount();
    expect(refreshCustomElements()).toBe(0);
  });

  it('does nothing in a release bundle', async () => {
    dev.__DEV__ = false;
    await mountWith(id => fixtureSet('event-first-offer', id));
    setCustomElementsTraceObserver(observe);
    await emitSet(slotSet(4, [slot()]));
    await lastProps().sendMessage({ probe: 'A' });

    expect(events).toEqual([]);
    expect(refreshCustomElements()).toBe(0);
    expect(customElementsTraceState()).toBeNull();
    expect(gets).toHaveLength(1);
  });

  it('reports the native answer every send settled with', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const viewId = lastGet().viewId;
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
        handle: 'h1',
        payload: { probe: 'A' },
        accepted: true,
      },
      {
        type: 'send',
        viewId,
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

  it('counts live views and sends waiting for native', async () => {
    expect(customElementsTraceState()).toEqual({
      views: 0,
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
      views: 1,
      pendingSends: 1,
    });

    settle(JSON.stringify({ success: true }));
    await expect(sent).resolves.toBe(true);
    expect(customElementsTraceState()).toEqual({
      views: 1,
      pendingSends: 0,
    });

    await unmount();
    expect(customElementsTraceState()).toEqual({
      views: 0,
      pendingSends: 0,
    });
  });

  it('is not part of the public API', () => {
    const ui = jest.requireActual<Record<string, unknown>>('./index');
    const root = jest.requireActual<Record<string, unknown>>('@/index');
    for (const name of [
      'setCustomElementsTraceObserver',
      'refreshCustomElements',
      'customElementsTraceState',
      'slotStore',
      'useSlotSet',
      'sendSlotMessage',
      'surrenderSlot',
      'resetSlotStore',
      'parseSlotSet',
      'mergeSlotSet',
    ]) {
      expect(ui).not.toHaveProperty(name);
      expect(root).not.toHaveProperty(name);
    }
  });
});

describe('custom elements v1: store lifecycle', () => {
  const mockId = generateId as jest.Mock;

  it('installs the listener before any layout effect', async () => {
    const Sibling = () => {
      useLayoutEffect(() => {
        mockLog.push('layout');
      }, []);
      return null;
    };
    await render(
      <>
        <Sibling />
        {view()}
      </>,
    );
    const at = (entry: string) => mockLog.indexOf(entry);
    expect(at(`subscribe:${EVENT}`)).toBeGreaterThanOrEqual(0);
    expect(at(`subscribe:${EVENT}`)).toBeLessThan(at('layout'));
    expect(at('layout')).toBeLessThan(at(`handle:${GET}`));
  });

  it('one listener for the whole runtime', async () => {
    await render(
      <>
        {view()}
        {view({ flow: flowB() })}
      </>,
    );
    expect(listenerCount(EVENT)).toBe(1);
    expect(views()).toBe(2);

    await render(<></>);
    expect(views()).toBe(0);
    await render(view());
    expect(views()).toBe(1);

    // Persistent: adapty.removeAllListeners() must not cut the store off
    expect(listenerCount(EVENT)).toBe(1);
    expect(mockRawOptions.filter(([event]) => event === EVENT)).toEqual([
      [EVENT, { persistent: true }],
    ]);
  });

  it('two roots share the listener and unmount independently', async () => {
    await render(view());
    let other!: ReactTestRenderer;
    await act(async () => {
      other = renderer.create(view({ flow: flowB() }));
    });
    try {
      expect(listenerCount(EVENT)).toBe(1);
      expect(views()).toBe(2);

      await unmount();
      expect(views()).toBe(1);
      await emitSet(fixtureSet('event-first-offer', gets[1]!.viewId));
      expect(nativeIds(other.root)).toEqual(['h1:7']);
    } finally {
      await act(async () => other.unmount());
    }
    expect(views()).toBe(0);
  });

  it('requests the current list once after the mount', async () => {
    await render(view());
    expect(requests(GET)).toEqual([{ method: GET, view_id: hostViewId() }]);
    expect(mockHandle).toHaveBeenCalledTimes(1);
  });

  it('a lost list is recovered by the reply', async () => {
    await render(view());
    await reply(0, fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['h1:7']);
  });

  it('an empty reply, then a lost change, recovers on foreground', async () => {
    await mountWith(id => slotSet(1, [], id));
    expect(nativeIds()).toEqual([]);

    await appState('active');
    expect(gets).toHaveLength(2);
    await reply(1, fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['h1:7']);
  });

  it('StrictMode keeps one entry', async () => {
    await render(<React.StrictMode>{view()}</React.StrictMode>);
    expect(views()).toBe(1);
    expect(listenerCount(EVENT)).toBe(1);
    expect(gets).toHaveLength(2);

    await reply(1, slotSet(4, [slot({ offer: offer({ token: 4 }) })]));
    await reply(0, slotSet(3, [slot({ offer: offer({ token: 3 }) })]));
    expect(nativeIds()).toEqual(['h1:4']);
  });

  it('an entry outlives its host', async () => {
    await mountWith(
      id => fixtureSet('event-first-offer', id),
      activity('visible'),
    );
    await render(activity('hidden'));
    // iOS closed the session with its view; the next one has a new handle
    await emitSet(slotSet(5, []));
    await render(activity('visible'));
    await emitSet(slotSet(6, [slot({ handle: 'h2' })]));

    expect(nativeIds()).toEqual(['h2:7']);
    expect(requests(SURRENDER)).toEqual([]);
    expect(views()).toBe(1);
  });

  it('unmounting while hidden drops the entry and the observers', async () => {
    const warn = jest.spyOn(Log, 'warn');
    try {
      await mountWith(
        id => fixtureSet('event-first-offer', id),
        activity('visible'),
      );
      await appState('active');
      const viewId = hostViewId();
      await render(activity('hidden'));
      await unmount();
      expect(views()).toBe(0);
      expect(appStateListeners.size).toBe(0);

      const renders = rendered.length;
      await emitSet(slotSet(9, [slot({ handle: 'h2' })], viewId));
      await reply(1, slotSet(10, [slot({ handle: 'h3' })], viewId));
      expect(views()).toBe(0);
      expect(rendered).toHaveLength(renders);
      expect(gets).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
      expect(requests(SURRENDER)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['the unmount', 'a new view id'])(
    'a list still queued at %s changes nothing',
    async change => {
      const consoleError = jest.spyOn(console, 'error');
      try {
        await render(activity('visible'));
        const oldId = hostViewId();
        await render(activity('hidden'));
        expect(gets).toHaveLength(1);

        // One turn: React has not worked on the list when the mount goes away
        await act(async () => {
          emitRaw(fixtureSet('event-first-offer', oldId));
          expect(rendered).toEqual([]);
          if (change === 'the unmount') {
            tree!.unmount();
            tree = undefined;
          } else {
            tree!.update(profiled(activity('hidden', view({ flow: flowB() }))));
          }
        });
        await reply(0, slotSet(9, [slot()], oldId));

        expect(views()).toBe(change === 'the unmount' ? 0 : 1);
        expect(rendered).toEqual([]);
        expect(mounts).toBe(0);
        expect(gets).toHaveLength(1);
        expect(requests(SURRENDER)).toEqual([]);

        if (change === 'a new view id') {
          await render(activity('visible', view({ flow: flowB() })));
          expect(hostViewId()).not.toBe(oldId);
          expect(rendered).toEqual([]);
        }
        expect(consoleError).not.toHaveBeenCalled();
      } finally {
        consoleError.mockRestore();
      }
    },
  );

  it('every mount gets its own view id', async () => {
    mockId
      .mockReturnValueOnce('first')
      .mockReturnValueOnce('second')
      .mockReturnValueOnce('third');
    await render(view());
    expect(hostViewId()).toBe('a_first:0');
    await render(view());
    expect(hostViewId()).toBe('a_first:0');
    await render(view({ flow: flowB() }));
    expect(hostViewId()).toBe('b_first:1');

    await unmount();
    await render(view());
    expect(hostViewId()).toBe('a_second:0');

    await unmount();
    await render(view({ customElements: undefined }));
    expect(hostViewId()).toBe('a_third:0');
  });

  it('a new store ignores the old host before and after its own list', async () => {
    const warn = jest.spyOn(Log, 'warn');
    try {
      await render(view());
      const oldId = hostViewId();
      await unmount();
      // Stands for a JS reload: the old host lives on in native
      resetSlotStore();
      await render(view());
      expect(hostViewId()).not.toBe(oldId);
      const before = gets.length;

      await emitSet(slotSet(50, [slot({ handle: 'h50' })], oldId));
      expect(nativeIds()).toEqual([]);
      await emitSet(slotSet(3, [slot()]));
      await emitSet(slotSet(51, [slot({ handle: 'h51' })], oldId));

      expect(nativeIds()).toEqual(['h1:7']);
      expect(warn).not.toHaveBeenCalled();
      expect(gets).toHaveLength(before);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('custom elements v1: order and ownership', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Log, 'warn');
  });
  afterEach(() => warn.mockRestore());

  const malformed = (version: number, viewId = hostViewId()) => ({
    ...fixtureSet('event-duplicate-handle.invalid', viewId),
    version,
  });

  it('a newer empty list clears the slots', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await appState('active');
    await reply(1, slotSet(9, []));
    expect(nativeIds()).toEqual([]);
    expect(unmounts).toBe(1);
  });

  it('a delayed reply without a host loses to the first event', async () => {
    await render(view());
    await emitSet(fixtureSet('event-first-offer'));
    await reply(0, {
      ...(fixture<RpcFixture>('get-empty').response['success'] as SlotSetV1),
      view_id: hostViewId(),
    });
    expect(nativeIds()).toEqual(['h1:7']);
    expect(unmounts).toBe(0);
  });

  it('the version alone decides', async () => {
    await render(view());
    await emitSet(slotSet(5, [slot({ offer: offer({ token: 5 }) })]));
    const before = [commits, rendered.length];

    await reply(0, slotSet(4, [slot({ offer: offer({ token: 4 }) })]));
    await emitSet(slotSet(5, [slot({ offer: offer({ token: 6 }) })]));
    expect(nativeIds()).toEqual(['h1:5']);
    expect([commits, rendered.length]).toEqual(before);
  });

  it('only the handle changed: remounts and does not inherit the surrender', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const oldSend = lastProps().sendMessage;
    await emitSet(fixtureSet('event-host-replaced'));
    expect([mounts, unmounts]).toEqual([2, 1]);

    mockHandle.mockClear();
    await expect(oldSend({ a: 1 })).resolves.toBe(false);
    expect(mockHandle).not.toHaveBeenCalled();
    await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(true);
    expect(requests(SEND)).toEqual([
      { method: SEND, handle: 'h2', payload: { a: 1 } },
    ]);
  });

  it('only the handle changed: a component that threw is rendered again', async () => {
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    let throwing = true;
    const Boom = () => {
      if (throwing) throw new Error('boom');
      return <View testID="boom" />;
    };
    try {
      await mountWith(
        id => fixtureSet('event-first-offer', id),
        view({ customElements: { review_card: Boom } }),
      );
      throwing = false;
      await emitSet(fixtureSet('event-host-replaced'));
      expect(
        tree!.root.findAll(n => n.props['testID'] === 'boom'),
      ).toHaveLength(1);
      expect(requests(SURRENDER)).toEqual([
        { method: SURRENDER, handle: 'h1' },
      ]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('unchanged records keep their identity', async () => {
    const pair = (n: number) => [
      slot(),
      slot({ handle: 'h2', custom_id: 'q', ...content(n) }),
    ];
    await mountWith(id => slotSet(1, pair(1), id));
    const count = (id: string) => rendered.filter(p => p.id === id).length;
    const [r, q] = [count('r'), count('q')];

    await emitSet(slotSet(2, pair(2)));
    expect(count('r')).toBe(r);
    expect(count('q')).toBe(q + 1);
  });

  it('a reply that names another view touches neither', async () => {
    await render(
      <>
        {view()}
        {view({ flow: flowB() })}
      </>,
    );
    const [a, b] = [gets[0]!.viewId, gets[1]!.viewId];
    await emitSet(slotSet(1, [slot()], a));
    await emitSet(slotSet(2, [slot({ handle: 'h2' })], b));

    await reply(0, slotSet(8, [slot({ handle: 'h8' })], b));
    expect(gets.map(get => get.viewId)).toEqual([a, b, a]);
    // The recovery itself is answered for B, and malformed
    await reply(2, malformed(9, b));

    expect(nativeIds(hosts()[0])).toEqual(['h1:7']);
    expect(nativeIds(hosts()[1])).toEqual(['h2:7']);
    expect(requests(SURRENDER)).toEqual([]);
    expect(gets).toHaveLength(3);
  });

  it('a late reply after a reconfiguration touches no entry', async () => {
    await render(view());
    await render(view({ flow: flowB() }));
    expect(gets).toHaveLength(2);

    await reply(0, slotSet(9, [slot()], hostViewId()));
    expect(nativeIds()).toEqual([]);
    expect(gets).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['no view_id', { version: 9, slots: [] }],
    ['a numeric view_id', { view_id: 1, version: 9, slots: [] }],
    ['an unknown view_id', { view_id: 'other', version: 9, slots: [] }],
    ['no list', null],
  ])(
    'an event without a readable view id is dropped (%s)',
    async (_name, list) => {
      await mountWith(id => fixtureSet('event-first-offer', id));
      await emitSet(list);
      expect(warn).not.toHaveBeenCalled();
      expect(gets).toHaveLength(1);
      expect(views()).toBe(1);
      expect(nativeIds()).toEqual(['h1:7']);
    },
  );

  it('a stale malformed list never surrenders', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet(malformed(3));
    await emitSet(malformed(2));
    expect(requests(SURRENDER)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(nativeIds()).toEqual(['h1:7']);
  });

  it('an unreadable version asks for the list once', async () => {
    const unreadable = () => ({ ...slotSet(4, [slot()]), version: 'x' });
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet(unreadable());
    await emitSet(unreadable());
    expect(nativeIds()).toEqual(['h1:7']);
    expect(gets).toHaveLength(2);

    // An unreadable reply cannot loop
    await reply(1, unreadable());
    expect(gets).toHaveLength(2);

    await emitSet(slotSet(5, [slot()]));
    await emitSet(unreadable());
    expect(gets).toHaveLength(3);
    expect(requests(SURRENDER)).toEqual([]);
  });

  it('an overflow number in an unknown field does not make a list malformed', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet({
      ...slotSet(4, [
        {
          ...slot({ offer: offer({ token: 8 }) }),
          future: OVERFLOW,
        } as SlotRecordV1,
      ]),
      future: OVERFLOW,
    });
    expect(nativeIds()).toEqual(['h1:8']);
    expect(mounts).toBe(1);
    expect(requests(SURRENDER)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an overflow number in max_width is malformed', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet(
      slotSet(4, [slot({ offer: offer({ max_width: OVERFLOW as never }) })]),
    );
    expect(nativeIds()).toEqual([]);
    expect(requests(SURRENDER)).toEqual([{ method: SURRENDER, handle: 'h1' }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // No native encoder writes one: one odd value must not cost every slot
  it('an overflow number in bindings reaches the component', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet(
      slotSet(4, [
        slot({
          content_version: 2,
          context: { ...baseSlot().context, bindings: { rating: OVERFLOW } },
        }),
      ]),
    );
    expect(lastProps().bindings).toEqual({ rating: Infinity });
    expect(requests(SURRENDER)).toEqual([]);
  });

  it('an out-of-range version is unreadable: the slots stay, one request', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await emitSet(fixtureSet('event-counter-overflow.invalid'));
    await emitSet(fixtureSet('event-counter-overflow.invalid'));
    expect(nativeIds()).toEqual(['h1:7']);
    expect(unmounts).toBe(0);
    expect(requests(SURRENDER)).toEqual([]);
    expect(gets).toHaveLength(2);
  });

  describe('one recovery at a time', () => {
    const unreadable = () => ({ ...slotSet(4, [slot()]), version: 'x' });
    // The recovery is gets[1]
    const startRecovery = async () => {
      await mountWith(id => fixtureSet('event-first-offer', id));
      await emitSet(unreadable());
      expect(gets).toHaveLength(2);
    };

    it('a readable list does not allow a second request while the first runs', async () => {
      await startRecovery();
      await emitSet(slotSet(4, [slot()]));
      await emitSet(unreadable());
      expect(gets).toHaveLength(2);

      // Settled, and a readable list came meanwhile
      await reply(1, slotSet(5, [slot()]));
      await emitSet(unreadable());
      expect(gets).toHaveLength(3);
    });

    it('an unreadable reply after a readable event starts nothing itself', async () => {
      await startRecovery();
      await emitSet(slotSet(4, [slot()]));
      await reply(1, unreadable());
      expect(gets).toHaveLength(2);

      await emitSet(unreadable());
      expect(gets).toHaveLength(3);
    });

    it('a rejected request counts as settled, but still waits for a readable list', async () => {
      await startRecovery();
      await act(async () => gets[1]!.reject(new Error('native')));
      await emitSet(unreadable());
      expect(gets).toHaveLength(2);

      await emitSet(slotSet(4, [slot()]));
      await emitSet(unreadable());
      expect(gets).toHaveLength(3);
    });

    it('a rejected request after a readable event allows the next one', async () => {
      await startRecovery();
      await emitSet(slotSet(4, [slot()]));
      await act(async () => gets[1]!.reject(new Error('native')));
      expect(gets).toHaveLength(2);

      await emitSet(unreadable());
      expect(gets).toHaveLength(3);
      expect(nativeIds()).toEqual(['h1:7']);
      expect(requests(SURRENDER)).toEqual([]);
    });
  });

  it('a list during a suspended host transition renders and leaves the transition pending', async () => {
    const never = new Promise<void>(() => undefined);
    const Suspending = () => {
      React.use(never);
      return null;
    };
    let pending = false;
    let go: () => void = () => undefined;
    const Host = () => {
      const [next, setNext] = useState(false);
      const [isPending, startTransition] = useTransition();
      // The committed value: the transition render that suspends sees `false`
      useLayoutEffect(() => {
        pending = isPending;
      }, [isPending]);
      go = () => startTransition(() => setNext(true));
      return (
        <React.Suspense fallback={<View testID="app-fallback" />}>
          {next ? <Suspending /> : <View testID="old-screen" />}
          {view()}
        </React.Suspense>
      );
    };
    const shown = (id: string) =>
      tree!.root.findAll(node => node.props['testID'] === id).length;

    await render(<Host />);
    await act(async () => go());
    expect(pending).toBe(true);

    await emitSet(fixtureSet('event-first-offer'));
    expect(nativeIds()).toEqual(['h1:7']);
    expect(shown('old-screen')).toBe(1);
    expect(shown('app-fallback')).toBe(0);
    expect(pending).toBe(true);
  });
});

describe('custom elements v1: useSlotSet', () => {
  const RECORDERS: AdaptyCustomElements = { review_card: Recorder };
  const recorder = () => view({ customElements: RECORDERS });

  // Emits the first list of view `a_fixed:0` from a layout effect of its commit
  const FirstCommitEmitter = () => {
    useLayoutEffect(() => {
      emitRaw(fixtureSet('event-first-offer', 'a_fixed:0'));
    }, []);
    return null;
  };
  const mountWithEmitter = async () => {
    (generateId as jest.Mock).mockReturnValueOnce('fixed');
    await render(
      <>
        {view()}
        <FirstCommitEmitter />
      </>,
    );
    expect(hostViewId()).toBe('a_fixed:0');
  };

  it('a list in the first commit is not missed', async () => {
    await mountWithEmitter();
    expect(nativeIds()).toEqual(['h1:7']);
  });

  it('the second read catches what the subscription missed', async () => {
    const subscribe = jest
      .spyOn(slotStore, 'subscribe')
      .mockReturnValue(() => undefined);
    try {
      await mountWithEmitter();
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(nativeIds()).toEqual(['h1:7']);
    } finally {
      subscribe.mockRestore();
    }
  });

  it.each<[string, () => () => React.ReactElement]>([
    [
      'only the mode changes',
      () => {
        const child = recorder();
        return () => child;
      },
    ],
    ['the parent renders it again', () => recorder],
  ])(
    'the first effect after show sees the content that React already applied (%s)',
    async (_name, makeChild) => {
      const child = makeChild();
      await mountWith(
        id => slotSet(3, [slot(content(3))], id),
        activity('visible', child()),
      );
      expect(seen).toContain(3);

      await render(activity('hidden', child()));
      await emitSet(slotSet(4, [slot(content(4))]));

      seen = [];
      await render(activity('visible', child()));
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set([4]));
    },
  );

  it('a list that comes during the show arrives in the end', async () => {
    await mountWith(
      id => slotSet(3, [slot(content(3))], id),
      activity('visible', recorder()),
    );
    await render(activity('hidden', recorder()));

    seen = [];
    const next = slotSet(4, [slot(content(4))]);
    await act(async () => {
      startTransition(() =>
        tree!.update(profiled(activity('visible', recorder()))),
      );
      emitRaw(next);
    });
    expect(tree!.root.findByType(Recorder).props['bindings']).toEqual({ n: 4 });
    expect(seen[seen.length - 1]).toBe(4);
    expect(seen).toEqual([...seen].sort());
  });

  it('a list of another view is never rendered', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    const oldId = hostViewId();
    const frames: [string, string[]][] = [];
    onCommit = () => frames.push([hostViewId(), nativeIds()]);

    await render(view({ flow: flowB() }));
    const newId = hostViewId();
    expect(newId).not.toBe(oldId);
    expect(frames.length).toBeGreaterThan(0);
    frames.forEach(frame => expect(frame).toEqual([newId, []]));

    await emitSet(slotSet(9, [slot({ handle: 'h2' })]));
    expect(frames[frames.length - 1]).toEqual([newId, ['h2:7']]);
  });

  it("the commit's task ends before a mount effect runs", async () => {
    // With useSyncExternalStore the order is commit, effect, microtask
    const order: string[] = [];
    const Probe = () => {
      useLayoutEffect(() => {
        order.push('commit');
        queueMicrotask(() => order.push('microtask'));
      }, []);
      useEffect(() => {
        order.push('effect');
      }, []);
      return null;
    };
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 200 && !done(); i += 1) {
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      expect(done()).toBe(true);
    };
    const env = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean };
    const saved = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      tree = renderer.create(view({ customElements: { review_card: Probe } }));
      await until(() => gets.length === 1);
      emitRaw(fixtureSet('event-first-offer', gets[0]!.viewId));
      await until(() => order.length === 3);
      expect(order).toEqual(['commit', 'microtask', 'effect']);
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = saved;
    }
  });

  it('shows nothing when disabled', async () => {
    await mountWith(id => fixtureSet('event-first-offer', id));
    await render(view({ customElements: {} }));
    expect(nativeIds()).toEqual([]);
    expect(views()).toBe(0);
  });
});

describe('custom elements v1: a component that suspends', () => {
  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  };
  const deferred = <T,>(): Deferred<T> => {
    let resolve!: Deferred<T>['resolve'];
    let reject!: Deferred<T>['reject'];
    const promise = new Promise<T>((onValue, onError) => {
      resolve = onValue;
      reject = onError;
    });
    return { promise, resolve, reject };
  };

  // Content `n` waits for `loads[n]`; without an entry it renders at once
  let loads: Record<number, Deferred<void>>;
  let dataRenders: number;
  let setCount: (count: number) => void;
  const DataCard: React.FC<AdaptyCustomElementProps> = props => {
    dataRenders += 1;
    const [count, set] = useState(0);
    setCount = set;
    const load = loads[props.bindings['n'] as number];
    if (load) use(load.promise);
    return (
      <View testID={`count-${count}`}>
        <Card {...props} />
      </View>
    );
  };

  const inHost = (Component: React.ComponentType<AdaptyCustomElementProps>) => (
    <Suspense fallback={<View testID="app-fallback" />}>
      {view({ customElements: { review_card: Component, star_rating: Star } })}
    </Suspense>
  );
  let starRenders: number;
  let starUnmounts: number;
  const Star: React.FC<AdaptyCustomElementProps> = () => {
    starRenders += 1;
    useEffect(() => () => void (starUnmounts += 1), []);
    return <View testID="star" />;
  };
  const stars = slot({
    handle: 'h2',
    custom_type: 'star_rating',
    custom_id: 'stars',
  });

  // What is on screen: toJSON() leaves hidden instances out, `root` does not
  const visible = (): ReactTestRendererJSON[] => {
    const walk = (
      node: ReactTestRendererJSON | string,
    ): ReactTestRendererJSON[] =>
      typeof node === 'string'
        ? []
        : [node, ...(node.children ?? []).flatMap(walk)];
    const json = tree!.toJSON();
    return (Array.isArray(json) ? json : json ? [json] : []).flatMap(walk);
  };
  const visibleSlot = (handle = 'h1') => {
    const found = visible().filter(node =>
      String(node.props['nativeID']).startsWith(`${handle}:`),
    );
    expect(found).toHaveLength(1);
    return found[0]!;
  };
  const expectFlowVisible = () => {
    const nodes = visible();
    expect(nodes.filter(n => n.type === 'AdaptyFlowView')).toHaveLength(1);
    expect(nodes.filter(n => n.props['testID'] === 'app-fallback')).toEqual([]);
  };
  const expectEmpty = () => {
    expectFlowVisible();
    expect(visibleSlot().children).toBeNull();
  };
  const expectHeld = (width: number, height: number) => {
    expectFlowVisible();
    expect(visibleSlot().children).toEqual([
      expect.objectContaining({
        type: 'View',
        props: { style: { width, height } },
        children: null,
      }),
    ]);
  };
  const expectContent = (testID = 'count-0') => {
    expectFlowVisible();
    expect(visibleSlot().children).toEqual([
      expect.objectContaining({ props: { testID } }),
    ]);
  };

  // Styles of the held views rendered from now on, committed or not
  const jsxRuntime =
    jest.requireActual<typeof import('react/jsx-runtime')>('react/jsx-runtime');
  let jsx: jest.SpyInstance | undefined;
  const watchHeldRenders = () => {
    jsx = jest.spyOn(jsxRuntime, 'jsx');
    const { calls } = jsx.mock;
    return () =>
      calls
        .filter(([type]) => type === 'View')
        .map(([, props]) => (props as { style?: object } | null)?.style)
        .filter(style => style !== undefined && 'height' in style);
  };
  afterEach(() => {
    jsx?.mockRestore();
    jsx = undefined;
  });

  const layout = async (width: number, height: number) => {
    await act(async () => {
      const onLayout = slotNodes()[0]!.props['onLayout'] as
        | ((event: unknown) => void)
        | undefined;
      onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width, height } } });
    });
  };
  const show = (version: number, overrides: Partial<SlotRecordV1> = {}) =>
    emitSet(slotSet(version, [slot(overrides)]));
  const suspend = async (n: number, version = n) => {
    loads[n] = deferred();
    await show(version, content(n));
  };
  const resume = (n: number) => act(async () => loads[n]!.resolve());

  beforeEach(() => {
    loads = {};
    dataRenders = 0;
    starRenders = 0;
    starUnmounts = 0;
  });

  it('no offer does not start a lazy loader', async () => {
    const loader = jest.fn(
      () => deferred<{ default: typeof DataCard }>().promise,
    );
    await mountWith(
      id => slotSet(1, [slot({ offer: null })], id),
      inHost(lazy(loader)),
    );
    expect(loader).not.toHaveBeenCalled();
    expect(slotNodes()).toHaveLength(0);

    await show(2, { offer: offer({ max_width: null }) });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(nativeIds()).toEqual(['h1:7']);
    expectEmpty();
  });

  it("a lazy component does not reach the app's fallback", async () => {
    const load = deferred<{ default: typeof DataCard }>();
    await mountWith(
      id => slotSet(1, [slot()], id),
      inHost(lazy(() => load.promise)),
    );
    expect(visibleSlot().props['nativeID']).toBe('h1:7');
    expectEmpty();
    expect(requests(SURRENDER)).toEqual([]);
  });

  it('a lazy component appears when it is loaded', async () => {
    const load = deferred<{ default: typeof DataCard }>();
    await mountWith(
      id => slotSet(1, [slot()], id),
      inHost(lazy(() => load.promise)),
    );
    expect(mounts).toBe(0);

    await act(async () => load.resolve({ default: DataCard }));
    expectContent();
    expect(mounts).toBe(1);
  });

  const keepsItsSize = async () => {
    const node = slotNodes()[0];
    const before = [commits, dataRenders];
    await layout(200, 112);
    // The size is kept in a ref: a layout renders nothing
    expect([commits, dataRenders]).toEqual(before);
    expectContent();

    await suspend(2);
    expectHeld(200, 112);
    expect(slotNodes()[0]).toBe(node);
    expect(nativeIds()).toEqual(['h1:7']);
  };

  it('a component that suspends again keeps its size', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await keepsItsSize();
  });

  it('the held view does not overwrite the size', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await layout(200, 112);
    await suspend(2);
    await layout(160, 112);
    await show(3, { ...content(2), offer: offer({ token: 8 }) });
    expect(nativeIds()).toEqual(['h1:8']);
    expectHeld(200, 112);
  });

  it('a suspended slot narrows and widens without losing the content size', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await layout(200, 112);
    await suspend(2);
    expect(nativeIds()).toEqual(['h1:7']);
    expectHeld(200, 112);

    const steps: [number, number | null, number][] = [
      [8, 160, 160],
      [9, 240, 200],
      [10, null, 200],
    ];
    for (const [token, max_width, width] of steps) {
      await show(token, { ...content(2), offer: offer({ token, max_width }) });
      expect(nativeIds()).toEqual([`h1:${token}`]);
      expectHeld(width, 112);
      // Native lays the held view out and reports it
      await layout(width, 112);
    }
  });

  it('suspends before the first layout event', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await suspend(2);
    expectEmpty();

    await resume(2);
    expectContent();
  });

  it('resumes with a different size', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await layout(200, 112);
    await suspend(2);
    await resume(2);
    expectContent();

    await layout(120, 60);
    await suspend(3);
    expectHeld(120, 60);
  });

  it('content that comes back at the held frame is held at that size', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await layout(200, 112);
    await suspend(2);
    const narrow = offer({ token: 8, max_width: 160 });
    await show(3, { ...content(2), offer: narrow });
    await layout(160, 112);

    // Same frame: RN sends no layout event
    await resume(2);
    expectContent();
    await show(4, { ...content(2), offer: offer({ token: 9 }) });
    loads[5] = deferred();
    await show(5, { ...content(5), offer: offer({ token: 9 }) });
    expectHeld(160, 112);
  });

  it('an ordinary hold renders its view once', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await layout(200, 112);
    const heldRenders = watchHeldRenders();
    await suspend(2);
    expectHeld(200, 112);
    expect(heldRenders()).toEqual([{ width: 200, height: 112 }]);
  });

  it('a fallback prepared in a hidden <Activity> takes the size when it is shown', async () => {
    await mountWith(
      id => slotSet(1, [slot()], id),
      activity('visible', inHost(DataCard)),
    );
    await layout(200, 112);
    await render(activity('hidden', inHost(DataCard)));
    const heldRenders = watchHeldRenders();
    await suspend(2);
    expect(heldRenders()).toContainEqual({ width: 200, height: 112 });

    // Was already queued when the tree was hidden
    await layout(120, 112);
    await render(activity('visible', inHost(DataCard)));
    expectHeld(120, 112);
  });

  it('hiding and showing a held slot does not take the size again', async () => {
    await mountWith(
      id => slotSet(1, [slot()], id),
      activity('visible', inHost(DataCard)),
    );
    await layout(200, 112);
    await suspend(2);
    const narrow = offer({ token: 8, max_width: 160 });
    await show(3, { ...content(2), offer: narrow });
    await layout(160, 112);
    expectHeld(160, 112);

    await render(activity('hidden', inHost(DataCard)));
    await render(activity('visible', inHost(DataCard)));
    await show(4, { ...content(2), offer: offer({ token: 9 }) });
    expectHeld(200, 112);
  });

  it('a fallback that never reached the screen fixes no size', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await layout(200, 112);

    // A transition renders the fallback and drops it: the old content stays
    loads[2] = deferred();
    const heldRenders = watchHeldRenders();
    await act(async () =>
      startTransition(() => emitRaw(slotSet(2, [slot(content(2))]))),
    );
    expect(heldRenders()).toContainEqual({ width: 200, height: 112 });
    expectContent();

    await layout(120, 60);
    await suspend(3);
    expectHeld(120, 60);
  });

  it('it comes back with its state', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    await layout(200, 112);
    expectContent('count-0');
    await act(async () => setCount(5));
    await suspend(2);
    expectHeld(200, 112);

    await resume(2);
    expectContent('count-5');
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
  });

  it('a component that renders nothing still collapses', async () => {
    const Vanishing: React.FC<AdaptyCustomElementProps> = ({ bindings }) =>
      bindings['n'] === 2 ? null : <View testID="count-0" />;
    await mountWith(id => slotSet(1, [slot()], id), inHost(Vanishing));
    await layout(200, 112);
    expectContent();

    await show(2, content(2));
    expectEmpty();
  });

  describe('a rejection', () => {
    let consoleError: jest.SpyInstance;
    beforeEach(() => {
      // React reports the caught error
      consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => consoleError.mockRestore());

    const surrender = { method: SURRENDER, handle: 'h1' };

    it('a rejected import surrenders the slot', async () => {
      const load = deferred<{ default: typeof DataCard }>();
      const loader = jest.fn(() => load.promise);
      await mountWith(id => slotSet(1, [slot()], id), inHost(lazy(loader)));
      expect(requests(SURRENDER)).toEqual([]);

      await act(async () => load.reject(new Error('import')));
      expect(requests(SURRENDER)).toEqual([surrender]);
      expectEmpty();

      await show(2, { ...content(2), offer: offer({ token: 8 }) });
      expect(loader).toHaveBeenCalledTimes(1);
      expect(requests(SURRENDER)).toEqual([surrender]);
      expectEmpty();
    });

    it('rejected data surrenders the slot', async () => {
      await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
      await layout(200, 112);
      await suspend(2);
      expect(requests(SURRENDER)).toEqual([]);

      await act(async () => loads[2]!.reject(new Error('data')));
      expect(requests(SURRENDER)).toEqual([surrender]);
      expectEmpty();

      const renders = dataRenders;
      await show(3, { ...content(3), offer: offer({ token: 8 }) });
      expect(dataRenders).toBe(renders);
      expect(requests(SURRENDER)).toEqual([surrender]);
      expectEmpty();
    });

    it('the neighbour keeps running', async () => {
      await mountWith(id => slotSet(1, [slot(), stars], id), inHost(DataCard));
      const renders = starRenders;
      const expectNeighbour = () => {
        expect(visibleSlot('h2').children).toEqual([
          expect.objectContaining({ props: { testID: 'star' } }),
        ]);
        expect(starRenders).toBe(renders);
        expect(starUnmounts).toBe(0);
      };

      loads[2] = deferred();
      await emitSet(slotSet(2, [slot(content(2)), stars]));
      expectEmpty();
      expectNeighbour();

      await act(async () => loads[2]!.reject(new Error('data')));
      expect(requests(SURRENDER)).toEqual([surrender]);
      expectNeighbour();
    });
  });

  it('a saved send works while suspended', async () => {
    await mountWith(id => slotSet(1, [slot()], id), inHost(DataCard));
    const { sendMessage } = lastProps();
    await layout(200, 112);
    await suspend(2);
    expectHeld(200, 112);

    await expect(sendMessage({ a: 1 })).resolves.toBe(true);
    expect(requests(SEND)).toEqual([
      { method: SEND, handle: 'h1', payload: { a: 1 } },
    ]);
  });

  it('StrictMode holds the size too', async () => {
    await mountWith(
      id => slotSet(1, [slot()], id),
      <React.StrictMode>{inHost(DataCard)}</React.StrictMode>,
    );
    await keepsItsSize();
    // The held size stays fixed, the double initialiser included
    await layout(160, 112);
    await show(3, { ...content(2), offer: offer({ token: 8 }) });
    expectHeld(200, 112);
  });
});
