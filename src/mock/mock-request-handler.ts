import { EventSubscription } from 'react-native';
import { LogContext } from '@/logger';
import type { AdaptyType } from '@/coders/parse';
import { parseCommonEvent } from '@/coders/parse';
import { parseFlowEvent } from '@/coders/parse-flow';
import { parseOnboardingEvent } from '@/coders/parse-onboarding';
import { MockStore } from './mock-store';
import type { AdaptyMockConfig } from './types';
import { createMockPurchaseResult } from './mock-data';
import { generateId } from '@/utils';
import { coderFactory } from '@/coders/factory';

type EventCallback = (...args: any[]) => void | Promise<void>;

/**
 * Simple event emitter for mock events
 */
class SimpleEventEmitter {
  private listeners: Map<string, Set<EventCallback>> = new Map();

  addListener(event: string, callback: EventCallback): EventSubscription {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback);

    return {
      remove: () => {
        this.listeners.get(event)?.delete(callback);
      },
    } as EventSubscription;
  }

  emit(event: string, ...args: any[]): void {
    const callbacks = this.listeners.get(event);
    if (callbacks) {
      // React Native's real EventEmitter snapshots registrations before iterating,
      // so a handler that mutates the listener set mid-emit cannot affect the
      // current dispatch. Snapshot here too, or mock mode diverges from a device.
      Array.from(callbacks).forEach(callback => {
        try {
          callback(...args);
        } catch (error) {
          const ctx = new LogContext();
          const log = ctx.event({ methodName: `mock/${event}` });
          log.failed(() => ({ error }));
        }
      });
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}

/**
 * Mock implementation of NativeRequestHandler
 * Returns mock data instead of calling native modules
 */
export class MockRequestHandler<Method extends string, Params extends string> {
  private store: MockStore;
  private emitter: SimpleEventEmitter;
  private listeners: Set<EventSubscription>;

  constructor(config: AdaptyMockConfig = {}) {
    this.store = new MockStore(config);
    this.emitter = new SimpleEventEmitter();
    this.listeners = new Set();
  }

  /**
   * Provides access to internal emitter for testing purposes only
   * @internal
   */
  get testEmitter() {
    return this.emitter;
  }

  /**
   * Mock request handler that returns appropriate mock data
   *
   * @param method - The SDK method name (e.g., 'make_purchase', 'get_paywall_products')
   * @param params - JSON string containing request parameters in cross_platform.yaml format
   * @param _resultType - Expected result type (not used in mock)
   * @param ctx - Log context for debugging
   *
   * @remarks
   * The `params` argument contains JSON-stringified data that follows the request format
   * defined in `cross_platform.yaml`. For example, for 'make_purchase' method, it contains
   * `MakePurchase.Request` structure with `product` field in `AdaptyPaywallProduct.Request`
   * format (snake_case, minimal field set).
   *
   * @returns Promise resolving to mock data in the expected format
   */
  async request<T>(
    method: Method,
    params: Params,
    _resultType: AdaptyType,
    ctx?: LogContext,
  ): Promise<T> {
    const log = ctx?.bridge({ methodName: `mock/${method}` });
    log?.start(() => ({ method, params }));

    try {
      let result: any;
      // Parse params from cross_platform.yaml format (e.g., MakePurchase.Request, GetPaywallProducts.Request)
      // All fields are in snake_case as defined in the cross-platform specification
      const parsedParams = JSON.parse(params as string);

      switch (method) {
        case 'activate':
          this.store.setActivated(true);
          result = undefined; // void
          break;

        case 'is_activated':
          result = this.store.getIsActivated();
          break;

        case 'get_profile':
          result = this.store.getProfile();
          break;

        case 'get_flow':
        case 'get_flow_for_default_audience':
          const flowPlacementId = parsedParams.placement_id;
          result = this.store.getFlow(flowPlacementId);
          break;

        case 'get_paywall_products':
          const flow = parsedParams.flow;
          const placementId: string =
            flow?.placement?.developer_id || 'default';
          const variationId: string = flow?.variation_id || 'mock_variation_id';
          result = this.store.getPaywallProducts(placementId, variationId);
          break;

        case 'get_onboarding':
        case 'get_onboarding_for_default_audience':
          const onboardingPlacementId = parsedParams.placement_id;
          result = this.store.getOnboarding(onboardingPlacementId);
          break;

        case 'make_promoted_purchase':
        // A promoted product carries no access_level_id, so this reads as
        // undefined and MockStore.makePurchase falls back to its configured
        // premium level. Everything else — the purchase result and the
        // did_load_latest_profile emit — is identical.
        case 'make_purchase':
          // Extract accessLevelId from Request format (snake_case)
          const productAccessLevelId = parsedParams.product.access_level_id;
          const updatedProfile = this.store.makePurchase(productAccessLevelId);
          result = createMockPurchaseResult(updatedProfile);

          // Emit profile update event
          // Event format must match cross_platform.yaml: { profile: <encoded_profile> }
          setTimeout(() => {
            const profileCoder = coderFactory.createProfileCoder();
            const encodedProfile = profileCoder.encode(updatedProfile);
            this.emitter.emit(
              'did_load_latest_profile',
              JSON.stringify({ profile: encodedProfile }),
            );
          }, 50);
          break;

        case 'restore_purchases':
          result = this.store.getProfile();
          break;

        case 'identify':
          const customerUserId = parsedParams.customer_user_id;
          this.store.identify(customerUserId);
          result = undefined; // void
          break;

        case 'logout':
          this.store.logout();
          result = undefined; // void
          break;

        case 'update_profile':
          const profileParamsCoder =
            coderFactory.createProfileParametersCoder();
          const profileParams = profileParamsCoder.decode(parsedParams.params);
          this.store.updateProfile(profileParams);
          result = undefined; // void
          break;

        case 'preload_flows':
        case 'preload_flows_for_default_audience':
        case 'log_show_flow':
        case 'set_log_level':
        case 'update_external_attribution_data':
        case 'set_fallback':
        case 'set_integration_identifiers':
        case 'report_transaction':
        case 'present_code_redemption_sheet':
        case 'update_collecting_refund_data_consent':
        case 'update_refund_preference':
        case 'show_store_messages':
        case 'open_web_paywall':
          // These methods don't return anything meaningful in mock mode
          result = undefined; // void
          break;

        case 'get_pending_store_message_types':
          result = []; // the mock never queues store messages
          break;

        case 'get_server_refund_saver_settings':
          result = {
            appDefaultCollectingRefundDataConsent: false,
            refundPreference: 'no_preference',
          }; // the mock server never stores refund settings
          break;

        case 'create_web_paywall_url':
          result = 'https://mock-web-paywall-url.adapty.io';
          break;

        case 'get_current_installation_status':
          result = {
            status: 'determined',
            details: {
              installTime: new Date(),
              appLaunchCount: 1,
            },
          };
          break;

        // UI methods
        case 'adapty_ui_create_flow_view':
          result = { id: `mock-flow-${generateId()}` };
          break;
        case 'adapty_ui_create_onboarding_view':
          result = { id: `mock-onboarding-${generateId()}` };
          break;
        case 'adapty_ui_present_flow_view':
        case 'adapty_ui_present_onboarding_view':
        case 'adapty_ui_dismiss_flow_view':
        case 'adapty_ui_destroy_flow_view':
        case 'adapty_ui_dismiss_onboarding_view':
          result = undefined; // void
          break;
        case 'adapty_ui_show_dialog':
          result = 'primary';
          break;
        case 'flow_view_did_answer_permission':
        case 'flow_view_did_answer_localization':
          result = undefined; // void
          break;

        default:
          result = undefined;
      }

      log?.success(() => ({ result }));
      return result as T;
    } catch (error) {
      log?.success(() => ({ error }));
      throw error;
    }
  }

  /**
   * Add event listener for mock events
   */
  addRawEventListener<
    Event extends string,
    Cb extends (event: any) => void | Promise<void>,
  >(event: Event, cb: Cb): EventSubscription {
    const subscription = this.emitter.addListener(event, cb);
    this.listeners.add(subscription);
    return subscription;
  }

  /**
   * Add typed event listener
   */
  addEventListener<Event extends string, CallbackData>(
    event: Event,
    cb: (this: { rawValue: any }, data: CallbackData) => void | Promise<void>,
  ): EventSubscription {
    const consumeNativeCallback = (...data: string[]) => {
      const ctx = new LogContext();

      const log = ctx.event({ methodName: `mock/${event}` });
      log.start(() => ({ args: data }));

      let rawValue = null;

      const args = data.map(arg => {
        try {
          const commonEvent = parseCommonEvent(event, arg, ctx);
          if (commonEvent) return commonEvent;

          try {
            rawValue = JSON.parse(arg);
          } catch {}

          const onboardingEvent = parseOnboardingEvent(arg, ctx);
          if (onboardingEvent) {
            return onboardingEvent;
          }

          const flowEvent = parseFlowEvent(arg, ctx);
          return flowEvent;
        } catch (error) {
          log.failed(() => ({ error }));

          throw error;
        }
      });

      cb.apply({ rawValue }, args as any);
    };

    const subscription = this.emitter.addListener(event, consumeNativeCallback);
    this.listeners.add(subscription);
    return subscription;
  }

  /**
   * Remove all event listeners
   */
  removeAllEventListeners(keep: readonly EventSubscription[] = []): void {
    [...this.listeners]
      .filter(listener => !keep.includes(listener))
      .forEach(listener => {
        listener.remove();
        this.listeners.delete(listener);
      });
    // Full teardown also drops untracked listeners
    if (keep.length === 0) {
      this.emitter.removeAllListeners();
    }
  }
}
