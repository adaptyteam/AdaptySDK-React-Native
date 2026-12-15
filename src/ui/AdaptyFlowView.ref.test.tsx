import React, { createRef } from 'react';
import renderer, { act, ReactTestRenderer } from 'react-test-renderer';
import { TurboModuleRegistry } from 'react-native';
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

jest.mock('@/bridge', () => ({
  $bridge: {
    addRawEventListener: () => ({ remove: () => undefined }),
    request: jest.fn(),
  },
}));

jest.mock('./create-flow-event-handlers', () => ({
  createFlowEventHandlers: jest.fn(() => () => undefined),
}));

import { $bridge } from '@/bridge';
import { AdaptyFlowView, type AdaptyFlowViewRef } from './AdaptyFlowView';

const mockRequest = $bridge.request as jest.Mock;
const mockSyncHandle = jest.fn(async (method: string) =>
  method === 'flow_view_sync'
    ? JSON.stringify({ records: [], cursor: 0 })
    : '{}',
);

const flowA = (): AdaptyFlow =>
  ({ id: 'a', version: 1 }) as unknown as AdaptyFlow;
const flowB = (): AdaptyFlow =>
  ({ id: 'b', version: 1 }) as unknown as AdaptyFlow;

const Noop = () => null;

let tree: ReactTestRenderer | undefined;

const render = async (element: React.ReactElement) => {
  await act(async () => {
    if (tree) tree.update(element);
    else tree = renderer.create(element);
  });
};

const host = () => tree!.root.findByType('AdaptyFlowView' as never);

const hostViewId = () => (host().props as NativeAdaptyFlowViewProps).viewId;

const sendCalls = () =>
  mockRequest.mock.calls.filter(
    ([method]) => method === 'adapty_ui_send_app_message',
  );

const sentBody = (index: number) =>
  JSON.parse(sendCalls()[index]![1] as string) as Record<string, unknown>;

describe('AdaptyFlowView ref: sendAppMessage', () => {
  beforeEach(() => {
    tree = undefined;
    mockRequest.mockReset();
    mockRequest.mockResolvedValue(true);
    mockSyncHandle.mockClear();
    (TurboModuleRegistry.get as jest.Mock).mockImplementation(() => ({
      handle: mockSyncHandle,
    }));
  });

  afterEach(async () => {
    if (tree) await act(async () => tree!.unmount());
  });

  it('encodes the request with the committed view id and resolves to undefined', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flowA()}
        params={{ preferredLocales: [] }}
      />,
    );

    await expect(
      ref.current!.sendAppMessage({ action: 'confirmed' }),
    ).resolves.toBeUndefined();

    expect(mockRequest).toHaveBeenCalledWith(
      'adapty_ui_send_app_message',
      expect.any(String),
      'Void',
      expect.any(Object),
    );
    expect(hostViewId()).toMatch(/^a_.+:0$/);
    expect(sentBody(0)).toEqual({
      method: 'adapty_ui_send_app_message',
      id: hostViewId(),
      message_id: expect.any(String),
      payload: { action: 'confirmed' },
    });
  });

  it('rejects with the native error', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flowA()}
        params={{ preferredLocales: [] }}
      />,
    );

    const nativeError = new Error('viewNotFound');
    mockRequest.mockRejectedValueOnce(nativeError);
    await expect(ref.current!.sendAppMessage({ a: 1 })).rejects.toBe(
      nativeError,
    );
    expect(sentBody(0)['id']).toBe(hostViewId());
  });

  it('mounts an ordinary flow at once without flow_view_sync', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{}}
      />,
    );
    expect(hostViewId()).toMatch(/^a_.+:0$/);
    expect(mockSyncHandle).not.toHaveBeenCalled();
  });

  it('native error while the barrier is pending', async () => {
    let resolveSync!: () => void;
    mockSyncHandle.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          resolveSync = () =>
            resolve(JSON.stringify({ records: [], cursor: 0 }));
        }),
    );
    const ref = createRef<AdaptyFlowViewRef>();
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        ref={ref}
        flow={flowA()}
        customElements={{ a: Noop }}
      />,
    );
    // Barrier pending: only the placeholder is mounted
    expect(tree!.root.findAllByType('AdaptyFlowView' as never)).toHaveLength(0);

    const nativeError = new Error('viewNotFound');
    mockRequest.mockRejectedValueOnce(nativeError);
    await expect(ref.current!.sendAppMessage({ a: 1 })).rejects.toBe(
      nativeError,
    );

    await act(async () => resolveSync());
    expect(sentBody(0)['id']).toBe(hostViewId());
  });

  it('keeps the handle identity across re-renders', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flowA()}
        params={{ preferredLocales: [] }}
        onAppeared={() => false}
      />,
    );
    const handle = ref.current;
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flowA()}
        params={{ preferredLocales: [] }}
        onAppeared={() => true}
      />,
    );
    expect(ref.current).toBe(handle);
  });

  it('changes the view id and remounts the host when params change for the same flow', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    const flow = flowA();
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flow}
        params={{ preferredLocales: ['en'] }}
      />,
    );
    const oldId = hostViewId();
    const oldHost = host();

    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flow}
        params={{ preferredLocales: ['es'] }}
      />,
    );
    const newId = hostViewId();
    expect(newId).not.toBe(oldId);
    expect(newId).toMatch(/^a_.+:1$/);
    expect(newId.slice(0, -2)).toBe(oldId.slice(0, -2));
    expect(host()).not.toBe(oldHost);

    await ref.current!.sendAppMessage({ a: 1 });
    expect(sentBody(0)['id']).toBe(newId);
  });

  it('sends to the new view id from an earlier sibling layout effect in the params-change commit', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    const flow = flowA();
    const Sibling = ({ locale }: { locale: string }) => {
      React.useLayoutEffect(() => {
        if (locale === 'es') void ref.current!.sendAppMessage({ locale });
      }, [locale]);
      return null;
    };
    const App = ({ locale }: { locale: string }) => (
      <>
        <Sibling locale={locale} />
        <AdaptyFlowView
          ref={ref}
          flow={flow}
          params={{ preferredLocales: [locale] }}
        />
      </>
    );

    await render(<App locale="en" />);
    await render(<App locale="es" />);

    expect(hostViewId()).toMatch(/^a_.+:1$/);
    expect(sendCalls()).toHaveLength(1);
    expect(sentBody(0)['id']).toBe(hostViewId());
  });

  it('keeps the view id when re-rendered with equal flowJson', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flowA()}
        params={{ preferredLocales: ['en'] }}
      />,
    );
    const id = hostViewId();
    const oldHost = host();

    // New object identities, same encoded value
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flowA()}
        params={{ preferredLocales: ['en'] }}
      />,
    );
    expect(hostViewId()).toBe(id);
    expect(host()).toBe(oldHost);
  });

  it('an in-flight call keeps the id it started with', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    const flow = flowA();
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flow}
        params={{ preferredLocales: ['en'] }}
      />,
    );
    const oldId = hostViewId();
    const handle = ref.current!;

    let resolveFirst!: (value: unknown) => void;
    mockRequest.mockImplementationOnce(
      () => new Promise(resolve => (resolveFirst = resolve)),
    );
    const first = handle.sendAppMessage({ step: 1 });

    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flow}
        params={{ preferredLocales: ['es'] }}
      />,
    );
    const newId = hostViewId();
    expect(newId).not.toBe(oldId);

    const second = handle.sendAppMessage({ step: 2 });
    resolveFirst(true);
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();

    expect(sentBody(0)).toMatchObject({ id: oldId, payload: { step: 1 } });
    expect(sentBody(1)).toMatchObject({ id: newId, payload: { step: 2 } });
    expect(ref.current).toBe(handle);
  });

  it('keeps the old id for a started call across a configuration switch', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        ref={ref}
        flow={flowA()}
      />,
    );
    const oldId = hostViewId();
    const handle = ref.current!;

    let resolveFirst!: (value: unknown) => void;
    mockRequest.mockImplementationOnce(
      () => new Promise(resolve => (resolveFirst = resolve)),
    );
    const first = handle.sendAppMessage({ step: 1 });

    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        ref={ref}
        flow={flowB()}
      />,
    );
    const newId = hostViewId();
    expect(newId).not.toBe(oldId);

    const second = handle.sendAppMessage({ step: 2 });
    resolveFirst(true);
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();

    expect(sentBody(0)).toMatchObject({ id: oldId, payload: { step: 1 } });
    expect(sentBody(1)).toMatchObject({ id: newId, payload: { step: 2 } });
    expect(ref.current).toBe(handle);
  });

  it('serves a sibling layout effect the id during a same-id update', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    const calls: Promise<void>[] = [];
    const Sibling = ({ active }: { active: boolean }) => {
      React.useLayoutEffect(() => {
        if (active) calls.push(ref.current!.sendAppMessage({ step: 'sync' }));
      });
      return null;
    };
    const app = (onAppeared: () => boolean, active: boolean) => (
      <>
        {/* Before the view: its layout effect runs ahead of the view's */}
        <Sibling active={active} />
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          ref={ref}
          flow={flowA()}
          onAppeared={onAppeared}
        />
      </>
    );

    await render(app(() => false, false));
    const id = hostViewId();
    await render(app(() => true, true));

    expect(calls).toHaveLength(1);
    await expect(calls[0]).resolves.toBeUndefined();
    expect(sentBody(0)).toMatchObject({ id, payload: { step: 'sync' } });
  });

  it('rejects while hidden by <Activity> and resumes when shown', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    const app = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}>
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          ref={ref}
          flow={flowA()}
        />
      </React.Activity>
    );
    await render(app('visible'));
    const id = hostViewId();
    const handle = ref.current!;

    await render(app('hidden'));
    await expect(handle.sendAppMessage({ a: 1 })).rejects.toThrow(
      'View reference not found',
    );
    expect(sendCalls()).toHaveLength(0);

    await render(app('visible'));
    await expect(
      ref.current!.sendAppMessage({ a: 2 }),
    ).resolves.toBeUndefined();
    expect(sentBody(0)).toMatchObject({ id, payload: { a: 2 } });
  });

  it('rejects without a bridge call after unmount', async () => {
    const ref = createRef<AdaptyFlowViewRef>();
    await render(
      <AdaptyFlowView
        ref={ref}
        flow={flowA()}
        params={{ preferredLocales: [] }}
      />,
    );
    const handle = ref.current!;

    await act(async () => tree!.unmount());
    tree = undefined;
    expect(ref.current).toBeNull();

    await expect(handle.sendAppMessage({ a: 1 })).rejects.toThrow(
      'View reference not found',
    );
    expect(sendCalls()).toHaveLength(0);
  });
});
