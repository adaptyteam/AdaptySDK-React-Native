import { resetBridge } from '@/bridge';
import { createFlowView } from '@/ui/create-flow-view';
import type { components } from '@/types/api';
import type { AdaptyFlow } from '@/types';
import {
  createNativeModuleMock,
  extractNativeRequest,
  resetNativeModuleMock,
  type MockNativeModule,
} from '../../../shared/native-module-mock.utils';
import {
  ACTIVATE_RESPONSE_SUCCESS,
  GET_FLOW_RESPONSE,
  ADAPTY_UI_CREATE_FLOW_VIEW_RESPONSE,
  ADAPTY_UI_CREATE_FLOW_VIEW_REQUEST_WITH_START_PAYLOAD,
  ADAPTY_UI_PRESENT_FLOW_VIEW_RESPONSE,
  ADAPTY_UI_DISMISS_FLOW_VIEW_RESPONSE,
  ADAPTY_UI_DESTROY_FLOW_VIEW_RESPONSE,
  ADAPTY_UI_SHOW_DIALOG_RESPONSE_PRIMARY,
  ADAPTY_UI_SEND_APP_MESSAGE_RESPONSE,
  ADAPTY_UI_SEND_APP_MESSAGE_RESPONSE_ERROR,
} from '../../../shared/bridge-samples';
import { Adapty } from '@/adapty-handler';
import { cleanupAdapty } from '../../../adapty-handler/setup.utils';

/**
 * Integration tests for FlowViewController methods (Flow UI)
 *
 * Tests verify bridge communication for UI methods:
 * - Request encoding (camelCase → snake_case)
 * - Response parsing (snake_case → camelCase)
 * - Parameter handling (prefetchProducts, loadTimeoutMs, customLayoutId, android.enableSafeArea, iOS styles)
 *
 * Note: Event handling tests are separate in flow/events/
 */
describe('FlowViewController Methods (Bridge Integration)', () => {
  let adapty: Adapty;
  let nativeMock: MockNativeModule;
  let flow: AdaptyFlow;

  beforeEach(async () => {
    resetBridge();
    adapty = new Adapty();

    nativeMock = createNativeModuleMock({
      activate: ACTIVATE_RESPONSE_SUCCESS,
      get_flow: GET_FLOW_RESPONSE,
      adapty_ui_create_flow_view: ADAPTY_UI_CREATE_FLOW_VIEW_RESPONSE,
      adapty_ui_present_flow_view: ADAPTY_UI_PRESENT_FLOW_VIEW_RESPONSE,
      adapty_ui_dismiss_flow_view: ADAPTY_UI_DISMISS_FLOW_VIEW_RESPONSE,
      adapty_ui_destroy_flow_view: ADAPTY_UI_DESTROY_FLOW_VIEW_RESPONSE,
      adapty_ui_show_dialog: ADAPTY_UI_SHOW_DIALOG_RESPONSE_PRIMARY,
      adapty_ui_send_app_message: ADAPTY_UI_SEND_APP_MESSAGE_RESPONSE,
    });

    await adapty.activate('test_api_key', { logLevel: 'error' });
    flow = await adapty.getFlow('test_placement');
    nativeMock.handler.mockClear();
  });

  afterEach(() => {
    cleanupAdapty(adapty);
    resetNativeModuleMock(nativeMock);
    resetBridge();
  });

  describe('createFlowView', () => {
    it('should send AdaptyUICreateFlowView.Request with default parameters', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });

      const request = extractNativeRequest<
        components['requests']['AdaptyUICreateFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.method).toBe('adapty_ui_create_flow_view');
      expect(request.flow).toBeDefined();
      expect(request.flow.flow_id).toBe('flow_test_placement');
      expect(request.flow.variation_id).toBe('variation_123');
      expect(request.flow.variation_name).toBe('Variation A');
      expect(request.preload_products).toBe(true); // default
      expect(request.load_timeout).toBe(5); // 5000ms → 5s
      expect(request.enable_safe_area_paddings).toBe(true); // controller default

      // Verify response parsing
      expect((view as any).id).toBe('mock_flow_view_123');
    });

    it('should encode customLayoutId', async () => {
      await createFlowView(flow, {
        preferredLocales: [],
        customLayoutId: 'tablet_layout',
      });

      const request = extractNativeRequest<
        components['requests']['AdaptyUICreateFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.custom_layout_id).toBe('tablet_layout');
    });

    it('should omit custom_layout_id when customLayoutId is not provided', async () => {
      await createFlowView(flow, { preferredLocales: [] });

      const request = extractNativeRequest<
        components['requests']['AdaptyUICreateFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.custom_layout_id).toBeUndefined();
    });

    it('should encode custom parameters', async () => {
      await createFlowView(flow, {
        preferredLocales: [],
        prefetchProducts: false,
        loadTimeoutMs: 3000,
        android: { enableSafeArea: false },
      });

      const request = extractNativeRequest<
        components['requests']['AdaptyUICreateFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.preload_products).toBe(false);
      expect(request.load_timeout).toBe(3); // 3000ms → 3s
      expect(request.enable_safe_area_paddings).toBe(false); // caller override
    });

    describe('explicit options against defaults', () => {
      const request = () =>
        extractNativeRequest<
          components['requests']['AdaptyUICreateFlowView.Request']
        >({ nativeModule: nativeMock });

      it('should omit enable_safe_area_paddings for an empty android object', async () => {
        await createFlowView(flow, { preferredLocales: [], android: {} });

        expect(request()).not.toHaveProperty('enable_safe_area_paddings');
        expect(request().preload_products).toBe(true);
      });

      it('should omit preload_products for prefetchProducts: undefined', async () => {
        await createFlowView(flow, {
          preferredLocales: [],
          prefetchProducts: undefined,
        });

        expect(request()).not.toHaveProperty('preload_products');
        expect(request().enable_safe_area_paddings).toBe(true);
      });

      it('should send the defaults when those keys are absent', async () => {
        await createFlowView(flow, { preferredLocales: [] });

        expect(request().preload_products).toBe(true);
        expect(request().enable_safe_area_paddings).toBe(true);
      });
    });

    describe('startPayload', () => {
      it('should encode startPayload as start_payload', async () => {
        await createFlowView(flow, {
          preferredLocales: [],
          startPayload: { userName: 'Ann' },
        });

        const request = extractNativeRequest<
          components['requests']['AdaptyUICreateFlowView.Request']
        >({ nativeModule: nativeMock });

        expect(request.start_payload).toStrictEqual(
          ADAPTY_UI_CREATE_FLOW_VIEW_REQUEST_WITH_START_PAYLOAD.start_payload,
        );
      });

      it('should reject an invalid startPayload before any native call', async () => {
        await expect(
          createFlowView(flow, {
            preferredLocales: [],
            startPayload: null as never,
          }),
        ).rejects.toMatchObject({ codeName: 'encodingFailed' });

        expect(nativeMock.handler).not.toHaveBeenCalled();
      });
    });

    it('should send ui_schema back unchanged', async () => {
      await createFlowView(flow, { preferredLocales: [] });

      const request = extractNativeRequest<
        components['requests']['AdaptyUICreateFlowView.Request']
      >({
        nativeModule: nativeMock,
        callIndex: 0,
      });

      expect(request.flow.ui_schema).toStrictEqual({
        layouts: [{ flow_layout_id: 'layout1' }],
        grids: [{ platforms: 'all', h_breakpoints: [320], cells: [0] }],
      });
    });
  });

  describe('present', () => {
    it('should send request with default full_screen presentation style', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      await view.present();

      const request = extractNativeRequest<
        components['requests']['AdaptyUIPresentFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.method).toBe('adapty_ui_present_flow_view');
      expect(request.id).toBe('mock_flow_view_123');
      expect(request.ios_presentation_style).toBe('full_screen');
    });

    it('should encode page_sheet presentation style', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      await view.present({ iosPresentationStyle: 'page_sheet' });

      const request = extractNativeRequest<
        components['requests']['AdaptyUIPresentFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.ios_presentation_style).toBe('page_sheet');
    });
  });

  describe('dismiss', () => {
    it('should send AdaptyUIDismissFlowView.Request', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      await view.dismiss();

      const request = extractNativeRequest<
        components['requests']['AdaptyUIDismissFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.method).toBe('adapty_ui_dismiss_flow_view');
      expect(request.id).toBe('mock_flow_view_123');
      expect(request.destroy).toBe(true);
    });

    it('should encode destroy: false when the view is kept alive', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      await view.dismiss({ destroy: false });

      const request = extractNativeRequest<
        components['requests']['AdaptyUIDismissFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.destroy).toBe(false);
    });
  });

  describe('destroy', () => {
    it('should send AdaptyUIDestroyFlowView.Request', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      await view.destroy();

      const request = extractNativeRequest<
        components['requests']['AdaptyUIDestroyFlowView.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.method).toBe('adapty_ui_destroy_flow_view');
      expect(request.id).toBe('mock_flow_view_123');
    });
  });

  describe('showDialog', () => {
    it('should encode dialog configuration correctly', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      const result = await view.showDialog({
        title: 'Confirm Action',
        content: 'Are you sure?',
        primaryActionTitle: 'Yes',
        secondaryActionTitle: 'No',
      });

      const request = extractNativeRequest<
        components['requests']['AdaptyUIShowDialog.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.method).toBe('adapty_ui_show_dialog');
      expect(request.id).toBe('mock_flow_view_123');
      expect(request.configuration.title).toBe('Confirm Action');
      expect(request.configuration.content).toBe('Are you sure?');
      expect(request.configuration.default_action_title).toBe('Yes');
      expect(request.configuration.secondary_action_title).toBe('No');

      // Verify response parsing
      expect(result).toBe('primary');
    });

    it('should handle dialog with only primary action', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      await view.showDialog({
        title: 'Alert',
        content: 'This is an alert',
        primaryActionTitle: 'OK',
      });

      const request = extractNativeRequest<
        components['requests']['AdaptyUIShowDialog.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.configuration.secondary_action_title).toBeUndefined();
    });
  });

  describe('sendAppMessage', () => {
    it('should encode the request and resolve to undefined', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockClear();

      await expect(view.sendAppMessage({ coins: 10 })).resolves.toBeUndefined();

      const request = extractNativeRequest<
        components['requests']['AdaptyUISendAppMessage.Request']
      >({
        nativeModule: nativeMock,
      });

      expect(request.method).toBe('adapty_ui_send_app_message');
      expect(request.id).toBe('mock_flow_view_123');
      expect(request.payload).toEqual({ coins: 10 });
      expect(request.message_id.length).toBeGreaterThan(0);
    });

    it('should reject when native returns an error', async () => {
      const view = await createFlowView(flow, { preferredLocales: [] });
      nativeMock.handler.mockImplementationOnce(() =>
        Promise.resolve(
          JSON.stringify(ADAPTY_UI_SEND_APP_MESSAGE_RESPONSE_ERROR),
        ),
      );

      await expect(view.sendAppMessage({ coins: 10 })).rejects.toMatchObject({
        adaptyCode: 3001,
      });
    });
  });
});
