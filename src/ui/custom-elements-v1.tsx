import React, {
  memo,
  Suspense,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { View, type LayoutChangeEvent, type ViewStyle } from 'react-native';
import type { SlotContextV1, SlotOfferV1, SlotSetV1 } from '@adapty/core';
import { Log } from '@/logger';
import type { Spec as NativeRNAdaptySpec } from '@/specs/NativeRNAdapty';
import { shouldEnableMock } from '@/utils';
import {
  nativeModule,
  sendSlotMessage,
  surrenderSlot,
} from './custom-elements-store';
import { customElementSlotMarker } from './native-components';
import type {
  AdaptyCustomElementProps,
  AdaptyCustomElements,
} from './custom-elements-types';
import type { AdaptyFlowMessage } from './types';

// Custom elements wire v1 (experimental): native owns the slots, RN renders
// the full slot list of one embedded view (custom-elements-store.ts).

// The devtools trace screen imports the hooks from this module
export {
  customElementsTraceState,
  refreshCustomElements,
  setCustomElementsTraceObserver,
  type CustomElementsTraceDelivery,
  type CustomElementsTraceEvent,
  type CustomElementsTraceSend,
} from './custom-elements-store';

/** Wire protocol of RN custom elements; `null` (Paper, mock, old binary) is an ordinary flow. @internal */
export type CustomElementsProtocol = 1 | null;

type ConstantsSource = NativeRNAdaptySpec & {
  customElementsProtocol?: unknown;
};

let cachedProtocol: CustomElementsProtocol | undefined;

const readProtocol = (): CustomElementsProtocol => {
  if (shouldEnableMock()) return null;
  try {
    const module = nativeModule() as ConstantsSource | null;
    if (!module) return null;
    // TurboModule constants; the interop layer exposes them as properties
    const constants: unknown = module.getConstants?.();
    const value =
      (typeof constants === 'object' && constants !== null
        ? (constants as Record<string, unknown>)['customElementsProtocol']
        : undefined) ?? module.customElementsProtocol;
    return value === 1 ? 1 : null;
  } catch (error) {
    Log.warn(
      'customElementsProtocol',
      () => 'Reading the native module constants failed',
      () => ({ error }),
    );
    return null;
  }
};

/**
 * Protocol of this runtime from the native module constant, read on first use
 * and cached: one choice per runtime, so a presentation never switches.
 * @internal
 */
export function customElementsProtocol(): CustomElementsProtocol {
  if (cachedProtocol === undefined) cachedProtocol = readProtocol();
  return cachedProtocol;
}

/** Test only: forgets the cached protocol. @internal */
export function resetCustomElementsProtocol(): void {
  cachedProtocol = undefined;
}

// ---- slots ----

/** `rawPayload` as JSON; `null` when absent or not valid JSON. */
const parsePayload = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

/**
 * Contains a throwing element to its slot: the content is dropped for the
 * rest of the mount and `onError` reports it (native then surrenders the
 * occurrence to its fallback).
 */
class SlotErrorBoundary extends React.Component<
  { onError: (error: unknown) => void; children: React.ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    this.props.onError(error);
  }

  override render(): React.ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

type Size = { width: number; height: number };

/**
 * Suspense fallback of a slot: an empty view of the size the slot had when the
 * fallback was first shown, so the slot does not shrink while React hides the
 * content (`display: none`). Nothing when no size was known.
 */
const HeldContent: React.FC<{
  lastLayout: React.RefObject<Size | null>;
  maxWidth: number | undefined;
}> = ({ lastLayout, maxWidth }) => {
  const [size, setSize] = useState(() => lastLayout.current);
  // Rendered maybe long before it is shown (hidden Activity): taken once more
  // then. Fixed after that, the layouts of this view are recorded too
  const shown = useRef(false);
  useLayoutEffect(() => {
    if (shown.current) return;
    shown.current = true;
    setSize(lastLayout.current);
  }, [lastLayout]);

  if (!size) return null;
  const width = Math.min(size.width, maxWidth ?? Infinity);
  return <View style={{ width, height: size.height }} />;
};

type SlotProps = {
  viewId: string;
  handle: string;
  offer: SlotOfferV1 | null;
  customId: string;
  customType: string;
  context: SlotContextV1;
  Component: React.ComponentType<AdaptyCustomElementProps> | undefined;
};

const CustomElementSlotV1 = memo<SlotProps>(props => {
  const { viewId, handle, offer, customId, customType, context } = props;
  const { Component } = props;
  const maxWidth = offer?.max_width ?? undefined;
  // Memoised by value: content-only changes keep the identity
  const constraints = useMemo(() => ({ maxWidth }), [maxWidth]);
  const rawPayload = context.payload;
  const payload = useMemo(() => parsePayload(rawPayload), [rawPayload]);

  // The slot mount bounds sendMessage: false once it ended. A layout effect,
  // so child passive effects on re-show see it set. Starts true so child
  // effects of the first mount (run before this one) can already send
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sendMessage = useCallback(
    async (message: AdaptyFlowMessage): Promise<boolean> => {
      if (!mounted.current) return false;
      return sendSlotMessage(viewId, handle, message);
    },
    [viewId, handle],
  );

  // Surrender is final for the occurrence: once per slot mount, StrictMode included
  const surrendered = useRef(false);
  const onRendererError = useCallback(
    (error: unknown) => {
      Log.warn(
        'CustomElementSlotV1',
        () => 'Custom element threw: surrendered to the native fallback',
        () => ({ viewId, handle, customType, error }),
      );
      if (surrendered.current) return;
      surrendered.current = true;
      surrenderSlot(viewId, handle);
    },
    [viewId, handle, customType],
  );

  // Every layout counts: RN sends no event for an unchanged frame, so content
  // that comes back at the held frame reports nothing itself
  const lastLayout = useRef<Size | null>(null);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    lastLayout.current = { width, height };
  }, []);

  if (!offer) return null;

  // Hugs its content: no width or height, only the offered cap
  const style: ViewStyle = {
    position: 'absolute',
    start: 0,
    top: 0,
    ...(maxWidth !== undefined && { maxWidth }),
    direction: offer.direction,
  };
  // Mirrors the native input gate of a disabled slot. Required on Android: the
  // React root hit-tests JS touches through the view tree itself, so native
  // touch gating of the host never sees them
  const inputBlocked = !context.is_enabled;

  return (
    <View
      nativeID={customElementSlotMarker(handle, offer.token)}
      collapsable={false}
      style={style}
      onLayout={onLayout}
      pointerEvents={inputBlocked ? 'none' : 'auto'}
      importantForAccessibility={inputBlocked ? 'no-hide-descendants' : 'auto'}
      accessibilityElementsHidden={inputBlocked}
    >
      {Component ? (
        <SlotErrorBoundary onError={onRendererError}>
          <Suspense
            fallback={
              <HeldContent lastLayout={lastLayout} maxWidth={maxWidth} />
            }
          >
            <Component
              constraints={constraints}
              id={customId}
              type={customType}
              payload={payload}
              rawPayload={rawPayload}
              strings={context.strings}
              enabled={context.is_enabled}
              bindings={context.bindings}
              assets={context.assets}
              sendMessage={sendMessage}
            />
          </Suspense>
        </SlotErrorBoundary>
      ) : null}
    </View>
  );
});

CustomElementSlotV1.displayName = 'CustomElementSlotV1';

/**
 * Renders a slot per record of the list that has an offer; native adopts it by
 * its marker `<handle>:<token>`. The React key is the handle: it survives
 * offer and content changes.
 * @internal
 */
export const CustomElementSlotsV1: React.FC<{
  viewId: string;
  set: SlotSetV1;
  components: AdaptyCustomElements;
}> = ({ viewId, set, components }) => (
  <>
    {set.slots.map(record =>
      // Render gate: no slot until native offers a width
      record.offer === null ? null : (
        <CustomElementSlotV1
          key={record.handle}
          viewId={viewId}
          handle={record.handle}
          offer={record.offer}
          customId={record.custom_id}
          customType={record.custom_type}
          context={record.context}
          Component={components[record.custom_type]}
        />
      ),
    )}
  </>
);
