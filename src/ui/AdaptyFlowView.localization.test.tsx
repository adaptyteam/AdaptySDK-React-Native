import React from 'react';
import renderer, { act, ReactTestRenderer } from 'react-test-renderer';
import type { FlowDidAskLocalizationEvent } from '@adapty/core';
import type { AdaptyFlow } from '@/types';
import type { AdaptyError } from '@/adapty-error';
import { Log } from '@/logger';
import type { NativeAdaptyFlowViewProps } from './types';

jest.mock('@/coders/factory', () => ({
  coderFactory: {
    createFlowCoder: () => ({
      encode: (flow: { id: string; version: number }) => ({ ...flow }),
    }),
    // Real params coder: custom_id must reach localization_strategy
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

import { AdaptyFlowView, AdaptyFlowViewProps } from './AdaptyFlowView';
import { flowLocalizationRegistry } from './flow-localization';

const flow = { id: 'a', version: 1 } as unknown as AdaptyFlow;

let tree: ReactTestRenderer | undefined;

const render = async (element: React.ReactElement) => {
  await act(async () => {
    if (tree) tree.update(element);
    else tree = renderer.create(element);
  });
};

const host = () => tree!.root.findByType('AdaptyFlowView' as never);

const hostProps = () => host().props as NativeAdaptyFlowViewProps;

const strategy = () =>
  (
    JSON.parse(hostProps().flowJson) as {
      localization_strategy?: { custom_id?: string };
    }
  ).localization_strategy;

const customId = () => strategy()?.custom_id;

const ask = (resolverId: string): FlowDidAskLocalizationEvent => ({
  id: 'flow_view_did_ask_localization',
  eventId: 'event-1',
  resolverId,
  preferredLocales: ['pt-BR'],
  source: { locales: ['en', 'pt'], defaultLocale: 'en' },
});

describe('AdaptyFlowView custom localization resolver', () => {
  beforeEach(() => {
    tree = undefined;
  });

  afterEach(async () => {
    if (tree) await act(async () => tree!.unmount());
  });

  it('sends custom_id when a custom resolver is set', async () => {
    await render(
      <AdaptyFlowView
        flow={flow}
        params={{
          preferredLocales: [],
          localizationStrategy: { customResolver: () => 'en' },
        }}
      />,
    );

    const id = customId();
    expect(typeof id).toBe('string');
    expect(flowLocalizationRegistry.has(id!)).toBe(true);
  });

  it('keeps custom_id, viewId and the host across re-renders with a new resolver function', async () => {
    await render(
      <AdaptyFlowView
        flow={flow}
        params={{
          preferredLocales: [],
          localizationStrategy: { customResolver: () => 'en' },
        }}
      />,
    );
    const id = customId()!;
    const viewId = hostProps().viewId;
    const hostInstance = host();

    await render(
      <AdaptyFlowView
        flow={flow}
        params={{
          preferredLocales: [],
          localizationStrategy: { customResolver: () => 'pt' },
        }}
      />,
    );

    expect(customId()).toBe(id);
    expect(hostProps().viewId).toBe(viewId);
    expect(host()).toBe(hostInstance);
    expect(flowLocalizationRegistry.resolve(ask(id))).toStrictEqual({
      locale: 'pt',
    });
  });

  it('unregisters on unmount', async () => {
    await render(
      <AdaptyFlowView
        flow={flow}
        params={{
          preferredLocales: [],
          localizationStrategy: { customResolver: () => 'en' },
        }}
      />,
    );
    const id = customId()!;

    await act(async () => tree!.unmount());
    tree = undefined;

    expect(flowLocalizationRegistry.has(id)).toBe(false);
  });

  it('sends no custom_id without a custom resolver', async () => {
    await render(
      <AdaptyFlowView flow={flow} params={{ preferredLocales: [] }} />,
    );

    expect(customId()).toBeUndefined();
  });

  it('stays registered while hidden by <Activity>', async () => {
    const element = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}>
        <AdaptyFlowView
          flow={flow}
          params={{
            preferredLocales: [],
            localizationStrategy: { customResolver: () => 'pt' },
          }}
        />
      </React.Activity>
    );
    await render(element('visible'));
    const id = customId()!;
    const hostInstance = host();

    await render(element('hidden'));

    expect(host()).toBe(hostInstance);
    expect(flowLocalizationRegistry.has(id)).toBe(true);
    expect(flowLocalizationRegistry.resolve(ask(id))).toStrictEqual({
      locale: 'pt',
    });
  });

  it('stays registered under StrictMode', async () => {
    await render(
      <React.StrictMode>
        <AdaptyFlowView
          flow={flow}
          params={{
            preferredLocales: [],
            localizationStrategy: { customResolver: () => 'en' },
          }}
        />
      </React.StrictMode>,
    );

    const id = customId();
    expect(typeof id).toBe('string');
    expect(flowLocalizationRegistry.has(id!)).toBe(true);
  });
});

describe('AdaptyFlowView invalid params', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    tree = undefined;
    warn = jest.spyOn(Log, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    if (tree) await act(async () => tree!.unmount());
    warn.mockRestore();
  });

  const hosts = () => tree!.root.findAllByType('AdaptyFlowView' as never);

  const invalid = (localizationStrategy: unknown) =>
    ({
      preferredLocales: [],
      localizationStrategy,
    }) as unknown as AdaptyFlowViewProps['params'];

  const valid: AdaptyFlowViewProps['params'] = { preferredLocales: [] };

  const errorCodes = (onError: jest.Mock) =>
    onError.mock.calls.map(([error]) => (error as AdaptyError).codeName);

  const removedLocaleWarns = () =>
    warn.mock.calls.filter(([, message]) =>
      String(typeof message === 'function' ? message() : message).includes(
        '`locale` was removed',
      ),
    );

  it('renders no host and reports encodingFailed once', async () => {
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );

    expect(hosts()).toHaveLength(0);
    expect(errorCodes(onError)).toStrictEqual(['encodingFailed']);
    expect(
      String((onError.mock.calls[0]![0] as AdaptyError).message),
    ).toContain('localizationStrategy');
  });

  it('does not report again on a re-render with equal params', async () => {
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );
    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('reports once under StrictMode', async () => {
    const onError = jest.fn();
    await render(
      <React.StrictMode>
        <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />
      </React.StrictMode>,
    );

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('valid → invalid → valid: host, one report, host again', async () => {
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={valid} onError={onError} />,
    );
    expect(hosts()).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();

    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );
    expect(hosts()).toHaveLength(0);
    expect(onError).toHaveBeenCalledTimes(1);

    await render(
      <AdaptyFlowView flow={flow} params={valid} onError={onError} />,
    );
    expect(hosts()).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('valid (toJSON → undefined) → invalid → valid: host removed, one report, host back', async () => {
    const validToJson = {
      preferredLocales: [],
      toJSON: () => undefined,
    } as AdaptyFlowViewProps['params'];
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={validToJson} onError={onError} />,
    );
    expect(hosts()).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();

    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );
    expect(hosts()).toHaveLength(0);
    expect(errorCodes(onError)).toStrictEqual(['encodingFailed']);

    await render(
      <AdaptyFlowView flow={flow} params={validToJson} onError={onError} />,
    );
    expect(hosts()).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('reports the same invalid params again after valid ones', async () => {
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );
    await render(
      <AdaptyFlowView flow={flow} params={valid} onError={onError} />,
    );
    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );

    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('reports a different problem again', async () => {
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );
    await render(
      <AdaptyFlowView
        flow={flow}
        params={
          { preferredLocales: 'en' } as unknown as AdaptyFlowViewProps['params']
        }
        onError={onError}
      />,
    );

    expect(errorCodes(onError)).toStrictEqual([
      'encodingFailed',
      'encodingFailed',
    ]);
  });

  it('does not throw during render for a BigInt strategy', async () => {
    const onError = jest.fn();
    await render(
      <AdaptyFlowView
        flow={flow}
        params={invalid(BigInt(1))}
        onError={onError}
      />,
    );

    expect(hosts()).toHaveLength(0);
    expect(errorCodes(onError)).toStrictEqual(['encodingFailed']);
  });

  it('reports once when onError is added after the invalid render', async () => {
    await render(<AdaptyFlowView flow={flow} params={invalid('x')} />);

    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={invalid('x')} onError={onError} />,
    );
    const laterOnError = jest.fn();
    await render(
      <AdaptyFlowView
        flow={flow}
        params={invalid('x')}
        onError={laterOnError}
      />,
    );

    expect(onError).toHaveBeenCalledTimes(1);
    expect(laterOnError).not.toHaveBeenCalled();
  });

  it('does not throw for a cyclic invalid strategy', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={invalid(cyclic)} onError={onError} />,
    );

    expect(hosts()).toHaveLength(0);
    expect(errorCodes(onError)).toStrictEqual(['encodingFailed']);
  });

  it('reports a throwing localizationStrategy getter without throwing', async () => {
    const params = {
      preferredLocales: [],
      get localizationStrategy(): never {
        throw new Error('getter');
      },
    };
    const onError = jest.fn();
    await render(
      <AdaptyFlowView flow={flow} params={params} onError={onError} />,
    );

    expect(hosts()).toHaveLength(0);
    expect(errorCodes(onError)).toStrictEqual(['encodingFailed']);
  });

  it.each<[string, () => unknown]>([
    ['a BigInt', () => BigInt(1)],
    [
      'a cyclic object',
      () => {
        const cyclic: Record<string, unknown> = {};
        cyclic['self'] = cyclic;
        return cyclic;
      },
    ],
  ])('renders with %s as the removed locale', async (_name, locale) => {
    const onError = jest.fn();
    await render(
      <AdaptyFlowView
        flow={flow}
        params={
          {
            preferredLocales: ['en'],
            locale: locale(),
          } as unknown as AdaptyFlowViewProps['params']
        }
        onError={onError}
      />,
    );

    expect(hosts()).toHaveLength(1);
    expect(JSON.parse(hostProps().flowJson)).not.toHaveProperty('locale');
    expect(removedLocaleWarns()).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("switches from 'system' to a custom resolver", async () => {
    await render(
      <AdaptyFlowView
        flow={flow}
        params={{ preferredLocales: [], localizationStrategy: 'system' }}
      />,
    );
    expect(strategy()).toStrictEqual({ resolver: 'system' });

    await render(
      <AdaptyFlowView
        flow={flow}
        params={{
          preferredLocales: [],
          localizationStrategy: { customResolver: () => 'en' },
        }}
      />,
    );
    const id = customId();
    expect(typeof id).toBe('string');
    expect(flowLocalizationRegistry.has(id!)).toBe(true);
  });

  it('warns about a removed locale once per configuration', async () => {
    const withLocale = (preferredLocales: string[]) =>
      ({
        preferredLocales,
        locale: 'en',
      }) as unknown as AdaptyFlowViewProps['params'];

    await render(
      <React.StrictMode>
        <AdaptyFlowView flow={flow} params={withLocale([])} />
      </React.StrictMode>,
    );
    await render(
      <React.StrictMode>
        <AdaptyFlowView flow={flow} params={withLocale([])} />
      </React.StrictMode>,
    );
    expect(removedLocaleWarns()).toHaveLength(1);

    await render(
      <React.StrictMode>
        <AdaptyFlowView flow={flow} params={withLocale(['de'])} />
      </React.StrictMode>,
    );
    expect(removedLocaleWarns()).toHaveLength(2);
  });
});

describe('AdaptyFlowView explicit options against defaults', () => {
  type Wire = {
    preload_products?: boolean;
    enable_safe_area_paddings?: boolean;
  };
  const wire = () => JSON.parse(hostProps().flowJson) as Wire;

  beforeEach(() => {
    tree = undefined;
  });

  afterEach(async () => {
    if (tree) await act(async () => tree!.unmount());
  });

  it('omits enable_safe_area_paddings for an empty android object', async () => {
    await render(
      <AdaptyFlowView
        flow={flow}
        params={{ preferredLocales: [], android: {} }}
      />,
    );

    expect(wire()).not.toHaveProperty('enable_safe_area_paddings');
    expect(wire().preload_products).toBe(true);
  });

  it('omits preload_products for prefetchProducts: undefined', async () => {
    await render(
      <AdaptyFlowView
        flow={flow}
        params={{ preferredLocales: [], prefetchProducts: undefined }}
      />,
    );

    expect(wire()).not.toHaveProperty('preload_products');
    expect(wire().enable_safe_area_paddings).toBe(false);
  });

  it('sends the component defaults when those keys are absent', async () => {
    await render(
      <AdaptyFlowView flow={flow} params={{ preferredLocales: [] }} />,
    );

    expect(wire().preload_products).toBe(true);
    expect(wire().enable_safe_area_paddings).toBe(false);
  });
});
