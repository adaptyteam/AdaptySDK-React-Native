import React, {
  forwardRef,
  memo,
  useId,
  useImperativeHandle,
  useMemo,
  useState,
} from 'react';
import { View, ViewProps, type ViewStyle } from 'react-native';
import { getFlowCustomLocalizationResolver } from '@adapty/core';
import { AdaptyFlow } from '@/types';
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
import {
  AdaptyCustomElements,
  CustomElementSlots,
  useFlowViewSession,
} from './custom-elements';
import {
  CustomElementSlotsV1,
  customElementsProtocol,
  useSlotSubscription,
} from './custom-elements-v1';
import { sendAppMessageRequest } from './send-app-message';
import { useFlowLocalizationResolverId } from './use-flow-localization-resolver';

// Appended after the user style of a host with RN custom elements, so slots
// start at its left edge
const ORIGIN_BOUNDARY: ViewStyle = { direction: 'ltr' };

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
   * held in state): a new object identity re-runs the coder and
   * `JSON.stringify`, though an equal result does not remount the view.
   */
  flow: AdaptyFlow;
  /**
   * Parameters for the flow view; `preferredLocales` is required (`[]` uses
   * the flow's default localization).
   *
   * @remarks
   * Compared by value (functions excluded), so an inline object literal is
   * fine. Merged with defaults, then encoded and serialized into `flowJson`
   * alongside `flow`; a change of the result (e.g. another `preferredLocales`
   * list) remounts the native view and restarts the flow. Swapping the
   * `customResolver` function does not.
   *
   * Encoding during render throws `encodingFailed` (2009) for invalid
   * `preferredLocales` or `localizationStrategy`, or if a supplied `startPayload`
   * is `null`, an array, or a non-object. Supply a JSON-serializable plain
   * object for `startPayload`. Serializability is unchecked.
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
  /**
   * POC: components rendering custom elements with React Native, keyed by
   * `custom_type`. Other types draw their `fallback`.
   *
   * @remarks
   * The set of keys is part of the view configuration: changing it recreates
   * the native view (the flow reopens). A new map object with the same keys
   * changes nothing.
   *
   * Keep component identities stable (define them at module level): an inline
   * component recreated on every render remounts and loses its state.
   *
   * With a non-empty map the view renders only the custom element slots:
   * `children` passed to the view are not rendered.
   */
  customElements?: AdaptyCustomElements;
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
    customElements,
    ...rest
  }: AdaptyFlowViewProps,
  ref: React.ForwardedRef<AdaptyFlowViewRef>,
) => {
  const reactId = useId();

  // Tracked by value, so an inline params object doesn't re-encode
  const paramsKey = JSON.stringify(params);
  const typesKey = JSON.stringify(Object.keys(customElements ?? {}).sort());
  const customElementTypes = useMemo(
    () => (typesKey === '[]' ? undefined : (JSON.parse(typesKey) as string[])),
    [typesKey],
  );

  // Stable while a resolver is set, so a new resolver function keeps the view
  const resolverId = useFlowLocalizationResolverId(
    getFlowCustomLocalizationResolver(params.localizationStrategy),
  );

  // A malformed preferredLocales or localizationStrategy throws `encodingFailed` from the coder
  const flowJson = useMemo(() => {
    const encodedFlow = coderFactory.createFlowCoder().encode(flow);
    const paramsWithDefaults = {
      ...COMPONENT_DEFAULT_PARAMS,
      ...params,
    };
    const encodedParams = coderFactory
      .createUiCreateFlowViewParamsCoder()
      .encode(paramsWithDefaults, { customLocalizationResolverId: resolverId });
    return JSON.stringify({ flow: encodedFlow, ...encodedParams });
    // params is tracked by value via paramsKey (functions are dropped)
  }, [flow, paramsKey, resolverId]);

  // A new configuration key gets a new id: native viewId and host key.
  // Updated during render (not via a ref), so an uncommitted render can't
  // shift seq. Memoised: element updates re-render without re-serialising
  const configKey = useMemo(
    () => JSON.stringify([flowJson, typesKey]),
    [flowJson, typesKey],
  );
  const [configuration, setConfiguration] = useState(() => ({
    key: configKey,
    seq: 0,
    id: `${flow.id}_${reactId}:0`,
  }));
  let viewId = configuration.id;
  if (configuration.key !== configKey) {
    const seq = configuration.seq + 1;
    viewId = `${flow.id}_${reactId}:${seq}`;
    setConfiguration({ key: configKey, seq, id: viewId });
  }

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

  // RN custom elements: wire v1 when native exports protocol 1 (read once per
  // runtime), otherwise the legacy POC path. Never both for one presentation;
  // an ordinary flow reads nothing and starts neither
  const v1 = customElementTypes !== undefined && customElementsProtocol() === 1;
  const slotSet = useSlotSubscription(viewId, v1);
  // Legacy event barrier: a passive effect, so it follows the layout-phase
  // subscription of useFlowEventSubscription
  const elements = useFlowViewSession(
    viewId,
    customElementTypes !== undefined && !v1,
  );

  if (customElementTypes === undefined) {
    // Ordinary flow, as on dev: caller children are forwarded through rest
    return (
      <NativeAdaptyFlowView
        {...rest}
        key={viewId}
        viewId={viewId}
        flowJson={flowJson}
      />
    );
  }

  // Children of a custom element host are slots only: Android does not draw
  // other children, so caller children are not rendered here
  const { children: _children, ...hostProps } = rest;

  if (v1) {
    // Host in the first commit: slots follow the native snapshots
    return (
      <NativeAdaptyFlowView
        {...hostProps}
        key={viewId}
        viewId={viewId}
        flowJson={flowJson}
        customElementTypes={customElementTypes}
        style={[rest.style, ORIGIN_BOUNDARY]}
      >
        {slotSet && customElements ? (
          <CustomElementSlotsV1
            viewId={viewId}
            set={slotSet}
            components={customElements}
          />
        ) : null}
      </NativeAdaptyFlowView>
    );
  }

  if (elements === null) {
    // Keeps the layout until the host of this configuration may mount
    return <View {...hostProps} />;
  }

  return (
    <NativeAdaptyFlowView
      {...hostProps}
      key={viewId}
      viewId={viewId}
      flowJson={flowJson}
      customElementTypes={customElementTypes}
      style={[rest.style, ORIGIN_BOUNDARY]}
    >
      {customElements ? (
        <CustomElementSlots
          viewId={viewId}
          elements={elements}
          components={customElements}
        />
      ) : null}
    </NativeAdaptyFlowView>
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
 * A `customResolver` is not recommended for this component: native asks it
 * over the bridge while the view is being built, which delays the first
 * render (about 1 ms, longer while the JS thread is busy). Prefer a built-in
 * resolver.
 *
 * Pass a ref to send messages to the flow script, see {@link AdaptyFlowViewRef}.
 *
 * A change of `flow`, `params` (compared by encoded value) or of the set of
 * `customElements` types is a new view configuration: the native view is
 * remounted with a new view id.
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
