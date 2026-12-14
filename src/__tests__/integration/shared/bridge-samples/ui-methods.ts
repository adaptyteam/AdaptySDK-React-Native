/**
 * Bridge samples for Adapty UI methods
 *
 * Covers FlowViewController and OnboardingViewController methods for bridge communication testing.
 * Event samples are separate in events.ts
 */

import type { components } from '@/types/api';

// Flow UI Methods

/**
 * AdaptyUICreateFlowView.Request with default parameters
 */
export const ADAPTY_UI_CREATE_FLOW_VIEW_REQUEST: components['requests']['AdaptyUICreateFlowView.Request'] =
  {
    method: 'adapty_ui_create_flow_view',
    flow: {
      placement: {
        developer_id: 'test_placement',
        ab_test_name: 'test_ab',
        audience_name: 'all_users',
        revision: 1,
        placement_audience_version_id: 'v1',
      },
      flow_id: 'flow_test_placement',
      flow_name: 'test_placement',
      variation_id: 'variation_123',
      variations: [
        {
          placement: {
            developer_id: 'test_placement',
            ab_test_name: 'test_ab',
            audience_name: 'all_users',
            revision: 1,
            placement_audience_version_id: 'v1',
          },
          paywall_id: 'paywall_test_placement',
          paywall_name: 'test_placement',
          variation_id: 'variation_123',
          products: [],
        },
      ],
      response_created_at: -1,
    },
    preload_products: true,
    load_timeout: 5,
    enable_safe_area_paddings: true,
    preferred_locales: [],
    localization_strategy: { resolver: 'auto' },
  };

/**
 * AdaptyUICreateFlowView.Request with a start payload
 */
export const ADAPTY_UI_CREATE_FLOW_VIEW_REQUEST_WITH_START_PAYLOAD: components['requests']['AdaptyUICreateFlowView.Request'] =
  {
    ...ADAPTY_UI_CREATE_FLOW_VIEW_REQUEST,
    start_payload: { userName: 'Ann' },
  };

/**
 * AdaptyUICreateFlowView.Response
 */
export const ADAPTY_UI_CREATE_FLOW_VIEW_RESPONSE: components['requests']['AdaptyUICreateFlowView.Response'] =
  {
    success: {
      id: 'mock_flow_view_123',
      placement_id: 'test_placement',
      variation_id: 'variation_123',
    },
  };

/**
 * AdaptyUIPresentFlowView.Request with full_screen style
 */
export const ADAPTY_UI_PRESENT_FLOW_VIEW_REQUEST_FULL_SCREEN: components['requests']['AdaptyUIPresentFlowView.Request'] =
  {
    method: 'adapty_ui_present_flow_view',
    id: 'mock_flow_view_123',
    ios_presentation_style: 'full_screen',
  };

/**
 * AdaptyUIPresentFlowView.Request with page_sheet style
 */
export const ADAPTY_UI_PRESENT_FLOW_VIEW_REQUEST_PAGE_SHEET: components['requests']['AdaptyUIPresentFlowView.Request'] =
  {
    method: 'adapty_ui_present_flow_view',
    id: 'mock_flow_view_123',
    ios_presentation_style: 'page_sheet',
  };

/**
 * AdaptyUIPresentFlowView.Response
 */
export const ADAPTY_UI_PRESENT_FLOW_VIEW_RESPONSE: components['requests']['AdaptyUIPresentFlowView.Response'] =
  {
    success: true,
  };

/**
 * AdaptyUIDismissFlowView.Request
 */
export const ADAPTY_UI_DISMISS_FLOW_VIEW_REQUEST: components['requests']['AdaptyUIDismissFlowView.Request'] =
  {
    method: 'adapty_ui_dismiss_flow_view',
    id: 'mock_flow_view_123',
    destroy: false,
  };

/**
 * AdaptyUIDismissFlowView.Response
 */
export const ADAPTY_UI_DISMISS_FLOW_VIEW_RESPONSE: components['requests']['AdaptyUIDismissFlowView.Response'] =
  {
    success: true,
  };

/**
 * AdaptyUIDestroyFlowView.Request
 */
export const ADAPTY_UI_DESTROY_FLOW_VIEW_REQUEST: components['requests']['AdaptyUIDestroyFlowView.Request'] =
  {
    method: 'adapty_ui_destroy_flow_view',
    id: 'mock_flow_view_123',
  };

/**
 * AdaptyUIDestroyFlowView.Response
 */
export const ADAPTY_UI_DESTROY_FLOW_VIEW_RESPONSE: components['requests']['AdaptyUIDestroyFlowView.Response'] =
  {
    success: true,
  };

/**
 * AdaptyUIShowDialog.Request
 */
export const ADAPTY_UI_SHOW_DIALOG_REQUEST: components['requests']['AdaptyUIShowDialog.Request'] =
  {
    method: 'adapty_ui_show_dialog',
    id: 'mock_flow_view_123',
    configuration: {
      title: 'Confirm Action',
      content: 'Are you sure?',
      default_action_title: 'Yes',
      secondary_action_title: 'No',
    },
  };

/**
 * AdaptyUIShowDialog.Response - primary action
 */
export const ADAPTY_UI_SHOW_DIALOG_RESPONSE_PRIMARY: components['requests']['AdaptyUIShowDialog.Response'] =
  {
    success: 'primary',
  };

/**
 * AdaptyUIShowDialog.Response - secondary action
 */
export const ADAPTY_UI_SHOW_DIALOG_RESPONSE_SECONDARY: components['requests']['AdaptyUIShowDialog.Response'] =
  {
    success: 'secondary',
  };

/**
 * AdaptyUISendAppMessage.Request
 */
export const ADAPTY_UI_SEND_APP_MESSAGE_REQUEST: components['requests']['AdaptyUISendAppMessage.Request'] =
  {
    method: 'adapty_ui_send_app_message',
    id: 'mock_flow_view_123',
    message_id: 'msg_1',
    payload: { coins: 10 },
  };

/**
 * AdaptyUISendAppMessage.Response
 */
export const ADAPTY_UI_SEND_APP_MESSAGE_RESPONSE: components['requests']['AdaptyUISendAppMessage.Response'] =
  {
    success: true,
  };

/**
 * AdaptyUISendAppMessage.Response - native view is gone (iOS maps viewNotFound to wrongParam)
 */
export const ADAPTY_UI_SEND_APP_MESSAGE_RESPONSE_ERROR: components['requests']['AdaptyUISendAppMessage.Response'] =
  {
    error: {
      adapty_code: 3001,
      message: 'AdaptyUIError.viewNotFound(mock_flow_view_123)',
    },
  };

// Onboarding UI Methods

/**
 * AdaptyUICreateOnboardingView.Request
 */
export const ADAPTY_UI_CREATE_ONBOARDING_VIEW_REQUEST: components['requests']['AdaptyUICreateOnboardingView.Request'] =
  {
    method: 'adapty_ui_create_onboarding_view',
    onboarding: {
      placement: {
        developer_id: 'test_onboarding_placement',
        ab_test_name: 'onboarding_test',
        audience_name: 'all_users',
        revision: 1,
        placement_audience_version_id: 'v1',
      },
      onboarding_id: 'onboarding_123',
      onboarding_name: 'test_onboarding',
      variation_id: 'onboarding_variation_456',
      response_created_at: -1,
      request_locale: 'en',
      onboarding_builder: {
        config_url: 'https://example.com/onboarding-config',
      },
    },
    external_urls_presentation: 'browser_in_app',
  };

/**
 * AdaptyUICreateOnboardingView.Response
 */
export const ADAPTY_UI_CREATE_ONBOARDING_VIEW_RESPONSE: components['requests']['AdaptyUICreateOnboardingView.Response'] =
  {
    success: {
      id: 'mock_onboarding_view_789',
      placement_id: 'test_onboarding_placement',
      variation_id: 'onboarding_variation_456',
    },
  };

/**
 * AdaptyUIPresentOnboardingView.Request
 */
export const ADAPTY_UI_PRESENT_ONBOARDING_VIEW_REQUEST: components['requests']['AdaptyUIPresentOnboardingView.Request'] =
  {
    method: 'adapty_ui_present_onboarding_view',
    id: 'mock_onboarding_view_789',
    ios_presentation_style: 'page_sheet',
  };

/**
 * AdaptyUIPresentOnboardingView.Response
 */
export const ADAPTY_UI_PRESENT_ONBOARDING_VIEW_RESPONSE: components['requests']['AdaptyUIPresentOnboardingView.Response'] =
  {
    success: true,
  };

/**
 * AdaptyUIDismissOnboardingView.Request
 */
export const ADAPTY_UI_DISMISS_ONBOARDING_VIEW_REQUEST: components['requests']['AdaptyUIDismissOnboardingView.Request'] =
  {
    method: 'adapty_ui_dismiss_onboarding_view',
    id: 'mock_onboarding_view_789',
    destroy: false,
  };

/**
 * AdaptyUIDismissOnboardingView.Response
 */
export const ADAPTY_UI_DISMISS_ONBOARDING_VIEW_RESPONSE: components['requests']['AdaptyUIDismissOnboardingView.Response'] =
  {
    success: true,
  };

/**
 * AdaptyUIOpenUrl successful response
 */
export const ADAPTY_UI_OPEN_URL_RESPONSE_SUCCESS: components['requests']['AdaptyUIOpenUrl.Response'] =
  {
    success: true,
  };

/**
 * AdaptyUIRequestAppReview successful response
 */
export const ADAPTY_UI_REQUEST_APP_REVIEW_RESPONSE_SUCCESS: components['requests']['AdaptyUIRequestAppReview.Response'] =
  {
    success: true,
  };

/**
 * FlowViewDidAnswerLocalization.Request — custom resolver answered 'pt'
 */
export const FLOW_VIEW_DID_ANSWER_LOCALIZATION_REQUEST: components['requests']['FlowViewDidAnswerLocalization.Request'] =
  {
    method: 'flow_view_did_answer_localization',
    event_id: 'evt-1',
    result: 'pt',
  };

/**
 * FlowViewDidAnswerLocalization successful response
 */
export const FLOW_VIEW_DID_ANSWER_LOCALIZATION_RESPONSE_SUCCESS: components['requests']['FlowViewDidAnswerLocalization.Response'] =
  {
    success: true,
  };
