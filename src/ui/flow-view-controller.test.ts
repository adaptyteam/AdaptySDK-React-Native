import { FlowViewController } from './flow-view-controller';
import type { AdaptyFlow } from '@/types';
import { $bridge } from '@/bridge';
import { flowLocalizationRegistry } from './flow-localization';
import { Log } from '@/logger';

const mockParamsEncode = jest.fn();

jest.mock('@/bridge', () => {
  const actual = jest.requireActual('@/bridge');
  return {
    ...actual,
    $bridge: {
      request: jest.fn(),
      addEventListener: jest.fn(() => ({ remove: jest.fn() })),
      removeAllEventListeners: jest.fn(),
    },
  };
});

jest.mock('@/coders/factory', () => {
  return {
    coderFactory: {
      createFlowCoder: jest.fn(() => ({
        encode: jest.fn().mockReturnValue({ encoded: true }),
      })),
      createUiCreateFlowViewParamsCoder: jest.fn(() => ({
        encode: mockParamsEncode,
      })),
      createUiDialogConfigCoder: jest.fn(() => ({
        encode: jest.fn().mockReturnValue({ cfg: true }),
      })),
    },
  };
});

jest.mock('./flow-view-emitter', () => {
  return {
    FlowViewEmitter: jest.fn().mockImplementation(() => ({
      addListener: jest.fn(),
      addInternalListener: jest.fn(),
      removeAllListeners: jest.fn(),
    })),
  };
});

describe('FlowViewController', () => {
  const flow: AdaptyFlow = {
    id: 'flow-id',
    name: 'Flow Name',
    placement: {
      id: 'pl-id',
      abTestName: 'pl-ab',
      audienceName: 'all',
      revision: 1,
      audienceVersionId: 'v1',
    },
    variationId: 'var',
    paywalls: [],
    responseCreatedAt: 1704067200000,
  } as any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockParamsEncode.mockReset().mockReturnValue({});
  });

  describe('create', () => {
    it('creates native view and stores id (with defaults applied)', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-1',
      });

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      expect($bridge.request).toHaveBeenCalledWith(
        'adapty_ui_create_flow_view',
        expect.stringContaining('"method":"adapty_ui_create_flow_view"'),
        'AdaptyUiView',
        expect.any(Object),
      );
      expect((view as any).id).toBe('uuid-1');
      expect(view.locale).toBeUndefined();
    });

    it('stores locale reported by the native view', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-1',
        locale: 'es',
      });

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      expect(view.locale).toBe('es');
    });

    it('propagates bridge errors', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock).mockRejectedValue(
        new Error('boom'),
      );

      await expect(
        FlowViewController.create(flow, { preferredLocales: [] }),
      ).rejects.toThrow('boom');
    });
  });

  describe('create with a custom localization resolver', () => {
    const customResolver = jest.fn(() => 'en');
    const params = {
      preferredLocales: [],
      localizationStrategy: { customResolver },
    };

    const resolverIdOf = (): string => {
      const options = mockParamsEncode.mock.calls[0]?.[1] as {
        customLocalizationResolverId?: string;
      };
      return options.customLocalizationResolverId as string;
    };

    it('registers the custom resolver for the duration of the create request', async () => {
      let registeredDuringRequest = false;
      (jest.mocked(($bridge as any).request) as jest.Mock).mockImplementation(
        async () => {
          registeredDuringRequest = flowLocalizationRegistry.has(
            resolverIdOf(),
          );
          return { id: 'uuid-1' };
        },
      );

      await FlowViewController.create(flow, params);

      expect(mockParamsEncode).toHaveBeenCalledWith(expect.anything(), {
        customLocalizationResolverId: expect.any(String),
      });
      expect(registeredDuringRequest).toBe(true);
      expect(flowLocalizationRegistry.has(resolverIdOf())).toBe(false);
    });

    it('unregisters the resolver when the request rejects', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock).mockRejectedValue(
        new Error('boom'),
      );

      await expect(FlowViewController.create(flow, params)).rejects.toThrow(
        'boom',
      );

      expect(flowLocalizationRegistry.has(resolverIdOf())).toBe(false);
    });

    it('unregisters the resolver when encode throws', async () => {
      let resolverId: string | undefined;
      mockParamsEncode.mockImplementation(
        (
          _params: unknown,
          options: { customLocalizationResolverId?: string },
        ) => {
          resolverId = options.customLocalizationResolverId;
          throw new Error('encode failed');
        },
      );

      await expect(FlowViewController.create(flow, params)).rejects.toThrow(
        'encode failed',
      );

      expect(resolverId).toEqual(expect.any(String));
      expect(flowLocalizationRegistry.has(resolverId as string)).toBe(false);
      expect($bridge.request).not.toHaveBeenCalled();
    });

    it('passes no resolver id without a custom resolver', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-1',
      });

      await FlowViewController.create(flow, {
        preferredLocales: [],
        localizationStrategy: 'legacy',
      });

      expect(mockParamsEncode).toHaveBeenCalledWith(expect.anything(), {
        customLocalizationResolverId: undefined,
      });
    });

    it('rejects an invalid strategy object before registering it', async () => {
      const register = jest.spyOn(flowLocalizationRegistry, 'register');

      // The old shape
      await expect(
        FlowViewController.create(flow, {
          preferredLocales: [],
          localizationStrategy: { resolver: 'system', customResolver },
        } as never),
      ).rejects.toMatchObject({ codeName: 'encodingFailed' });

      expect(register).not.toHaveBeenCalled();
      expect(mockParamsEncode).not.toHaveBeenCalled();
      expect($bridge.request).not.toHaveBeenCalled();
      register.mockRestore();
    });

    it('rejects a throwing localizationStrategy getter with encodingFailed', async () => {
      const hostile = {
        preferredLocales: [],
        get localizationStrategy(): never {
          throw new Error('getter');
        },
      };

      await expect(
        FlowViewController.create(flow, hostile),
      ).rejects.toMatchObject({ codeName: 'encodingFailed' });

      expect($bridge.request).not.toHaveBeenCalled();
    });

    it('passes the validated snapshot to the coder', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-1',
      });
      let reads = 0;
      const strategy = { customResolver };
      const counted = {
        preferredLocales: ['en'],
        get localizationStrategy() {
          reads++;
          return strategy;
        },
      };

      await FlowViewController.create(flow, counted);

      expect(reads).toBe(1);
      const encoded = mockParamsEncode.mock.calls[0]?.[0] as Record<
        string,
        unknown
      >;
      expect(
        Object.getOwnPropertyDescriptor(encoded, 'localizationStrategy'),
      ).toMatchObject({ value: { customResolver } });
    });
  });

  describe('create with the removed locale param', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Log, 'warn').mockImplementation(() => undefined);
      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-1',
      });
    });

    afterEach(() => warn.mockRestore());

    const removedLocaleWarns = () =>
      warn.mock.calls.filter(([, message]) =>
        String(typeof message === 'function' ? message() : message).includes(
          '`locale` was removed',
        ),
      );

    it.each([['en'], [null]])('warns once for locale %p', async locale => {
      await FlowViewController.create(flow, {
        preferredLocales: [],
        locale,
      } as never);

      expect(removedLocaleWarns()).toHaveLength(1);
    });

    it('does not warn without locale or with locale undefined', async () => {
      await FlowViewController.create(flow, { preferredLocales: [] });
      await FlowViewController.create(flow, {
        preferredLocales: [],
        locale: undefined,
      } as never);

      expect(removedLocaleWarns()).toHaveLength(0);
    });
  });

  describe('present', () => {
    it('calls bridge with id', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock)
        .mockResolvedValueOnce({ id: 'uuid-2' }) // create
        .mockResolvedValueOnce(undefined); // present

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });
      await expect(view.present()).resolves.toBeUndefined();

      expect($bridge.request).toHaveBeenLastCalledWith(
        'adapty_ui_present_flow_view',
        expect.stringContaining('"id":"uuid-2"'),
        'Void',
        expect.any(Object),
      );
    });

    it('throws if id is null', async () => {
      const viewProto = (FlowViewController as any).prototype;
      const fresh = Object.create(viewProto) as FlowViewController;
      (fresh as any).id = null;

      await expect(fresh.present()).rejects.toThrow('View reference not found');
    });
  });

  describe('dismiss', () => {
    it('calls bridge and clears listeners after dismiss', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock)
        .mockResolvedValueOnce({ id: 'uuid-3' }) // create
        .mockResolvedValueOnce(undefined); // dismiss

      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const removeAllListenersMock = jest.fn();
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener: jest.fn(),
        addInternalListener: jest.fn(),
        removeAllListeners: removeAllListenersMock,
      }));

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });
      view.setEventHandlers({ onCloseButtonPress: () => true });

      await view.dismiss();

      expect($bridge.request).toHaveBeenLastCalledWith(
        'adapty_ui_dismiss_flow_view',
        expect.stringContaining('"destroy":true'),
        'Void',
        expect.any(Object),
      );

      expect(removeAllListenersMock).toHaveBeenCalledTimes(1);
    });

    it('sends destroy:false and keeps listeners when the view is kept alive', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock)
        .mockResolvedValueOnce({ id: 'uuid-3-keep' }) // create
        .mockResolvedValueOnce(undefined); // dismiss

      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const removeAllListenersMock = jest.fn();
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener: jest.fn(),
        addInternalListener: jest.fn(),
        removeAllListeners: removeAllListenersMock,
      }));

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });
      view.setEventHandlers({ onCloseButtonPress: () => true });

      await view.dismiss({ destroy: false });

      expect($bridge.request).toHaveBeenLastCalledWith(
        'adapty_ui_dismiss_flow_view',
        expect.stringContaining('"destroy":false'),
        'Void',
        expect.any(Object),
      );

      expect(removeAllListenersMock).not.toHaveBeenCalled();
    });

    it('throws if id is null', async () => {
      const viewProto = (FlowViewController as any).prototype;
      const fresh = Object.create(viewProto) as FlowViewController;
      (fresh as any).id = null;
      await expect(fresh.dismiss()).rejects.toThrow('View reference not found');
    });
  });

  describe('destroy', () => {
    it('calls bridge and clears listeners', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock)
        .mockResolvedValueOnce({ id: 'uuid-destroy' }) // create
        .mockResolvedValueOnce(undefined); // destroy

      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const removeAllListenersMock = jest.fn();
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener: jest.fn(),
        addInternalListener: jest.fn(),
        removeAllListeners: removeAllListenersMock,
      }));

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });
      view.setEventHandlers({ onCloseButtonPress: () => true });

      await view.destroy();

      expect($bridge.request).toHaveBeenLastCalledWith(
        'adapty_ui_destroy_flow_view',
        expect.stringContaining('"id":"uuid-destroy"'),
        'Void',
        expect.any(Object),
      );

      expect(removeAllListenersMock).toHaveBeenCalledTimes(1);
    });

    it('throws if id is null', async () => {
      const viewProto = (FlowViewController as any).prototype;
      const fresh = Object.create(viewProto) as FlowViewController;
      (fresh as any).id = null;
      await expect(fresh.destroy()).rejects.toThrow('View reference not found');
    });
  });

  describe('setEventHandlers', () => {
    it('registers provided handlers', async () => {
      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const addListener = jest.fn();
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener,
        addInternalListener: jest.fn(),
        removeAllListeners: jest.fn(),
      }));

      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-4',
      });

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      // FlowViewEmitter is created during create() with DEFAULT_FLOW_EVENT_HANDLERS
      expect(FlowViewEmitter).toHaveBeenCalledWith('uuid-4');

      const handler = jest.fn(() => true);
      const unsubscribe = view.setEventHandlers({
        onCloseButtonPress: handler,
      });
      expect(typeof unsubscribe).toBe('function');
      expect(addListener).toHaveBeenCalledWith(
        'onCloseButtonPress',
        handler,
        expect.any(Function),
      );
    });

    it('throws if called before create (no id)', () => {
      const viewProto = (FlowViewController as any).prototype;
      const fresh = Object.create(viewProto) as FlowViewController;
      (fresh as any).id = null;
      expect(() => fresh.setEventHandlers()).toThrow(
        'View reference not found',
      );
    });

    it('reuses same FlowViewEmitter and overrides handlers when called multiple times', async () => {
      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const addListener = jest.fn();
      const removeAllListeners = jest.fn();

      // Mock FlowViewEmitter instance BEFORE create
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener,
        addInternalListener: jest.fn(),
        removeAllListeners,
      }));

      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-5',
      });

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      // FlowViewEmitter created once during create()
      expect(FlowViewEmitter).toHaveBeenCalledTimes(1);
      expect(FlowViewEmitter).toHaveBeenCalledWith('uuid-5');

      // Clear for tracking subsequent calls
      (FlowViewEmitter as unknown as jest.Mock).mockClear();
      addListener.mockClear();

      const firstHandler = jest.fn(() => true);
      view.setEventHandlers({ onCloseButtonPress: firstHandler });

      // Should NOT have created new FlowViewEmitter
      expect(FlowViewEmitter).toHaveBeenCalledTimes(0);

      // Should have called addListener for the first handler
      expect(addListener).toHaveBeenCalledWith(
        'onCloseButtonPress',
        firstHandler,
        expect.any(Function),
      );

      // Clear addListener call count
      addListener.mockClear();

      const secondHandler = jest.fn(() => false);
      view.setEventHandlers({ onCloseButtonPress: secondHandler });

      // Should still NOT have created new FlowViewEmitter
      expect(FlowViewEmitter).toHaveBeenCalledTimes(0);

      // Should have called addListener for the second handler
      expect(addListener).toHaveBeenCalledWith(
        'onCloseButtonPress',
        secondHandler,
        expect.any(Function),
      );
    });

    it('replaces handler when same event is registered multiple times', async () => {
      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const handlers = new Map();
      const addListener = jest.fn((event, callback) => {
        // Simulate FlowViewEmitter behavior: replace existing handler
        handlers.set(event, callback);
      });
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener,
        addInternalListener: jest.fn(),
        removeAllListeners: jest.fn(),
      }));

      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-7',
      });

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      // Clear handlers set during create
      handlers.clear();
      addListener.mockClear();

      const firstHandler = jest.fn(() => true);
      view.setEventHandlers({ onCloseButtonPress: firstHandler });

      const secondHandler = jest.fn(() => false);
      view.setEventHandlers({ onCloseButtonPress: secondHandler });

      const thirdHandler = jest.fn(() => true);
      view.setEventHandlers({ onCloseButtonPress: thirdHandler });

      // All three handlers should have been registered
      expect(addListener).toHaveBeenCalledTimes(3);

      // But only the last one should remain in the handlers map
      expect(handlers.get('onCloseButtonPress')).toBe(thirdHandler);
      expect(handlers.get('onCloseButtonPress')).not.toBe(firstHandler);
      expect(handlers.get('onCloseButtonPress')).not.toBe(secondHandler);

      // If we simulate calling the handler, only the third one should be called
      const currentHandler = handlers.get('onCloseButtonPress');
      currentHandler();

      expect(thirdHandler).toHaveBeenCalledTimes(1);
      expect(secondHandler).not.toHaveBeenCalled();
      expect(firstHandler).not.toHaveBeenCalled();
    });

    it('preserves default handlers when setting custom handlers for different events', async () => {
      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const handlers = new Map();
      const addListener = jest.fn((event, callback) => {
        // Simulate FlowViewEmitter behavior: store handlers in a map
        handlers.set(event, callback);
      });
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener,
        addInternalListener: jest.fn(),
        removeAllListeners: jest.fn(),
      }));

      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-8',
      });

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      // After create, default handlers should be registered
      // (onCloseButtonPress, onAndroidSystemBack, onRestoreCompleted, onError, onPurchaseCompleted, onUrlPress)
      expect(handlers.has('onCloseButtonPress')).toBe(true);
      expect(handlers.has('onAndroidSystemBack')).toBe(true);
      expect(handlers.has('onRestoreCompleted')).toBe(true);
      expect(handlers.has('onError')).toBe(true);
      expect(handlers.has('onPurchaseCompleted')).toBe(true);
      expect(handlers.has('onUrlPress')).toBe(true);

      const defaultOnAndroidSystemBack = handlers.get('onAndroidSystemBack');
      const defaultOnRestoreCompleted = handlers.get('onRestoreCompleted');
      const defaultOnError = handlers.get('onError');
      const defaultOnUrlPress = handlers.get('onUrlPress');

      // Now override only onCloseButtonPress
      const customCloseHandler = jest.fn(() => false);
      view.setEventHandlers({ onCloseButtonPress: customCloseHandler });

      // onCloseButtonPress should be replaced
      expect(handlers.get('onCloseButtonPress')).toBe(customCloseHandler);

      // But other default handlers should remain unchanged
      expect(handlers.get('onAndroidSystemBack')).toBe(
        defaultOnAndroidSystemBack,
      );
      expect(handlers.get('onRestoreCompleted')).toBe(
        defaultOnRestoreCompleted,
      );
      expect(handlers.get('onError')).toBe(defaultOnError);
      expect(handlers.get('onUrlPress')).toBe(defaultOnUrlPress);
      expect(handlers.has('onPurchaseCompleted')).toBe(true);
    });

    it('registers only provided handlers without merging defaults', async () => {
      const { FlowViewEmitter } = jest.requireMock('./flow-view-emitter');
      const addListener = jest.fn();
      (FlowViewEmitter as unknown as jest.Mock).mockImplementation(() => ({
        addListener,
        addInternalListener: jest.fn(),
        removeAllListeners: jest.fn(),
      }));

      (jest.mocked(($bridge as any).request) as jest.Mock).mockResolvedValue({
        id: 'uuid-6',
      });

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      // Clear mock call count from default handlers registration during create
      addListener.mockClear();

      const customHandler = jest.fn(() => false);
      view.setEventHandlers({
        onCloseButtonPress: customHandler,
      });

      // Should only call addListener for the provided handler
      expect(addListener).toHaveBeenCalledWith(
        'onCloseButtonPress',
        customHandler,
        expect.any(Function),
      );

      // Should NOT call addListener for default handlers (they were set during create)
      expect(addListener).toHaveBeenCalledTimes(1);
    });
  });

  describe('showDialog', () => {
    it('encodes config and returns action', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock)
        .mockResolvedValueOnce({ id: 'uuid-5' }) // create
        .mockResolvedValueOnce('primary'); // showDialog result

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      const result = await view.showDialog({
        primaryActionTitle: 'OK',
        content: 'Hi',
      });
      expect(result).toBe('primary');

      expect($bridge.request).toHaveBeenLastCalledWith(
        'adapty_ui_show_dialog',
        expect.stringContaining('"id":"uuid-5"'),
        'Void',
        expect.any(Object),
      );
    });

    it('throws if id is null', async () => {
      const viewProto = (FlowViewController as any).prototype;
      const fresh = Object.create(viewProto) as FlowViewController;
      (fresh as any).id = null;
      await expect(
        fresh.showDialog({ primaryActionTitle: 'OK' } as any),
      ).rejects.toThrow('View reference not found');
    });
  });

  describe('sendAppMessage', () => {
    const lastBody = () => {
      const calls = jest.mocked(($bridge as any).request).mock.calls;
      return JSON.parse(calls[calls.length - 1][1]);
    };

    it('sends payload with a generated message id', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock)
        .mockResolvedValueOnce({ id: 'uuid-6' }) // create
        .mockResolvedValueOnce(true); // raw Void success from the bridge

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      await expect(view.sendAppMessage({ coins: 10 })).resolves.toBeUndefined();
      expect($bridge.request).toHaveBeenLastCalledWith(
        'adapty_ui_send_app_message',
        expect.any(String),
        'Void',
        expect.any(Object),
      );
      const body = lastBody();
      expect(body.id).toBe('uuid-6');
      expect(body.payload).toEqual({ coins: 10 });
      expect(typeof body.message_id).toBe('string');
      expect(body.message_id.length).toBeGreaterThan(0);
    });

    it('generates a new message id per call', async () => {
      (jest.mocked(($bridge as any).request) as jest.Mock)
        .mockResolvedValueOnce({ id: 'uuid-7' }) // create
        .mockResolvedValue(true);

      const view = await FlowViewController.create(flow, {
        preferredLocales: [],
      });

      await view.sendAppMessage({ step: 1 });
      const first = lastBody().message_id;
      await view.sendAppMessage({ step: 2 });
      const second = lastBody().message_id;

      expect(first).not.toBe(second);
    });

    it('throws if id is null', async () => {
      const viewProto = (FlowViewController as any).prototype;
      const fresh = Object.create(viewProto) as FlowViewController;
      (fresh as any).id = null;
      await expect(fresh.sendAppMessage({ coins: 10 })).rejects.toThrow(
        'View reference not found',
      );
    });
  });
});
