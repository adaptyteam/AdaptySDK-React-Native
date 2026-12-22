import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AppState,
  TurboModuleRegistry,
  View,
  type ViewStyle,
} from 'react-native';
import {
  FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID,
  validateSlotSet,
  type SendCustomElementMessageRequest,
  type SlotContextV1,
  type SlotOfferV1,
  type SlotRecordV1,
  type SlotSetV1,
  type SubscribeCustomElementsRequest,
  type SurrenderCustomElementRequest,
  type UnsubscribeCustomElementsRequest,
} from '@adapty/core';
import { $bridge, MODULE_NAME } from '@/bridge';
import { Log, LogContext } from '@/logger';
import type { Spec as NativeRNAdaptySpec } from '@/specs/NativeRNAdapty';
import { generateId, shouldEnableMock } from '@/utils';
import { customElementSlotMarker } from './native-components';
import type {
  AdaptyCustomElementProps,
  AdaptyCustomElements,
} from './custom-elements-types';
import type { AdaptyFlowMessage } from './types';

// Custom elements wire v1 (experimental): native owns the slots, RN renders
// the full slot set of one embedded view.

/** Wire protocol of RN custom elements; `null` (Paper, mock, old binary) is an ordinary flow. @internal */
export type CustomElementsProtocol = 1 | null;

const SUBSCRIBE = 'adapty_ui_subscribe_custom_elements';
const UNSUBSCRIBE = 'adapty_ui_unsubscribe_custom_elements';
const SEND = 'adapty_ui_send_custom_element_message';
const SURRENDER = 'adapty_ui_surrender_custom_element';

type ConstantsSource = NativeRNAdaptySpec & {
  customElementsProtocol?: unknown;
};

// Looked up on use: the module must not be resolved at import
const nativeModule = () =>
  TurboModuleRegistry.get<NativeRNAdaptySpec>(
    MODULE_NAME,
  ) as ConstantsSource | null;

let cachedProtocol: CustomElementsProtocol | undefined;

const readProtocol = (): CustomElementsProtocol => {
  if (shouldEnableMock()) return null;
  try {
    const module = nativeModule();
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

/** React key of a slot: stable across offer and content changes. @internal */
export const slotKeyV1 = (epoch: number, handle: string): string =>
  `${epoch}:${handle}`;

// ---- validation ----

const HANDLE = /^[A-Za-z0-9_-]{1,64}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCounter = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isWidth = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const parseJson = (raw: unknown): unknown => {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

const isAsset = (value: unknown): boolean => {
  if (value === null) return true;
  if (!isObject(value)) return false;
  switch (value['type']) {
    case 'color':
      return typeof value['value'] === 'string';
    case 'image':
      return typeof value['url'] === 'string';
    case 'unsupported':
      return true;
    default:
      return false;
  }
};

const contextProblem = (context: unknown): string | null => {
  if (!isObject(context)) return 'context is not an object';
  const { payload, strings, bindings, assets, is_enabled } = context;
  if (payload !== null && typeof payload !== 'string') return 'invalid payload';
  if (
    !isObject(strings) ||
    !Object.values(strings).every(s => s === null || typeof s === 'string')
  ) {
    return 'invalid strings';
  }
  if (!isObject(bindings)) return 'invalid bindings';
  if (!isObject(assets) || !Object.values(assets).every(isAsset)) {
    return 'invalid assets';
  }
  if (typeof is_enabled !== 'boolean') return 'invalid is_enabled';
  return null;
};

const offerProblem = (offer: unknown): string | null => {
  if (offer === null) return null;
  if (!isObject(offer)) return 'offer is not an object';
  const { token, max_width, direction } = offer;
  if (!isCounter(token)) return 'invalid offer token';
  // null: unlimited or not offered yet
  if (max_width !== null && !isWidth(max_width)) return 'invalid max_width';
  if (direction !== 'ltr' && direction !== 'rtl') return 'invalid direction';
  return null;
};

const recordProblem = (record: unknown): string | null => {
  if (!isObject(record)) return 'slot is not an object';
  const { handle, custom_type, custom_id, content_version } = record;
  if (typeof handle !== 'string' || !HANDLE.test(handle)) {
    return `invalid handle ${JSON.stringify(handle)}`;
  }
  if (typeof custom_type !== 'string' || typeof custom_id !== 'string') {
    return 'invalid custom_type or custom_id';
  }
  if (!isCounter(content_version)) return 'invalid content_version';
  return contextProblem(record['context']) ?? offerProblem(record['offer']);
};

/**
 * Order key of a delivery: `(epoch, version)` when the minimal envelope of
 * `viewId` is sound, `null` otherwise. Read before the full validation. A
 * version past the counter range still orders (it is provably newer), and the
 * full validation rejects it.
 */
type Envelope = Pick<SlotSetV1, 'epoch' | 'version'>;
const parseEnvelope = (raw: unknown, viewId: string): Envelope | null => {
  if (!isObject(raw) || raw['view_id'] !== viewId) return null;
  const { epoch, version } = raw;
  if (epoch !== null && !isCounter(epoch)) return null;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0)
    return null;
  return { epoch, version };
};

/**
 * Validates a slot set of `viewId` against wire v1; returns the set or a
 * diagnostic. Additive fields pass.
 * @internal
 */
export function parseSlotSet(raw: unknown, viewId: string): SlotSetV1 | string {
  if (!isObject(raw)) return 'snapshot is not an object';
  const { view_id, epoch, version, slots } = raw;
  if (view_id !== viewId)
    return `view_id ${JSON.stringify(view_id)} is not ${viewId}`;
  if (epoch !== null && !isCounter(epoch))
    return `invalid epoch ${JSON.stringify(epoch)}`;
  if (!isCounter(version)) return `invalid version ${JSON.stringify(version)}`;
  if (!Array.isArray(slots)) return 'slots is not an array';
  if (epoch === null && (version !== 0 || slots.length > 0)) {
    return 'a set without a host must be empty with version 0';
  }
  for (let index = 0; index < slots.length; index += 1) {
    const problem = recordProblem(slots[index]);
    if (problem) return `slots/${index}: ${problem}`;
  }
  const problems = validateSlotSet(raw);
  if (problems.length > 0) return problems.join('; ');
  return raw as unknown as SlotSetV1;
}

// ---- ordering and structure sharing ----

/**
 * Orders sets by `(epoch, version)`; `epoch: null` (no host yet) is below
 * every epoch, and a newer epoch wins regardless of version.
 * @internal
 */
export function compareSlotSets(a: Envelope, b: Envelope): number {
  if (a.epoch !== b.epoch) {
    if (a.epoch === null) return -1;
    if (b.epoch === null) return 1;
    return a.epoch - b.epoch;
  }
  return a.version - b.version;
}

const sameOffer = (a: SlotOfferV1 | null, b: SlotOfferV1 | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.token === b.token &&
    a.max_width === b.max_width &&
    a.direction === b.direction);

const shareRecord = (old: SlotRecordV1, next: SlotRecordV1): SlotRecordV1 => {
  if (
    old.custom_type !== next.custom_type ||
    old.custom_id !== next.custom_id
  ) {
    return next;
  }
  // content_version grows with every context change
  const context =
    old.content_version === next.content_version ? old.context : next.context;
  const offer = sameOffer(old.offer, next.offer) ? old.offer : next.offer;
  if (context === old.context && offer === old.offer) return old;
  return { ...next, context, offer };
};

/**
 * Returns `prev` unless `next` is newer by `(epoch, version)`. A newer set
 * reuses the records, contexts and offers of `prev` that did not change
 * (same epoch and handle), so memoised slots skip re-rendering.
 * @internal
 */
export function mergeSlotSet(
  prev: SlotSetV1 | null,
  next: SlotSetV1,
): SlotSetV1 {
  if (prev && compareSlotSets(next, prev) <= 0) return prev;
  if (!prev || prev.epoch !== next.epoch) return next;
  const previous = new Map(prev.slots.map(record => [record.handle, record]));
  return {
    ...next,
    slots: next.slots.map(record => {
      const old = previous.get(record.handle);
      return old ? shareRecord(old, record) : record;
    }),
  };
}

// ---- transport over RNAdapty.handle ----

const request = async (method: string, body: object): Promise<unknown> => {
  const module = nativeModule();
  if (!module) throw new Error('RNAdapty native module is not available');
  const response = await module.handle(method, { args: JSON.stringify(body) });
  return parseJson(response);
};

// Resolves the `success` value; throws on an error reply or a failed call
const call = async (method: string, body: object): Promise<unknown> => {
  const response = await request(method, body);
  if (!isObject(response) || !('success' in response)) {
    throw new Error(
      `Unexpected ${method} response: ${JSON.stringify(response)}`,
    );
  }
  return response['success'];
};

const unsubscribe = (subscriptionId: string): void => {
  const body: UnsubscribeCustomElementsRequest = {
    method: UNSUBSCRIBE,
    subscription_id: subscriptionId,
  };
  call(UNSUBSCRIBE, body).catch(error =>
    Log.warn(
      UNSUBSCRIBE,
      () => 'Unsubscribe failed',
      () => ({ subscriptionId, error }),
    ),
  );
};

// The wire carries no reason: callers log the cause
const surrender = (viewId: string, epoch: number, handle: string): void => {
  const body: SurrenderCustomElementRequest = {
    method: SURRENDER,
    view_id: viewId,
    epoch,
    handle,
  };
  call(SURRENDER, body).catch(error =>
    Log.warn(
      SURRENDER,
      () => 'Surrender failed',
      () => ({ viewId, epoch, handle, error }),
    ),
  );
};

async function sendSlotMessage(
  viewId: string,
  epoch: number,
  handle: string,
  message: AdaptyFlowMessage,
): Promise<boolean> {
  const log = new LogContext().bridge({ methodName: SEND });
  log.start(() => ({ viewId, epoch, handle }));
  const traced = {
    type: 'send',
    viewId,
    epoch,
    handle,
    payload: message,
  } as const;
  if (__DEV__) pendingSends += 1;
  try {
    const body = {
      method: SEND,
      view_id: viewId,
      epoch,
      handle,
      payload: message,
    } satisfies Omit<SendCustomElementMessageRequest, 'payload'> & {
      payload: AdaptyFlowMessage;
    };
    // `true`: native took the message for dispatch
    const accepted = (await call(SEND, body)) === true;
    log.success(() => ({ viewId, handle, accepted }));
    trace({ ...traced, accepted });
    return accepted;
  } catch (error) {
    log.failed(() => ({ viewId, handle, error }));
    trace({ ...traced, accepted: null, error: String(error) });
    return false;
  } finally {
    if (__DEV__) pendingSends -= 1;
  }
}

// ---- debug (`__DEV__` only): slot conformance trace ----

/** A snapshot delivery as the store saw it. @internal */
export type CustomElementsTraceDelivery = {
  type: 'delivery';
  viewId: string;
  subscriptionId: string;
  delivery: 'reply' | 'event';
  /** `stale`: not newer by `(epoch, version)` than the set the store holds */
  outcome: 'applied' | 'stale' | 'malformed';
  /** The delivered set; `null` when malformed */
  set: SlotSetV1 | null;
  problem?: string;
};

/** A slot send and the native answer it settled with. @internal */
export type CustomElementsTraceSend = {
  type: 'send';
  viewId: string;
  epoch: number;
  handle: string;
  payload: AdaptyFlowMessage;
  /** `null`: the call failed */
  accepted: boolean | null;
  error?: string;
};

/** @internal */
export type CustomElementsTraceEvent =
  | CustomElementsTraceDelivery
  | CustomElementsTraceSend;

let traceObserver: ((event: CustomElementsTraceEvent) => void) | null = null;
// One re-subscribe per live subscription
const resubscribers = new Set<() => void>();
// Sends waiting for their native reply (debug builds)
let pendingSends = 0;

/**
 * Debug builds only: observes every snapshot delivery and slot send of every
 * view; a no-op in a release bundle.
 * @internal
 */
export function setCustomElementsTraceObserver(
  observer: ((event: CustomElementsTraceEvent) => void) | null,
): void {
  if (!__DEV__) return;
  traceObserver = observer;
}

/**
 * Debug builds only: re-subscribes every live subscription with its own id,
 * as the app returning to the foreground does. Returns their number; 0 in a
 * release bundle.
 * @internal
 */
export function resubscribeCustomElements(): number {
  if (!__DEV__) return 0;
  const all = [...resubscribers];
  all.forEach(resubscribe => resubscribe());
  return all.length;
}

/**
 * Debug builds only: live subscriptions and slot sends waiting for their
 * native reply; `null` in a release bundle.
 * @internal
 */
export function customElementsTraceState(): {
  subscriptions: number;
  pendingSends: number;
} | null {
  if (!__DEV__) return null;
  return { subscriptions: resubscribers.size, pendingSends };
}

const trace = (event: CustomElementsTraceEvent): void => {
  if (!__DEV__ || !traceObserver) return;
  try {
    traceObserver(event);
  } catch (error) {
    Log.warn(
      'setCustomElementsTraceObserver',
      () => 'Trace observer failed',
      () => ({ error }),
    );
  }
};

// ---- store ----

// `set` is the ordering reference, `rendered` the same set without the
// surrendered slots
export type Accepted = { viewId: string; set: SlotSetV1; rendered: SlotSetV1 };
type Surrendered = { viewId: string; keys: Set<string> };

// EXPERIMENT, throw-away: a module store per view id with one reader, and two
// ways to read it. `globalThis.__ceStoreHook` picks one per mount.
type CeGlobals = {
  __ceStoreHook?: 'A' | 'B';
  __ceMark?: (name: string, set: SlotSetV1 | null) => void;
};
const ceGlobals = globalThis as CeGlobals;
const ceMark = (name: string, set: SlotSetV1 | null): void =>
  ceGlobals.__ceMark?.(name, set);

const slotStore = new Map<string, Accepted>();
const slotStoreListeners = new Map<string, Set<() => void>>();

const readSlotStore = (viewId: string): Accepted | null =>
  slotStore.get(viewId) ?? null;

const subscribeSlotStore = (
  viewId: string,
  listener: () => void,
): (() => void) => {
  const listeners = slotStoreListeners.get(viewId) ?? new Set();
  slotStoreListeners.set(viewId, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) slotStoreListeners.delete(viewId);
  };
};

export const ceWriteSlotStore = (entry: Accepted): void => {
  slotStore.set(entry.viewId, entry);
  slotStoreListeners.get(entry.viewId)?.forEach(listener => listener());
};

// Variant A
export const useSlotStoreSync = (viewId: string): Accepted | null =>
  useSyncExternalStore(
    useCallback(
      (listener: () => void) => subscribeSlotStore(viewId, listener),
      [viewId],
    ),
    () => readSlotStore(viewId),
    () => null,
  );

// Variant B
export const useSlotStoreState = (viewId: string): Accepted | null => {
  const [entry, setEntry] = useState(() => readSlotStore(viewId));
  useEffect(() => {
    const read = () => setEntry(readSlotStore(viewId));
    const unsubscribeStore = subscribeSlotStore(viewId, read);
    // Subscribe first, then read: a list in between is not lost
    read();
    return unsubscribeStore;
  }, [viewId]);
  return entry?.viewId === viewId ? entry : null;
};

const withoutSurrendered = (set: SlotSetV1, keys: Set<string>): SlotSetV1 => {
  const { epoch } = set;
  if (epoch === null || keys.size === 0) return set;
  const slots = set.slots.filter(r => !keys.has(slotKeyV1(epoch, r.handle)));
  return slots.length === set.slots.length ? set : { ...set, slots };
};

/**
 * Slot set of `viewId` from native snapshots, `null` until the first valid one
 * (or when not `enabled`). Each effect run installs the event listener, then
 * subscribes with a fresh id; the app returning to the foreground re-subscribes
 * with the same id (idempotent). Snapshots replace the set only when newer by
 * `(epoch, version)`; a duplicate changes nothing.
 *
 * The set belongs to `viewId`: a re-run with the same id (StrictMode,
 * `<Activity>` show) keeps it, so mounted slots stay mounted.
 *
 * A malformed newer set is reported and ignored: the last valid set stays the
 * ordering reference, and every rendered slot is surrendered and no longer
 * rendered, so native shows its fallback. Surrender is final per
 * `(epoch, handle)`; later valid sets still apply and new handles render.
 * A delivery whose envelope cannot be ordered (or a subscribe reply of another
 * subscription) is only logged: the slots stay and the same subscription asks
 * again, at most once until the next processed delivery.
 *
 * @internal
 */
export function useSlotSubscription(
  viewId: string,
  enabled: boolean,
): SlotSetV1 | null {
  // Accepted synchronously, independent of when React renders it
  const storeRef = useRef<Accepted | null>(null);
  const surrenderedRef = useRef<Surrendered | null>(null);
  // One reader per mount: the hook never changes during the life of the view
  const [useSlotStore] = useState(() =>
    ceGlobals.__ceStoreHook === 'A' ? useSlotStoreSync : useSlotStoreState,
  );
  const accepted = useSlotStore(viewId);

  useEffect(() => {
    if (!enabled) return;
    const subscriptionId = generateId();
    let active = true;
    // The baseline is the first processed reply of the run; any applied event
    // or earlier reply of this run consumes it
    let baselineConsumed = false;
    // Settles after every subscribe of this run: unsubscribe goes after them
    let pending: Promise<unknown> = Promise.resolve();
    // A resubscribe asked by an unidentifiable delivery is open; cleared by
    // the next processed delivery, so a broken native side cannot loop
    let recovering = false;

    const own = () =>
      storeRef.current?.viewId === viewId ? storeRef.current : null;
    const surrendered = () => {
      if (surrenderedRef.current?.viewId !== viewId) {
        surrenderedRef.current = { viewId, keys: new Set() };
      }
      return surrenderedRef.current.keys;
    };
    const commit = (set: SlotSetV1) => {
      const entry = {
        viewId,
        set,
        rendered: withoutSurrendered(set, surrendered()),
      };
      storeRef.current = entry;
      ceMark('store_write', set);
      ceWriteSlotStore(entry);
    };

    const fail = (problem: string) => {
      const last = own();
      Log.warn(
        'useSlotSubscription',
        () =>
          'Malformed custom elements snapshot: ignored, rendered slots surrendered',
        () => ({ viewId, subscriptionId, problem }),
      );
      const epoch = last?.rendered.epoch;
      if (!last || epoch === null || epoch === undefined) return;
      const keys = surrendered();
      last.rendered.slots.forEach(record => {
        if (record.offer === null) return;
        keys.add(slotKeyV1(epoch, record.handle));
        surrender(viewId, epoch, record.handle);
      });
      commit(last.set);
    };

    // Nothing proves an unidentifiable delivery newer than the applied set, so
    // the current handles stay; the same subscription asks for a fresh snapshot
    const unidentifiable = (
      problem: string,
      delivery: 'reply' | 'event',
    ): void => {
      Log.warn(
        'useSlotSubscription',
        () =>
          'Unidentifiable custom elements snapshot: ignored, current slots kept',
        () => ({ viewId, subscriptionId, problem, recovering }),
      );
      trace({
        type: 'delivery',
        viewId,
        subscriptionId,
        delivery,
        outcome: 'malformed',
        set: null,
        problem: `unidentifiable: ${problem}`,
      });
      if (recovering) return;
      recovering = true;
      subscribe();
    };

    const receive = (raw: unknown, delivery: 'reply' | 'event') => {
      if (!active) return;
      const prev = own()?.set ?? null;
      // Order first: a delivery that is not newer never reaches validation
      // consequences, a late malformed one included
      const envelope = parseEnvelope(raw, viewId);
      if (!envelope) {
        const problem = parseSlotSet(raw, viewId);
        unidentifiable(
          typeof problem === 'string' ? problem : 'invalid envelope',
          delivery,
        );
        return;
      }
      recovering = false;
      // The first reply of a run is the native baseline: a no-host reply
      // clears the set kept from an earlier run (route pruned natively)
      const baseline =
        delivery === 'reply' &&
        !baselineConsumed &&
        envelope.epoch === null &&
        prev !== null &&
        prev.epoch !== null;
      if (delivery === 'reply') baselineConsumed = true;
      if (!baseline && prev && compareSlotSets(envelope, prev) <= 0) {
        const parsed = parseSlotSet(raw, viewId);
        trace({
          type: 'delivery',
          viewId,
          subscriptionId,
          delivery,
          outcome: 'stale',
          set: typeof parsed === 'string' ? null : parsed,
        });
        return;
      }
      const set = parseSlotSet(raw, viewId);
      if (typeof set === 'string') {
        trace({
          type: 'delivery',
          viewId,
          subscriptionId,
          delivery,
          outcome: 'malformed',
          set: null,
          problem: set,
        });
        fail(set);
        return;
      }
      const next = baseline ? set : mergeSlotSet(prev, set);
      const outcome = next !== prev ? 'applied' : 'stale';
      trace({
        type: 'delivery',
        viewId,
        subscriptionId,
        delivery,
        outcome,
        set,
      });
      if (next !== prev) {
        baselineConsumed = true;
        commit(next);
      }
    };

    // Persistent: adapty.removeAllListeners() must not cut the store off
    const listener = $bridge.addRawEventListener(
      FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID,
      (raw: unknown) => {
        ceMark('js_event', null);
        const event = parseJson(raw);
        if (!isObject(event) || event['subscription_id'] !== subscriptionId) {
          return;
        }
        receive(event['snapshot'], 'event');
      },
      { persistent: true },
    );

    const subscribe = () => {
      const body: SubscribeCustomElementsRequest = {
        method: SUBSCRIBE,
        view_id: viewId,
        subscription_id: subscriptionId,
      };
      const reply = call(SUBSCRIBE, body).then(
        success => {
          if (
            !isObject(success) ||
            success['subscription_id'] !== subscriptionId
          ) {
            if (active) unidentifiable('invalid subscribe reply', 'reply');
            return;
          }
          receive(success['snapshot'], 'reply');
        },
        error =>
          Log.warn(
            SUBSCRIBE,
            () => 'Subscribe failed',
            () => ({ viewId, subscriptionId, error }),
          ),
      );
      pending = Promise.all([pending, reply]);
    };

    subscribe();
    // Absent in some test environments
    const foreground = AppState?.addEventListener?.('change', status => {
      if (status === 'active' && active) subscribe();
    });
    const resubscribe = () => {
      if (active) subscribe();
    };
    if (__DEV__) resubscribers.add(resubscribe);

    return () => {
      active = false;
      resubscribers.delete(resubscribe);
      listener.remove();
      foreground?.remove();
      // A late reply of this run is dropped; its subscription is released
      void pending.then(() => unsubscribe(subscriptionId));
    };
  }, [viewId, enabled]);

  if (accepted) ceMark('render', accepted.set);
  useLayoutEffect(() => {
    if (!accepted) return;
    ceMark('commit', accepted.set);
    // Runs last in this JS task; Fabric hands the commit over right after it
    queueMicrotask(() => ceMark('task_end', accepted.set));
  }, [accepted]);
  return enabled && accepted?.viewId === viewId ? accepted.rendered : null;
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

type SlotProps = {
  viewId: string;
  epoch: number;
  handle: string;
  offer: SlotOfferV1 | null;
  customId: string;
  customType: string;
  context: SlotContextV1;
  Component: React.ComponentType<AdaptyCustomElementProps> | undefined;
};

const CustomElementSlotV1 = memo<SlotProps>(props => {
  const { viewId, epoch, handle, offer, customId, customType, context } = props;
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
      return sendSlotMessage(viewId, epoch, handle, message);
    },
    [viewId, epoch, handle],
  );

  // Surrender is final for the occurrence: once per slot mount, StrictMode included
  const surrendered = useRef(false);
  const onRendererError = useCallback(
    (error: unknown) => {
      Log.warn(
        'CustomElementSlotV1',
        () => 'Custom element threw: surrendered to the native fallback',
        () => ({ viewId, epoch, handle, customType, error }),
      );
      if (surrendered.current) return;
      surrendered.current = true;
      surrender(viewId, epoch, handle);
    },
    [viewId, epoch, handle, customType],
  );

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
      nativeID={customElementSlotMarker(epoch, handle, offer.token)}
      collapsable={false}
      style={style}
      pointerEvents={inputBlocked ? 'none' : 'auto'}
      importantForAccessibility={inputBlocked ? 'no-hide-descendants' : 'auto'}
      accessibilityElementsHidden={inputBlocked}
    >
      {Component ? (
        <SlotErrorBoundary onError={onRendererError}>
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
        </SlotErrorBoundary>
      ) : null}
    </View>
  );
});

CustomElementSlotV1.displayName = 'CustomElementSlotV1';

/**
 * Renders a slot per record of the set that has an offer; native adopts it by
 * its marker `<epoch>:<handle>:<token>`. The React key `<epoch>:<handle>`
 * survives offer and content changes; a new epoch remounts.
 * @internal
 */
export const CustomElementSlotsV1: React.FC<{
  viewId: string;
  set: SlotSetV1;
  components: AdaptyCustomElements;
}> = ({ viewId, set, components }) => {
  const { epoch } = set;
  if (epoch === null) return null;
  return (
    <>
      {set.slots.map(record =>
        // Render gate: no slot until native offers a width
        record.offer === null ? null : (
          <CustomElementSlotV1
            key={slotKeyV1(epoch, record.handle)}
            viewId={viewId}
            epoch={epoch}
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
};
