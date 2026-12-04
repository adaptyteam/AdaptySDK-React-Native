import React, {
  forwardRef,
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ViewProps } from 'react-native';
import {
  getFlowCustomLocalizationResolver,
  hasRemovedFlowLocale,
  readFlowViewParams,
} from '@adapty/core';
import { AdaptyFlow } from '@/types';
import { AdaptyError } from '@/adapty-error';
import { Log } from '@/logger';
import { coderFactory } from '@/coders/factory';
import { shouldEnableMock } from '@/utils';
import {
  AdaptyFlowMessage,
  CreateFlowViewParamsInput,
  FlowEventHandlers,
} from './types';
import { useFlowEventSubscription } from './use-flow-event-subscription';
import { DEFAULT_PARAMS } from './flow-view-controller';
import { AdaptyFlowViewMock } from './AdaptyFlowView.mock';
import { AdaptyFlowViewHost } from './native-components';
import { sendAppMessageRequest } from './send-app-message';
import { useFlowLocalizationResolverId } from './use-flow-localization-resolver';

/**
 * Full default params for the embedded component: the shared
 * {@link DEFAULT_PARAMS} with component-specific overrides applied. Merged
 * once at module load, so the render path only spreads it with the caller's
 * `params`.
 *
 * The embedded component opts out of safe-area paddings by default
 * (the imperative FlowViewController defaults to `true`).
 */
const COMPONENT_DEFAULT_PARAMS: typeof DEFAULT_PARAMS = {
  ...DEFAULT_PARAMS,
  android: {
    enableSafeArea: false,
  },
};

/**
 * Props for the {@link AdaptyFlowView} component.
 * @public
 */
export type AdaptyFlowViewProps = ViewProps & {
  /**
   * Flow (paywall) object to render.
   *
   * @remarks
   * Encoded and serialized to JSON (`flowJson`) before it is handed to the
   * native view. Keep the reference stable across renders (e.g. memoized or
   * held in state) — a new object identity re-runs the coder and
   * `JSON.stringify` on every render.
   */
  flow: AdaptyFlow;
  /**
   * Parameters for the flow view; `preferredLocales` is required (`[]` uses
   * the flow's default localization).
   *
   * @remarks
   * Merged with defaults, then encoded and serialized into `flowJson`
   * alongside `flow`.
   *
   * Invalid params (e.g. a malformed `preferredLocales` or
   * `localizationStrategy` from untyped JS) render nothing and are reported
   * after commit via `onError` with `encodingFailed` (2009), once per invalid
   * configuration. A removed `locale` key is ignored with a warning.
   */
  params: CreateFlowViewParamsInput;
  onCloseButtonPress?: FlowEventHandlers['onCloseButtonPress'];
  onProductSelected?: FlowEventHandlers['onProductSelected'];
  onPurchaseStarted?: FlowEventHandlers['onPurchaseStarted'];
  onPurchaseCompleted?: FlowEventHandlers['onPurchaseCompleted'];
  onPurchaseFailed?: FlowEventHandlers['onPurchaseFailed'];
  onRestoreStarted?: FlowEventHandlers['onRestoreStarted'];
  onAppeared?: FlowEventHandlers['onAppeared'];
  onWebPaymentNavigationFinished?: FlowEventHandlers['onWebPaymentNavigationFinished'];
  onRestoreCompleted?: FlowEventHandlers['onRestoreCompleted'];
  onRestoreFailed?: FlowEventHandlers['onRestoreFailed'];
  /**
   * Called when the flow view reports an error.
   *
   * @remarks
   * Also called when the flow configuration fails to load into the view, with
   * the code and message of the error `createFlowView` would fail with (its
   * `detail` follows the event format); on iOS below 16 with
   * `platformNotSupported` (4001). The view then stays empty and the return
   * value is ignored.
   *
   * Invalid `params` are reported here with `encodingFailed` (2009) after
   * commit, once per invalid configuration; no native view is created. Without
   * this prop the error is not reported; adding it later reports it once.
   */
  onError?: FlowEventHandlers['onError'];
  onLoadingProductsFailed?: FlowEventHandlers['onLoadingProductsFailed'];
  onCustomAction?: FlowEventHandlers['onCustomAction'];
  onUrlPress?: FlowEventHandlers['onUrlPress'];
  onRequestAppReview?: FlowEventHandlers['onRequestAppReview'];
  onAnalytics?: FlowEventHandlers['onAnalytics'];
  onRequestPermission?: FlowEventHandlers['onRequestPermission'];
  onObserverPurchaseInitiated?: FlowEventHandlers['onObserverPurchaseInitiated'];
  onObserverRestoreInitiated?: FlowEventHandlers['onObserverRestoreInitiated'];
};

/**
 * Imperative handle of {@link AdaptyFlowView}.
 * @public
 */
export interface AdaptyFlowViewRef {
  /**
   * Sends a message from the app to the script of this flow (`applicationMsg`).
   *
   * @remarks
   * Addressed to the view configuration of the last committed render, fixed at
   * call time. Send from `onAppeared` or later when the script must handle it:
   * before the native view registered the call rejects.
   *
   * Resolves when native accepted the message, not when the script handled it.
   *
   * @throws {AdaptyError} if native rejects the call (e.g. the native view
   * is not registered yet)
   * @throws {Error} `'View reference not found'` (a plain `Error`, without a
   * bridge call) after the component unmounted
   */
  sendAppMessage(payload: AdaptyFlowMessage): Promise<void>;
}

const NativeAdaptyFlowView = shouldEnableMock()
  ? AdaptyFlowViewMock
  : AdaptyFlowViewHost;

const AdaptyFlowViewComponent = (
  {
    flow,
    params,
    onCloseButtonPress,
    onProductSelected,
    onPurchaseStarted,
    onPurchaseCompleted,
    onPurchaseFailed,
    onRestoreStarted,
    onAppeared,
    onWebPaymentNavigationFinished,
    onRestoreCompleted,
    onRestoreFailed,
    onError,
    onLoadingProductsFailed,
    onCustomAction,
    onUrlPress,
    onRequestAppReview,
    onAnalytics,
    onRequestPermission,
    onObserverPurchaseInitiated,
    onObserverRestoreInitiated,
    ...rest
  }: AdaptyFlowViewProps,
  ref: React.ForwardedRef<AdaptyFlowViewRef>,
) => {
  const reactId = useId();

  // Pure check first, reading each field once: invalid params (e.g. a BigInt)
  // may not survive stringify, a getter may throw on a second read
  const { problem, params: checkedParams } = readFlowViewParams(params);

  // Value-stable key: avoids re-encoding when params is an inline object (wrong usage).
  // Built from the snapshot (supported fields only) and tagged with validity,
  // so valid and invalid params never share a key.
  const paramsKey =
    checkedParams === undefined
      ? `invalid:${problem}`
      : `valid:${JSON.stringify(checkedParams)}`;

  // Stable while a resolver is set, so a new resolver function keeps the view
  const resolverId = useFlowLocalizationResolverId(
    checkedParams &&
      getFlowCustomLocalizationResolver(checkedParams.localizationStrategy),
  );

  const flowJson = useMemo(() => {
    if (checkedParams === undefined) return undefined;
    const encodedFlow = coderFactory.createFlowCoder().encode(flow);
    const paramsWithDefaults = {
      ...COMPONENT_DEFAULT_PARAMS,
      ...checkedParams,
    };
    const encodedParams = coderFactory
      .createUiCreateFlowViewParamsCoder()
      .encode(paramsWithDefaults, { customLocalizationResolverId: resolverId });
    return JSON.stringify({ flow: encodedFlow, ...encodedParams });
    // params is tracked by value via paramsKey (functions are dropped)
  }, [flow, paramsKey, problem, resolverId]);

  const configurationKey = flowJson ?? paramsKey;

  // A new configuration gets a new id: native viewId and host key. Updated
  // during render (not via a ref), so an uncommitted render can't shift seq
  const [configuration, setConfiguration] = useState(() => ({
    key: configurationKey,
    seq: 0,
  }));
  let seq = configuration.seq;
  if (configuration.key !== configurationKey) {
    seq = configuration.seq + 1;
    setConfiguration({ key: configurationKey, seq });
  }
  const viewId = `${flow.id}_${reactId}:${seq}`;

  const committedIdRef = useFlowEventSubscription(
    {
      onCloseButtonPress,
      onProductSelected,
      onPurchaseStarted,
      onPurchaseCompleted,
      onPurchaseFailed,
      onRestoreStarted,
      onAppeared,
      onWebPaymentNavigationFinished,
      onRestoreCompleted,
      onRestoreFailed,
      onError,
      onLoadingProductsFailed,
      onCustomAction,
      onUrlPress,
      onRequestAppReview,
      onAnalytics,
      onRequestPermission,
      onObserverPurchaseInitiated,
      onObserverRestoreInitiated,
    },
    viewId,
  );

  // Stable handle; the target id is read at call time
  useImperativeHandle(
    ref,
    () => ({
      sendAppMessage: payload =>
        sendAppMessageRequest(committedIdRef.current, payload),
    }),
    [],
  );

  // Reported after commit (never from a discarded render), once per configuration
  const errorReportedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (problem === undefined) {
      errorReportedKeyRef.current = null;
      return;
    }
    if (errorReportedKeyRef.current === configurationKey || !onError) return;
    errorReportedKeyRef.current = configurationKey;
    onError(AdaptyError.failedToEncode(problem));
  }, [configurationKey, problem, onError]);

  const removedLocale = problem === undefined && hasRemovedFlowLocale(params);
  const warnedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!removedLocale) {
      warnedKeyRef.current = null;
      return;
    }
    if (warnedKeyRef.current === configurationKey) return;
    warnedKeyRef.current = configurationKey;
    Log.warn(
      'AdaptyFlowView',
      () => '`locale` was removed, use `preferredLocales`',
    );
  }, [configurationKey, removedLocale]);

  if (flowJson === undefined) return null;

  return (
    <NativeAdaptyFlowView
      {...rest}
      key={viewId}
      viewId={viewId}
      flowJson={flowJson}
    />
  );
};

/**
 * React component that renders a native flow view.
 *
 * @remarks
 * Accepts a flow object, view params and optional event handler props.
 * Under the hood, it creates a native view and subscribes to flow events.
 *
 * The view is embedded in your React tree, so its lifecycle is controlled by
 * your app — not by the SDK. Event handlers still run (and their side effects
 * apply), but the boolean they return does NOT dismiss the embedded view: that
 * "close" flag only applies to the imperative view created via
 * {@link createFlowView}. To dismiss the embedded view, stop rendering it
 * (e.g. flip state in `onCloseButtonPress`):
 *
 * ```tsx
 * const [visible, setVisible] = useState(true);
 * const onCloseButtonPress = useCallback(() => {
 *   setVisible(false); // unmount to dismiss; return value is ignored here
 * }, []);
 * return visible ? (
 *   <AdaptyFlowView
 *     flow={flow}
 *     params={{ preferredLocales: [] }}
 *     onCloseButtonPress={onCloseButtonPress}
 *   />
 * ) : null;
 * ```
 *
 * To learn which localization the view was built with, read `view.locale` in
 * `onAppeared`. It is chosen by `params.localizationStrategy` from the flow's
 * localizations for `params.preferredLocales`. The built-in resolver falls back
 * to the flow's default localization when nothing matches or the list is
 * empty; a `customResolver`, if set, is asked first (also with an empty list)
 * and may choose any of the flow's localizations. May be absent:
 *
 * ```tsx
 * <AdaptyFlowView
 *   flow={flow}
 *   params={{ preferredLocales: ['es'] }}
 *   onAppeared={view => setUiLocale(view.locale)}
 * />
 * ```
 *
 * Pass a ref to send messages to the flow script, see {@link AdaptyFlowViewRef}.
 *
 * A change of `flow` or `params` (compared by encoded value) is a new view
 * configuration: the native view is remounted with a new view id.
 * `localizationStrategy.customResolver` is compared by presence only: swapping
 * the function does not recreate the view (the latest committed one is asked
 * when the native view is created); adding or removing it does. The resolver
 * stays registered while a hidden `<Activity>` keeps the native view.
 *
 * @see {@link AdaptyFlowViewProps} for available props
 * @public
 */
export const AdaptyFlowView = memo(forwardRef(AdaptyFlowViewComponent));

AdaptyFlowView.displayName = 'AdaptyFlowView';
