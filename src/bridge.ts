import { EmitterSubscription, TurboModuleRegistry } from 'react-native';
import { NativeRequestHandler } from '@/native-request-handler';
import { MockRequestHandler } from '@/mock';
import type { AdaptyMockConfig } from '@/mock/types';
import type { MethodName } from '@/types/bridge';
import type { Spec } from '@/specs/NativeRNAdapty';
import type {
  FlowEventIdType,
  OnboardingEventIdType,
  GlobalEventIdType,
} from '@adapty/core';

/**
 * Name of the native module, resolved via TurboModuleRegistry
 * (falls back to the legacy NativeModules registry on the old architecture)
 *
 * Must be the same as:
 * - the moduleName in src/specs/NativeRNAdapty.ts
 * - iOS: the RNAdapty ObjC class name
 * - Android: AdaptyReactModule.kt (getName)
 */
export const MODULE_NAME = 'RNAdapty';

/**
 * Every native event id the bridge can be subscribed to: the SDK's global
 * events plus the per-view flow and onboarding events.
 *
 * Constrains the subscribe helpers below, which previously took
 * `Event extends string`. That accepted any string, so a mistyped or renamed
 * wire id compiled clean and the event simply never arrived - there is no
 * runtime error for subscribing to an id native never emits. All three unions
 * come from `@adapty/core`, which derives them from `cross_platform.yaml`.
 */
export type NativeEventId =
  | GlobalEventIdType
  | FlowEventIdType
  | OnboardingEventIdType;

/**
 * Internal bridge handler - can be either Native or Mock depending on configuration
 */
let _bridge:
  | NativeRequestHandler<MethodName, string>
  | MockRequestHandler<MethodName, string>
  | null = null;

/**
 * Initialize bridge with either native or mock handler
 * @param enableMock - Whether to use mock mode
 * @param mockConfig - Configuration for mock mode
 */
export function initBridge(
  enableMock: boolean = false,
  mockConfig?: AdaptyMockConfig,
): void {
  if (enableMock) {
    _bridge = new MockRequestHandler<MethodName, string>(mockConfig);
  } else {
    // react-native-web exports no TurboModuleRegistry
    _bridge = new NativeRequestHandler<MethodName, string>(
      TurboModuleRegistry?.get<Spec>(MODULE_NAME),
    );
  }
}

/**
 * Check if bridge has been initialized
 * @returns true if bridge is initialized, false otherwise
 */
export function isBridgeInitialized(): boolean {
  return _bridge !== null;
}

/**
 * Reset bridge to null (for testing purposes only)
 * @internal
 */
export function resetBridge(): void {
  if (_bridge) {
    _bridge.removeAllEventListeners();
  }
  _bridge = null;
}

/**
 * Bridge handler - automatically initializes with native handler if not yet initialized
 * For mock mode, call initBridge(true) in activate() before using
 */
export const $bridge = {
  get request() {
    if (!_bridge) initBridge(false);
    return _bridge!.request.bind(_bridge);
  },
  addEventListener<Event extends NativeEventId, CallbackData>(
    event: Event,
    cb: (this: { rawValue: any }, data: CallbackData) => void | Promise<void>,
  ): EmitterSubscription {
    if (!_bridge) initBridge(false);
    return _bridge!.addEventListener(event, cb);
  },
  addRawEventListener<
    Event extends string,
    Cb extends (event: any) => void | Promise<void>,
  >(event: Event, cb: Cb): EmitterSubscription {
    if (!_bridge) initBridge(false);
    return _bridge!.addRawEventListener(event, cb);
  },
  removeAllEventListeners(keep?: readonly EmitterSubscription[]): void {
    if (!_bridge) initBridge(false);
    return _bridge!.removeAllEventListeners(keep);
  },
  /**
   * Provides access to internal bridge for testing purposes only
   * @internal
   */
  get testBridge() {
    return _bridge;
  },
};
