import React from 'react';
import renderer, { act, ReactTestRenderer } from 'react-test-renderer';
import type { AdaptyFlow } from '@/types';
import type { NativeAdaptyFlowViewProps } from './types';

jest.mock('@/coders/factory', () => ({
  coderFactory: {
    createFlowCoder: () => ({
      encode: (flow: { id: string; version: number }) => ({ ...flow }),
    }),
    // Real params coder: it encodes and validates startPayload
    createUiCreateFlowViewParamsCoder: () =>
      jest
        .requireActual('@/coders/factory')
        .coderFactory.createUiCreateFlowViewParamsCoder(),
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
    addRawEventListener: () => ({ remove: () => undefined }),
    request: jest.fn(),
  },
}));

jest.mock('./create-flow-event-handlers', () => ({
  createFlowEventHandlers: jest.fn(() => () => undefined),
}));

import { AdaptyError } from '@/adapty-error';
import { AdaptyFlowView } from './AdaptyFlowView';

const flow = { id: 'a', version: 1 } as unknown as AdaptyFlow;

let tree: ReactTestRenderer | undefined;

const render = async (element: React.ReactElement) => {
  await act(async () => {
    if (tree) tree.update(element);
    else tree = renderer.create(element);
  });
};

const hostProps = () =>
  tree!.root.findByType('AdaptyFlowView' as never)
    .props as NativeAdaptyFlowViewProps;

describe('AdaptyFlowView startPayload', () => {
  beforeEach(() => {
    tree = undefined;
  });

  afterEach(async () => {
    if (tree) await act(async () => tree!.unmount());
  });

  it('sends start_payload in flowJson', async () => {
    await render(
      <AdaptyFlowView
        flow={flow}
        params={{ preferredLocales: [], startPayload: { userName: 'Ann' } }}
      />,
    );

    const wire = JSON.parse(hostProps().flowJson) as {
      start_payload?: unknown;
    };
    expect(wire.start_payload).toStrictEqual({ userName: 'Ann' });
  });

  it('throws encodingFailed on the first render for an invalid startPayload', async () => {
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const rendering = render(
      <AdaptyFlowView
        flow={flow}
        params={{ preferredLocales: [], startPayload: null as never }}
      />,
    );

    await expect(rendering).rejects.toBeInstanceOf(AdaptyError);
    await expect(rendering).rejects.toMatchObject({
      codeName: 'encodingFailed',
    });
    tree = undefined;
    consoleError.mockRestore();
  });
});
