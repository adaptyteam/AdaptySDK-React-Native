import { useEffect, useInsertionEffect, useState } from 'react';
import { AppState, TurboModuleRegistry } from 'react-native';
import {
  FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID,
  validateSlotSet,
  type GetCustomElementsRequest,
  type SendCustomElementMessageRequest,
  type SlotOfferV1,
  type SlotRecordV1,
  type SlotSetV1,
  type SurrenderCustomElementRequest,
} from '@adapty/core';
import { $bridge, MODULE_NAME } from '@/bridge';
import { Log, LogContext } from '@/logger';
import type { Spec as NativeRNAdaptySpec } from '@/specs/NativeRNAdapty';
import type { AdaptyFlowMessage } from './types';

// Slot lists of custom elements wire v1 (experimental): native owns the slots
// and sends the full list of a view, ordered by one version per process.

const GET = 'adapty_ui_get_custom_elements';
const SEND = 'adapty_ui_send_custom_element_message';
const SURRENDER = 'adapty_ui_surrender_custom_element';

/** Looked up on use: the module must not be resolved at import. @internal */
export const nativeModule = (): NativeRNAdaptySpec | null =>
  TurboModuleRegistry.get<NativeRNAdaptySpec>(MODULE_NAME) ?? null;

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
 * Order key of a list of `viewId`, `null` when it cannot be read. A version
 * out of the counter range is not one of the contract and proves nothing.
 */
const readVersion = (raw: unknown, viewId: string): number | null => {
  if (!isObject(raw) || raw['view_id'] !== viewId) return null;
  const { version } = raw;
  return isCounter(version) ? version : null;
};

/**
 * Validates a slot list of `viewId` against wire v1; returns the list or a
 * diagnostic. Additive fields pass.
 * @internal
 */
export function parseSlotSet(raw: unknown, viewId: string): SlotSetV1 | string {
  if (!isObject(raw)) return 'list is not an object';
  const { view_id, version, slots } = raw;
  if (view_id !== viewId)
    return `view_id ${JSON.stringify(view_id)} is not ${viewId}`;
  if (!isCounter(version)) return `invalid version ${JSON.stringify(version)}`;
  if (!Array.isArray(slots)) return 'slots is not an array';
  for (let index = 0; index < slots.length; index += 1) {
    const problem = recordProblem(slots[index]);
    if (problem) return `slots/${index}: ${problem}`;
  }
  const problems = validateSlotSet(raw);
  if (problems.length > 0) return problems.join('; ');
  return raw as unknown as SlotSetV1;
}

// ---- structure sharing ----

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
 * Returns `prev` unless `next` has a higher version. A newer list reuses the
 * records, contexts and offers of `prev` that did not change (same handle), so
 * memoised slots skip re-rendering.
 * @internal
 */
export function mergeSlotSet(
  prev: SlotSetV1 | null,
  next: SlotSetV1,
): SlotSetV1 {
  if (!prev) return next;
  if (next.version <= prev.version) return prev;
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

/** Gives the slot up to its native fallback. The wire carries no reason: callers log the cause. @internal */
export function surrenderSlot(viewId: string, handle: string): void {
  const body: SurrenderCustomElementRequest = { method: SURRENDER, handle };
  call(SURRENDER, body).catch(error =>
    Log.warn(
      SURRENDER,
      () => 'Surrender failed',
      () => ({ viewId, handle, error }),
    ),
  );
}

/** `true`: native took the message for dispatch. Never rejects. @internal */
export async function sendSlotMessage(
  viewId: string,
  handle: string,
  message: AdaptyFlowMessage,
): Promise<boolean> {
  const log = new LogContext().bridge({ methodName: SEND });
  log.start(() => ({ viewId, handle }));
  const traced = { type: 'send', viewId, handle, payload: message } as const;
  if (__DEV__) pendingSends += 1;
  try {
    const body = {
      method: SEND,
      handle,
      payload: message,
    } satisfies Omit<SendCustomElementMessageRequest, 'payload'> & {
      payload: AdaptyFlowMessage;
    };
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

// ---- store ----

type Entry = {
  viewId: string;
  /** The last valid list: the reference for the order */
  accepted: SlotSetV1 | null;
  /** The accepted list without the surrendered slots */
  rendered: SlotSetV1 | null;
  /** Handles given up because of a malformed list; final */
  surrendered: Set<string>;
  /** The request caused by an unreadable list has not settled */
  recoveryInFlight: boolean;
  /** No readable list came since that request started */
  awaitingReadable: boolean;
  onChange: (() => void) | null;
};

// One entry per mounted view_id
const entries = new Map<string, Entry>();
let runtimeListener: { remove: () => void } | null = null;

const publish = (entry: Entry, accepted: SlotSetV1): void => {
  const { surrendered } = entry;
  entry.accepted = accepted;
  entry.rendered = accepted.slots.some(r => surrendered.has(r.handle))
    ? {
        ...accepted,
        slots: accepted.slots.filter(r => !surrendered.has(r.handle)),
      }
    : accepted;
  entry.onChange?.();
};

// A newer malformed list: the rendered slots go to the native fallback, the
// last valid list stays the reference
const receiveMalformed = (entry: Entry, problem: string): void => {
  const { viewId, accepted, rendered, surrendered } = entry;
  Log.warn(
    'customElements',
    () => 'Malformed custom elements list: ignored, rendered slots surrendered',
    () => ({ viewId, problem }),
  );
  const handles = (rendered?.slots ?? [])
    .filter(record => record.offer !== null)
    .map(record => record.handle);
  if (!accepted || handles.length === 0) return;
  handles.forEach(handle => {
    surrendered.add(handle);
    surrenderSlot(viewId, handle);
  });
  publish(entry, accepted);
};

// Nothing proves an unreadable list newer, so the slots stay. The next recovery
// needs the previous one settled and a readable list since: its own unreadable
// reply cannot loop
const receiveUnreadable = (
  entry: Entry,
  raw: unknown,
  delivery: 'reply' | 'event',
): void => {
  const { viewId } = entry;
  const recovering = entry.recoveryInFlight || entry.awaitingReadable;
  const parsed = parseSlotSet(raw, viewId);
  const problem = typeof parsed === 'string' ? parsed : 'invalid version';
  Log.warn(
    'customElements',
    () => 'Unreadable custom elements list: ignored, current slots kept',
    () => ({ viewId, problem, recovering }),
  );
  trace({
    type: 'delivery',
    viewId,
    delivery,
    outcome: 'malformed',
    set: null,
    problem: `unreadable: ${problem}`,
  });
  if (recovering) return;
  entry.recoveryInFlight = true;
  entry.awaitingReadable = true;
  void requestList(viewId).finally(() => {
    entry.recoveryInFlight = false;
  });
};

const receive = (
  entry: Entry,
  raw: unknown,
  delivery: 'reply' | 'event',
): void => {
  const { viewId, accepted } = entry;
  const version = readVersion(raw, viewId);
  if (version === null) {
    receiveUnreadable(entry, raw, delivery);
    return;
  }
  entry.awaitingReadable = false;
  const traced = { type: 'delivery', viewId, delivery } as const;
  // Order before content: an old malformed list never surrenders a slot
  if (accepted && version <= accepted.version) {
    if (!traceObserver) return;
    const old = parseSlotSet(raw, viewId);
    const set = typeof old === 'string' ? null : old;
    trace({ ...traced, outcome: 'stale', set });
    return;
  }
  const set = parseSlotSet(raw, viewId);
  if (typeof set === 'string') {
    trace({ ...traced, outcome: 'malformed', set: null, problem: set });
    receiveMalformed(entry, set);
    return;
  }
  trace({ ...traced, outcome: 'applied', set });
  publish(entry, mergeSlotSet(accepted, set));
};

// Lists of unknown views are dropped before anything else: no warning
const onChanged = (raw: unknown): void => {
  const event = parseJson(raw);
  const list = isObject(event) ? event['snapshot'] : undefined;
  const viewId = isObject(list) ? list['view_id'] : undefined;
  const entry = typeof viewId === 'string' ? entries.get(viewId) : undefined;
  if (entry) receive(entry, list, 'event');
};

// The reply belongs to the entry that asked, whatever it contains. Resolves
// after the reply was handled, also when the call failed
async function requestList(viewId: string): Promise<void> {
  const entry = entries.get(viewId);
  if (!entry) return;
  const live = () => entries.get(viewId) === entry;
  const body: GetCustomElementsRequest = { method: GET, view_id: viewId };
  await call(GET, body).then(
    list => {
      if (live()) receive(entry, list, 'reply');
    },
    error => {
      if (!live()) return;
      Log.warn(
        GET,
        () => 'Requesting the custom elements failed',
        () => ({ viewId, error }),
      );
    },
  );
}

/** One store per JS runtime, one entry per mounted `view_id`. @internal */
export const slotStore = {
  /** Creates the entry; installs the runtime listener once. Returns the removal. */
  mount(viewId: string): () => void {
    // Never removed; persistent, so adapty.removeAllListeners() keeps it
    runtimeListener ??= $bridge.addRawEventListener(
      FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID,
      onChanged,
      { persistent: true },
    );
    const entry: Entry = {
      viewId,
      accepted: null,
      rendered: null,
      surrendered: new Set(),
      recoveryInFlight: false,
      awaitingReadable: false,
      onChange: null,
    };
    entries.set(viewId, entry);
    return () => {
      if (entries.get(viewId) === entry) entries.delete(viewId);
    };
  },

  /** The one reader of a mounted `viewId`; never calls `onChange` itself. */
  subscribe(viewId: string, onChange: () => void): () => void {
    const entry = entries.get(viewId);
    if (!entry) return () => undefined;
    entry.onChange = onChange;
    return () => {
      if (entry.onChange === onChange) entry.onChange = null;
    };
  },

  /** The list to render; keeps its identity between changes. */
  read(viewId: string): SlotSetV1 | null {
    return entries.get(viewId)?.rendered ?? null;
  },
};

/** Test only: forgets the entries and the runtime listener. @internal */
export function resetSlotStore(): void {
  entries.clear();
  runtimeListener?.remove();
  runtimeListener = null;
}

/**
 * The list of `viewId` to render, `null` until the first valid one or when not
 * `enabled`.
 *
 * One reader per view_id. Not useSyncExternalStore, flushSync or a discrete
 * event: a sync commit runs the component's mount effects before Fabric gets
 * the tree. Subscribed in the insertion effect, which survives a hidden
 * Activity.
 * @internal
 */
export function useSlotSet(viewId: string, enabled: boolean): SlotSetV1 | null {
  const [list, setList] = useState(() => slotStore.read(viewId));

  useInsertionEffect(() => {
    if (!enabled) return undefined;
    const unmount = slotStore.mount(viewId);
    const unsubscribe = slotStore.subscribe(viewId, () =>
      setList(slotStore.read(viewId)),
    );
    return () => {
      unsubscribe();
      unmount();
    };
  }, [viewId, enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    setList(slotStore.read(viewId));
    void requestList(viewId);
    // Absent in some test environments
    const foreground = AppState?.addEventListener?.('change', status => {
      if (status === 'active') void requestList(viewId);
    });
    return () => foreground?.remove();
  }, [viewId, enabled]);

  return enabled && list?.view_id === viewId ? list : null;
}

// ---- debug (`__DEV__` only): slot conformance trace ----

/** A list delivery as the store saw it. @internal */
export type CustomElementsTraceDelivery = {
  type: 'delivery';
  viewId: string;
  delivery: 'reply' | 'event';
  /** `stale`: not newer than the list the store holds */
  outcome: 'applied' | 'stale' | 'malformed';
  /** The delivered list; `null` when malformed */
  set: SlotSetV1 | null;
  problem?: string;
};

/** A slot send and the native answer it settled with. @internal */
export type CustomElementsTraceSend = {
  type: 'send';
  viewId: string;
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
// Sends waiting for their native reply (debug builds)
let pendingSends = 0;

/**
 * Debug builds only: observes every list delivery and slot send of every
 * mounted view; a no-op in a release bundle.
 * @internal
 */
export function setCustomElementsTraceObserver(
  observer: ((event: CustomElementsTraceEvent) => void) | null,
): void {
  if (!__DEV__) return;
  traceObserver = observer;
}

/**
 * Debug builds only: requests the current list of every live entry, as the app
 * returning to the foreground does. Returns their number; 0 in a release
 * bundle.
 * @internal
 */
export function refreshCustomElements(): number {
  if (!__DEV__) return 0;
  const viewIds = [...entries.keys()];
  viewIds.forEach(viewId => void requestList(viewId));
  return viewIds.length;
}

/**
 * Debug builds only: live entries and slot sends waiting for their native
 * reply; `null` in a release bundle.
 * @internal
 */
export function customElementsTraceState(): {
  views: number;
  pendingSends: number;
} | null {
  if (!__DEV__) return null;
  return { views: entries.size, pendingSends };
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
