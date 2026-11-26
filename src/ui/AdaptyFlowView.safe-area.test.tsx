import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { TurboModuleRegistry } from 'react-native';

// Capture the params handed to the create-flow-view coder. `mock`-prefixed so
// the jest.mock factory below may reference it before initialization.
const mockEncodeParams = jest.fn().mockReturnValue({});

jest.mock('@/coders/factory', () => ({
  coderFactory: {
    createFlowCoder: () => ({ encode: () => ({ encoded: true }) }),
    createUiCreateFlowViewParamsCoder: () => ({ encode: mockEncodeParams }),
  },
}));

jest.mock('./use-flow-event-subscription', () => ({
  useFlowEventSubscription: jest.fn(() => ({ current: null })),
}));

import { AdaptyFlowView } from './AdaptyFlowView';

// Explicit flow_view_sync response; the fallback path is covered in
// custom-elements.test.tsx
const mockSyncHandle = jest.fn(async (method: string) =>
  method === 'flow_view_sync'
    ? JSON.stringify({ records: [], cursor: 0 })
    : '{}',
);

describe('AdaptyFlowView safe-area paddings', () => {
  const flow = { id: 'flow-1' } as any;

  beforeEach(() => {
    mockEncodeParams.mockClear();
    (TurboModuleRegistry.get as jest.Mock).mockImplementation(() => ({
      handle: mockSyncHandle,
    }));
  });

  it('defaults android.enableSafeArea to false when the prop is unset', async () => {
    await act(async () => {
      renderer.create(
        <AdaptyFlowView
          flow={flow}
          params={{ preferredLocales: [], prefetchProducts: false }}
        />,
      );
    });

    expect(mockEncodeParams).toHaveBeenCalledWith(
      expect.objectContaining({ android: { enableSafeArea: false } }),
      expect.anything(),
    );
  });

  it('respects a caller-supplied android.enableSafeArea override', async () => {
    await act(async () => {
      renderer.create(
        <AdaptyFlowView
          flow={flow}
          params={{ preferredLocales: [], android: { enableSafeArea: true } }}
        />,
      );
    });

    expect(mockEncodeParams).toHaveBeenCalledWith(
      expect.objectContaining({ android: { enableSafeArea: true } }),
      expect.anything(),
    );
  });
});
