import React, { useLayoutEffect } from 'react';
import { TurboModuleRegistry, View } from 'react-native';
import renderer, { act, ReactTestRenderer } from 'react-test-renderer';
import type { AdaptyFlow } from '@/types';
import type { NativeAdaptyFlowViewProps } from './types';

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

jest.mock('./native-components', () => ({
  AdaptyFlowViewHost: 'AdaptyFlowView',
}));

type Listener = (data: unknown) => void;
const mockListeners = new Map<string, Set<Listener>>();

jest.mock('@/bridge', () => {
  const add = (event: string, cb: (data: unknown) => void) => {
    const set = mockListeners.get(event) ?? new Set();
    mockListeners.set(event, set);
    set.add(cb);
    return { remove: () => set.delete(cb) };
  };
  return { $bridge: { addEventListener: add, addRawEventListener: add } };
});

import { AdaptyFlowView } from './AdaptyFlowView';

const mockHandle = jest.fn(async () => '{}');

const flowA = (): AdaptyFlow =>
  ({ id: 'a', version: 1 }) as unknown as AdaptyFlow;
const flowB = (): AdaptyFlow =>
  ({ id: 'b', version: 1 }) as unknown as AdaptyFlow;

let tree: ReactTestRenderer | undefined;

const render = async (element: React.ReactElement) => {
  await act(async () => {
    if (tree) tree.update(element);
    else tree = renderer.create(element);
  });
};

const hosts = () => tree!.root.findAllByType('AdaptyFlowView' as never);
const hostProps = () => hosts()[0]!.props as NativeAdaptyFlowViewProps;
const viewId = () => hostProps().viewId;
const listenerCount = (event: string) => mockListeners.get(event)?.size ?? 0;

const emitAppeared = (cb: Listener, id: string) =>
  act(async () => cb({ id: 'flow_view_did_appear', view: { id } }));
const appearedListener = () => {
  const [cb] = mockListeners.get('flow_view_did_appear') ?? [];
  return cb!;
};

// No native custom element protocol in this module: every flow is ordinary
beforeEach(() => {
  tree = undefined;
  mockListeners.clear();
  mockHandle.mockClear();
  (TurboModuleRegistry.get as jest.Mock).mockImplementation(() => ({
    handle: mockHandle,
  }));
});

afterEach(async () => {
  if (tree) await act(async () => tree!.unmount());
});

describe('ordinary flow of AdaptyFlowView', () => {
  it.each([
    ['without a map', undefined],
    ['with an empty map', {}],
  ])(
    'delivers the first onAppeared with an empty map (%s)',
    async (_name, customElements) => {
      const onAppeared = jest.fn();
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={customElements}
          onAppeared={onAppeared}
        />,
      );
      expect(hosts()).toHaveLength(1);
      expect(mockHandle).not.toHaveBeenCalled();

      await emitAppeared(appearedListener(), viewId());
      expect(onAppeared).toHaveBeenCalledWith({ id: viewId() });
    },
  );

  it.each([
    ['without a map', undefined],
    ['with an empty map', {}],
    ['with a map but no native protocol', { card: () => null }],
  ])(
    'forwards caller children to the host of an ordinary flow (%s)',
    async (_name, customElements) => {
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={customElements}
        >
          <View testID="loading" />
        </AdaptyFlowView>,
      );
      expect(hosts()).toHaveLength(1);
      expect(
        hosts()[0]!.findAll(node => node.props['testID'] === 'loading'),
      ).not.toHaveLength(0);
      expect('customElementTypes' in hostProps()).toBe(false);
      expect(mockHandle).not.toHaveBeenCalled();
    },
  );

  it('remounts an empty-map view on a params change', async () => {
    await render(
      <AdaptyFlowView flow={flowA()} params={{ preferredLocales: ['en'] }} />,
    );
    const oldHost = hosts()[0];
    const oldId = viewId();

    await render(
      <AdaptyFlowView flow={flowA()} params={{ preferredLocales: ['es'] }} />,
    );
    expect(hosts()).toHaveLength(1);
    expect(hosts()[0]).not.toBe(oldHost);
    expect(viewId()).not.toBe(oldId);
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it('keeps a late onAppeared of the old configuration away from user callbacks', async () => {
    // Fires from a layout effect: after the switch commit, before the passive
    // cleanup of the old subscription
    const Probe: React.FC<{ fire?: () => void }> = ({ fire }) => {
      useLayoutEffect(() => fire?.());
      return null;
    };
    const onAppeared = jest.fn();
    const view = (flow: AdaptyFlow, fire?: () => void) => (
      <>
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flow}
          onAppeared={onAppeared}
        />
        <Probe fire={fire} />
      </>
    );

    await render(view(flowA()));
    const oldId = viewId();
    const oldListener = appearedListener();

    let oldSubscribed = false;
    await render(
      view(flowB(), () => {
        oldSubscribed = listenerCount('flow_view_did_appear') === 1;
        oldListener({ id: 'flow_view_did_appear', view: { id: oldId } });
      }),
    );
    expect(oldSubscribed).toBe(true);
    expect(onAppeared).not.toHaveBeenCalled();

    const newId = viewId();
    await emitAppeared(appearedListener(), newId);
    expect(onAppeared).toHaveBeenCalledTimes(1);
    expect(onAppeared).toHaveBeenCalledWith({ id: newId });
  });

  it.each([
    ['a user style', { flex: 1, direction: 'rtl' as const }],
    ['no user style', undefined],
  ])('passes %s unchanged to the host', async (_name, userStyle) => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        style={userStyle}
      />,
    );
    expect(hostProps().style).toBe(userStyle);
  });
});
