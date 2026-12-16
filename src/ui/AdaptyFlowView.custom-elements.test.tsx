import React from 'react';
import { TurboModuleRegistry, View } from 'react-native';
import renderer, { act, ReactTestRenderer } from 'react-test-renderer';
import type { AdaptyFlow } from '@/types';
import type { AdaptyCustomElements } from './custom-elements-types';
import type { NativeAdaptyFlowViewProps } from './types';

jest.mock('@/coders/factory', () => ({
  coderFactory: {
    createFlowCoder: () => ({
      encode: (flow: { id: string; version: number }) => ({ ...flow }),
    }),
    createUiCreateFlowViewParamsCoder: () => ({ encode: () => ({}) }),
  },
}));

jest.mock('@/utils', () => ({
  ...jest.requireActual('@/utils'),
  shouldEnableMock: () => false,
}));

jest.mock('./native-components', () => ({
  AdaptyFlowViewHost: 'AdaptyFlowView',
}));

jest.mock('@/bridge', () => ({
  $bridge: {
    addEventListener: () => ({ remove: () => undefined }),
    addRawEventListener: () => ({ remove: () => undefined }),
    request: jest.fn(async () => true),
  },
}));

jest.mock('./use-flow-event-subscription', () => ({
  useFlowEventSubscription: jest.fn(() => ({ current: null })),
}));

import { AdaptyFlowView } from './AdaptyFlowView';
import { resetCustomElementsProtocol } from './custom-elements-v1';

// The native module exports protocol 1: custom element flows take the v1 path
const mockHandle = jest.fn(async () => '{}');

const flowA = (): AdaptyFlow =>
  ({ id: 'a', version: 1 }) as unknown as AdaptyFlow;
const flowB = (): AdaptyFlow =>
  ({ id: 'b', version: 1 }) as unknown as AdaptyFlow;

const Element = () => <View />;

let tree: ReactTestRenderer;

const render = async (element: React.ReactElement) => {
  await act(async () => {
    if (tree) tree.update(element);
    else tree = renderer.create(element);
  });
};

const host = () => tree.root.findByType('AdaptyFlowView' as never);
const hostProps = (instance = host()) =>
  instance.props as NativeAdaptyFlowViewProps;

describe('AdaptyFlowView custom elements and configuration identity', () => {
  beforeEach(() => {
    tree = undefined as unknown as ReactTestRenderer;
    mockHandle.mockClear();
    (TurboModuleRegistry.get as jest.Mock).mockImplementation(() => ({
      handle: mockHandle,
      getConstants: () => ({ customElementsProtocol: 1 }),
    }));
    resetCustomElementsProtocol();
  });

  afterEach(async () => {
    await act(async () => tree.unmount());
  });

  it('passes the sorted map keys as a stable customElementTypes', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ b: Element, a: Element }}
      />,
    );
    const first = hostProps().customElementTypes;
    expect(first).toEqual(['a', 'b']);
    expect(mockHandle).toHaveBeenCalledWith(
      'adapty_ui_subscribe_custom_elements',
      {
        args: expect.stringContaining(
          JSON.stringify({ view_id: hostProps().viewId }).slice(1, -1),
        ),
      },
    );

    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ a: () => null, b: Element }}
      />,
    );
    expect(hostProps().customElementTypes).toBe(first);
  });

  it.each([
    ['without a map', undefined],
    ['with an empty map', {}],
  ])('omits customElementTypes %s', async (_name, customElements) => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={customElements as AdaptyCustomElements | undefined}
      />,
    );
    expect('customElementTypes' in host().props).toBe(false);
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it('keeps the types out of flowJson', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ a: Element }}
      />,
    );
    const flowJson = JSON.parse(hostProps().flowJson);
    expect(flowJson).toEqual({ flow: { id: 'a', version: 1 } });
    expect(flowJson).not.toHaveProperty('rn_custom_element_types');
  });

  it('keeps the viewId and host for a new flow object with the same encoded value', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ a: Element }}
      />,
    );
    const before = host();
    const viewId = hostProps(before).viewId;
    expect(viewId).toMatch(/:0$/);

    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ a: Element }}
      />,
    );
    expect(hostProps().viewId).toBe(viewId);
    expect(host()).toBe(before);
  });

  it('treats an undefined and an empty map as the same configuration', async () => {
    await render(
      <AdaptyFlowView params={{ preferredLocales: [] }} flow={flowA()} />,
    );
    const viewId = hostProps().viewId;
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{}}
      />,
    );
    expect(hostProps().viewId).toBe(viewId);
  });

  it('assigns a new id and host for every configuration change, A → B → A included', async () => {
    await render(
      <AdaptyFlowView params={{ preferredLocales: [] }} flow={flowA()} />,
    );
    const hostA = host();
    const idA = hostProps(hostA).viewId;
    await render(
      <AdaptyFlowView params={{ preferredLocales: [] }} flow={flowB()} />,
    );
    const hostB = host();
    const idB = hostProps(hostB).viewId;
    await render(
      <AdaptyFlowView params={{ preferredLocales: [] }} flow={flowA()} />,
    );
    const idA2 = hostProps().viewId;

    expect(new Set([idA, idB, idA2]).size).toBe(3);
    expect(hostB).not.toBe(hostA);
    expect(host()).not.toBe(hostB);
    // `${flow.id}_${reactId}:${seq}`: seq keeps growing across flows
    const reactId = idA.replace(/^a_/, '').replace(/:0$/, '');
    expect([idA, idB, idA2]).toEqual([
      `a_${reactId}:0`,
      `b_${reactId}:1`,
      `a_${reactId}:2`,
    ]);
  });

  it('assigns a new id when the type set changes', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ a: Element }}
      />,
    );
    const viewId = hostProps().viewId;
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ a: Element, b: Element }}
      />,
    );
    expect(hostProps().viewId).not.toBe(viewId);
  });
});
