import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { TurboModuleRegistry, View, type ViewStyle } from 'react-native';
import { $bridge } from '@/bridge';
import { Log, LogContext } from '@/logger';
import type { Spec as NativeRNAdaptySpec } from '@/specs/NativeRNAdapty';
import type { AdaptyFlowMessage } from './types';

// POC: custom elements of an embedded flow rendered by React Native.

/**
 * An asset the configuration declared for a custom element.
 * @public
 */
export type AdaptyCustomElementAsset =
  | { type: 'color'; value: string }
  | { type: 'image'; url: string }
  | { type: 'unsupported' }
  | null;

/**
 * What the flow offers the element.
 * @public
 */
export interface AdaptyCustomElementConstraints {
  /**
   * Width limit in dp: the slot's cap. A component that sets a larger width
   * on its own views is not limited by it.
   * `undefined` when no limit is known: the flow sets none, or it has not offered a width yet.
   * The content width is used; a number may follow.
   */
  readonly maxWidth: number | undefined;
}

/**
 * Props of a component that renders a custom element of the flow.
 * Values are re-sent whenever the flow state they depend on changes.
 * @public
 */
export interface AdaptyCustomElementProps {
  /** `custom_id` of the element */
  id: string;
  /** `custom_type` of the element */
  type: string;
  /** `rawPayload` parsed as JSON; `null` when absent or not valid JSON */
  payload: unknown;
  /** Raw payload string */
  rawPayload: string | null;
  /** Localized strings under the keys of the configuration, tags substituted */
  strings: Readonly<Record<string, string | null>>;
  /** Current values of the bindings under the keys of the configuration */
  bindings: Readonly<Record<string, unknown>>;
  assets: Readonly<Record<string, AdaptyCustomElementAsset>>;
  /**
   * Width offered by the flow. The element hugs its content by default;
   * `width: constraints.maxWidth` on the root view fills the offer.
   * Same object while the offer is unchanged.
   */
  constraints: AdaptyCustomElementConstraints;
  /**
   * Sends `customElementMsg` to the flow script on behalf of this element.
   * The message is serialised as JSON: `NaN` and `±Infinity` become `null`.
   *
   * Resolves `true` when the SDK context of the bound slot took the message;
   * the SDK may still drop it. Resolves `false` after the slot mount ended or
   * on any failure.
   *
   * A send issued before the native slot bind waits for it, up to 2 s, and
   * keeps the request order. It resolves `false` if the slot detaches or is
   * not bound in time.
   *
   * The callback belongs to the slot mount: it survives a same-key component
   * swap. Mount effects may send, also after `<Activity>` show and in both
   * StrictMode runs; a send from a child layout effect after `<Activity>`
   * show resolves `false`.
   */
  sendMessage: (message: AdaptyFlowMessage) => Promise<boolean>;
}

/**
 * Components rendering custom elements, keyed by `custom_type`.
 * @public
 */
export type AdaptyCustomElements = Readonly<
  Record<string, React.ComponentType<AdaptyCustomElementProps>>
>;

/** @internal */
export type CustomElementSnapshot = {
  payload: string | null;
  strings: Record<string, string | null>;
  bindings: Record<string, unknown>;
  assets: Record<string, AdaptyCustomElementAsset>;
};

/** @internal */
export type CustomElementOfferConstraints = {
  /** dp / pt; `null` = unbounded */
  max_width: number | null;
  /** Diagnostic only: never used for layout or exposed */
  proposed_height?: number | null;
};

/**
 * Full state of one native container (instance), as sent by the state event
 * and `flow_view_sync`.
 * @internal
 */
export type CustomElementRecord = {
  view_id: string;
  instance_id: string;
  custom_id: string;
  custom_type: string;
  revision: number;
  attached: boolean;
  attach_seq: number;
  snapshot?: CustomElementSnapshot;
  /** Last published offer; absent while unknown */
  constraints?: CustomElementOfferConstraints;
  direction?: 'ltr' | 'rtl';
};

/** @internal */
export type FlowViewSyncResult = {
  records: CustomElementRecord[];
  cursor: number;
};

/**
 * Element state of one configuration.
 * @internal
 */
export type CustomElementsState = {
  /** Cursor of the applied replay; `null` until it arrives */
  cursor: number | null;
  /** Attached instances by `instance_id` */
  records: Readonly<Record<string, CustomElementRecord>>;
  /** Last accepted live revisions newer than `cursor`, tombstones included */
  revisions: Readonly<Record<string, number>>;
};

export const CUSTOM_ELEMENT_STATE_EVENT = 'flow_view_custom_element_state';
const SYNC_METHOD = 'flow_view_sync';
const SEND_MESSAGE_METHOD = 'custom_element_send_message';
const SLOT_PREFIX = 'adapty-custom-element:';

/** Delays of the retries after a failed `flow_view_sync`. @internal */
export const SYNC_RETRY_DELAYS_MS = [1000, 4000, 16000] as const;
/** Pause after the last retry failed. @internal */
export const SYNC_COOLDOWN_MS = 16000;
/** Tombstones above which a resync is requested to prune them. @internal */
export const TOMBSTONE_RESYNC_THRESHOLD = 64;
/** Minimum time between two tombstone resyncs. @internal */
export const TOMBSTONE_RESYNC_MIN_INTERVAL_MS = 1000;

/** @internal */
export const EMPTY_CUSTOM_ELEMENTS_STATE: CustomElementsState = {
  cursor: null,
  records: {},
  revisions: {},
};

/** Binding id of a slot, also its React key. @internal */
export const slotNativeId = (instanceId: string, attachSeq: number): string =>
  `${SLOT_PREFIX}${instanceId}:${attachSeq}`;

// Slot `nativeID`: binding id plus the rendered revision (applied-offer marker)
const slotMarkedNativeId = (
  instanceId: string,
  attachSeq: number,
  revision: number,
): string => `${slotNativeId(instanceId, attachSeq)}:${revision}`;

const omit = <T,>(
  map: Readonly<Record<string, T>>,
  key: string,
): Record<string, T> => {
  const { [key]: _omitted, ...rest } = map;
  return rest;
};

/**
 * Applies a live record: accepted only when its revision is newer than both
 * the replay cursor and the last revision of the same instance.
 * @internal
 */
export function applyLiveRecord(
  state: CustomElementsState,
  record: CustomElementRecord,
): CustomElementsState {
  const id = record.instance_id;
  const last = state.revisions[id];
  if (state.cursor !== null && record.revision <= state.cursor) return state;
  if (last !== undefined && record.revision <= last) return state;

  return {
    cursor: state.cursor,
    records: record.attached
      ? { ...state.records, [id]: record }
      : omit(state.records, id),
    revisions: { ...state.revisions, [id]: record.revision },
  };
}

/**
 * Applies the replay: authoritative up to `cursor`, live records and
 * tombstones newer than it survive. A replay older than the applied cursor
 * is ignored.
 * @internal
 */
export function applyReplay(
  state: CustomElementsState,
  replay: FlowViewSyncResult,
): CustomElementsState {
  const { cursor } = replay;
  if (state.cursor !== null && cursor < state.cursor) return state;
  let records: Record<string, CustomElementRecord> = {};
  replay.records.forEach(record => {
    if (record.attached) records[record.instance_id] = record;
  });

  const revisions: Record<string, number> = {};
  Object.entries(state.revisions).forEach(([id, revision]) => {
    if (revision <= cursor) return;
    revisions[id] = revision;
    const live = state.records[id];
    records = live ? { ...records, [id]: live } : omit(records, id);
  });

  return { cursor, records, revisions };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJson = (raw: unknown): unknown => {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const parseSnapshot = (value: unknown): CustomElementSnapshot | undefined => {
  if (!isObject(value)) return undefined;
  const { payload, strings, bindings, assets } = value;
  return {
    payload: typeof payload === 'string' ? payload : null,
    strings: (isObject(strings)
      ? strings
      : {}) as CustomElementSnapshot['strings'],
    bindings: isObject(bindings) ? bindings : {},
    assets: (isObject(assets) ? assets : {}) as CustomElementSnapshot['assets'],
  };
};

const isPositiveInt = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

const isOfferWidth = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === 'number' && Number.isFinite(value) && value >= 0);

// Invalid constraints are treated as absent (unknown offer)
const parseConstraints = (
  value: unknown,
): CustomElementOfferConstraints | undefined => {
  if (!isObject(value) || !isOfferWidth(value['max_width'])) return undefined;
  const proposedHeight = value['proposed_height'];
  return {
    max_width: value['max_width'],
    ...(isOfferWidth(proposedHeight) && { proposed_height: proposedHeight }),
  };
};

/** @internal */
export function parseRecord(raw: unknown): CustomElementRecord | null {
  const value = parseJson(raw);
  if (!isObject(value)) return null;
  const { view_id, instance_id, custom_id, custom_type } = value;
  const { revision, attached, attach_seq, snapshot, constraints, direction } =
    value;
  if (
    typeof view_id !== 'string' ||
    typeof instance_id !== 'string' ||
    instance_id === '' ||
    typeof custom_id !== 'string' ||
    typeof custom_type !== 'string' ||
    !isPositiveInt(revision) ||
    typeof attached !== 'boolean' ||
    !isPositiveInt(attach_seq)
  ) {
    return null;
  }
  const parsedSnapshot = parseSnapshot(snapshot);
  const parsedConstraints = parseConstraints(constraints);
  if (constraints !== undefined && !parsedConstraints) {
    Log.warn(
      'parseRecord',
      () => 'Invalid custom element constraints, treated as absent',
      () => ({ instance_id, revision, constraints }),
    );
  }
  return {
    view_id,
    instance_id,
    custom_id,
    custom_type,
    revision,
    attached,
    attach_seq,
    ...(parsedSnapshot && { snapshot: parsedSnapshot }),
    ...(parsedConstraints && { constraints: parsedConstraints }),
    ...((direction === 'ltr' || direction === 'rtl') && { direction }),
  };
}

/** `rawPayload` as JSON; `null` when absent or not valid JSON. @internal */
export const parsePayload = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

// Looked up on use: the module must not be resolved at import
const nativeModule = () =>
  TurboModuleRegistry.get<NativeRNAdaptySpec>('RNAdapty');

// A complete replay of `viewId`: any malformed row rejects it as a whole.
// Native lists attached instances only
const parseReplay = (
  value: unknown,
  viewId: string,
): FlowViewSyncResult | string => {
  if (!isObject(value)) return 'not an object';
  if ('error' in value) return `error: ${String(value['error'])}`;
  const { records: rows, cursor } = value;
  if (!Array.isArray(rows)) return 'records is not an array';
  if (!Number.isSafeInteger(cursor) || (cursor as number) < 0) {
    return `invalid cursor ${String(cursor)}`;
  }
  const records: CustomElementRecord[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    const record = parseRecord(row);
    if (
      !record ||
      record.view_id !== viewId ||
      !record.attached ||
      record.revision > (cursor as number) ||
      ids.has(record.instance_id)
    ) {
      return `malformed record ${JSON.stringify(row)}`;
    }
    ids.add(record.instance_id);
    records.push(record);
  }
  return { records, cursor: cursor as number };
};

/**
 * Event barrier and replay of one configuration. Never rejects: resolves
 * `null` on any failure, an incomplete replay included.
 * @internal
 */
export async function flowViewSync(
  viewId: string,
): Promise<FlowViewSyncResult | null> {
  const log = new LogContext().bridge({ methodName: SYNC_METHOD });
  log.start(() => ({ viewId }));
  try {
    const module = nativeModule();
    if (!module) throw new Error('RNAdapty native module is not available');
    const response = await module.handle(SYNC_METHOD, {
      args: JSON.stringify({ view_id: viewId }),
    });
    const replay = parseReplay(parseJson(response), viewId);
    if (typeof replay === 'string') {
      throw new Error(`Unexpected ${SYNC_METHOD} response: ${replay}`);
    }
    log.success(() => ({ viewId, count: replay.records.length }));
    return replay;
  } catch (error) {
    log.failed(() => ({ viewId, error }));
    return null;
  }
}

async function sendCustomElementMessage(
  viewId: string,
  instanceId: string,
  attachSeq: number,
  message: AdaptyFlowMessage,
): Promise<boolean> {
  const log = new LogContext().bridge({ methodName: SEND_MESSAGE_METHOD });
  log.start(() => ({ viewId, instanceId, attachSeq }));
  try {
    const module = nativeModule();
    if (!module) throw new Error('RNAdapty native module is not available');
    const args = JSON.stringify({
      view_id: viewId,
      instance_id: instanceId,
      attach_seq: attachSeq,
      message,
    });
    const response = await module.handle(SEND_MESSAGE_METHOD, { args });
    const value = parseJson(response);
    const success = isObject(value) && value['success'] === true;
    log.success(() => ({ viewId, instanceId, success }));
    return success;
  } catch (error) {
    log.failed(() => ({ viewId, instanceId, error }));
    return false;
  }
}

// Ids of detached instances kept only as live revisions newer than the cursor
const countTombstones = ({ records, revisions }: CustomElementsState) =>
  Object.keys(revisions).filter(id => !(id in records)).length;

type Session = {
  id: string;
  elements: CustomElementsState;
};

// Elapsed-time clock for the pruning interval: wall-clock adjustments do not move it
const monotonicNow = (): number =>
  typeof performance === 'object' && typeof performance?.now === 'function'
    ? performance.now()
    : Date.now();

/**
 * When `enabled`, installs the custom element subscription and runs the
 * `flow_view_sync` barrier for `viewId`. Returns the element state once a
 * sync of this exact id resolved, `null` before that. When not `enabled`
 * (an ordinary flow) does nothing and returns `null`.
 *
 * State and readiness belong to `viewId`: a re-run of the effect with the same
 * id (StrictMode, `<Activity>` hidden → visible, Fast Refresh) keeps them and
 * merges its replay, so a mounted host stays mounted. Only a new id starts
 * from scratch. Callbacks of an ended setup are dropped.
 *
 * On iOS a hidden subtree deletes the native host and showing it creates a
 * new one under the same id. Native revisions and instance ids are
 * process-global and the sync cursor is the current counter, so the replay and
 * the new host's records replace the old instances without a reset here.
 *
 * Syncs go through one coordinator per effect run (`syncRef` while it is
 * active): at most one request in flight, calls meanwhile coalesce into one
 * more; a failed or older replay keeps the state and is retried after
 * `SYNC_RETRY_DELAYS_MS`, then rests for `SYNC_COOLDOWN_MS`.
 *
 * Call after the flow event subscription in the same component: effects run
 * in declaration order, so the sync goes out after both subscriptions.
 *
 * @internal
 */
export function useFlowViewSession(
  viewId: string,
  enabled: boolean,
  syncRef?: React.MutableRefObject<(() => void) | null>,
): CustomElementsState | null {
  const [session, setSession] = useState<Session | null>(null);
  const ownSyncRef = useRef<(() => void) | null>(null);
  const requestRef = syncRef ?? ownSyncRef;
  // Whether the active coordinator has a request in flight
  const syncBusyRef = useRef<(() => boolean) | null>(null);
  // Latest committed session: seeds the watermark of a same-id re-run
  const sessionRef = useRef<Session | null>(null);
  useEffect(() => {
    sessionRef.current = session;
  });

  useEffect(() => {
    if (!enabled) return;
    let active = true;

    const update = (
      reduce: (state: CustomElementsState) => CustomElementsState,
    ) =>
      setSession(prev => {
        const own = prev?.id === viewId ? prev : null;
        const base = own?.elements ?? EMPTY_CUSTOM_ELEMENTS_STATE;
        const next = reduce(base);
        if (own && next === base) return own;
        return { id: viewId, elements: next };
      });

    const subscription = $bridge.addRawEventListener(
      CUSTOM_ELEMENT_STATE_EVENT,
      (raw: unknown) => {
        if (!active) return;
        const record = parseRecord(raw);
        if (!record || record.view_id !== viewId) return;
        update(state => applyLiveRecord(state, record));
      },
    );

    const retained = sessionRef.current;
    let acceptedCursor =
      retained?.id === viewId ? retained.elements.cursor : null;
    let phase: 'idle' | 'inFlight' | 'backoff' | 'cooldown' = 'idle';
    let demand = false;
    let retryIndex = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const arm = (delay: number, fire: () => void) => {
      timer = setTimeout(() => {
        timer = undefined;
        if (active) fire();
      }, delay);
    };

    const start = () => {
      phase = 'inFlight';
      void flowViewSync(viewId).then(settle);
    };

    // Serves a call that arrived meanwhile, otherwise goes idle
    const resume = () => {
      if (demand) {
        demand = false;
        start();
      } else {
        phase = 'idle';
      }
    };

    const settle = (replay: FlowViewSyncResult | null) => {
      if (!active) return;
      // Advanced before the update commits: a lower reply in between fails
      if (
        replay &&
        (acceptedCursor === null || replay.cursor >= acceptedCursor)
      ) {
        acceptedCursor = replay.cursor;
        update(state => applyReplay(state, replay));
        retryIndex = 0;
        resume();
        return;
      }

      // First-sync fallback: release the gate, keep live records
      update(state =>
        state.cursor === null
          ? applyReplay(state, { records: [], cursor: 0 })
          : state,
      );
      demand = false;
      const delay = SYNC_RETRY_DELAYS_MS[retryIndex];
      if (delay !== undefined) {
        retryIndex += 1;
        phase = 'backoff';
        arm(delay, start);
        return;
      }
      Log.warn(
        'useFlowViewSession',
        () => `${SYNC_METHOD} keeps failing, retrying after a cool-down`,
        () => ({ viewId, cooldownMs: SYNC_COOLDOWN_MS }),
      );
      phase = 'cooldown';
      arm(SYNC_COOLDOWN_MS, () => {
        retryIndex = 0;
        resume();
      });
    };

    const requestSync = () => {
      if (!active) return;
      if (phase === 'idle') start();
      else if (phase === 'inFlight' || phase === 'cooldown') demand = true;
      // backoff: the armed retry consumes the call
    };

    const busy = () => phase === 'inFlight';
    requestRef.current = requestSync;
    syncBusyRef.current = busy;
    requestSync();

    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
      if (requestRef.current === requestSync) requestRef.current = null;
      if (syncBusyRef.current === busy) syncBusyRef.current = null;
      subscription.remove();
    };
  }, [viewId, enabled, requestRef]);

  // Tombstone pruning: a resync whose cursor covers them drops them. Not a
  // hard cap: while syncs fail, tombstones keep accumulating
  const pruneAtRef = useRef<{ id: string; at: number } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Reads the committed state: also called by the trailing timer
    const check = () => {
      const current = sessionRef.current;
      // Skipped until the initial sync resolves: it prunes them itself
      if (current?.id !== viewId || current.elements.cursor === null) return;
      if (countTombstones(current.elements) <= TOMBSTONE_RESYNC_THRESHOLD) {
        return;
      }
      const last = pruneAtRef.current;
      const wait =
        last?.id === viewId
          ? last.at + TOMBSTONE_RESYNC_MIN_INTERVAL_MS - monotonicNow()
          : 0;
      // Not queued behind a request in flight: a covering reply commits and
      // re-runs this effect, which cancels the re-check below
      if (wait <= 0 && !syncBusyRef.current?.()) {
        pruneAtRef.current = { id: viewId, at: monotonicNow() };
        requestRef.current?.();
      }
      // One re-check while above the threshold: a failed reply commits nothing
      timer = setTimeout(
        () => {
          timer = undefined;
          check();
        },
        wait > 0 ? wait : TOMBSTONE_RESYNC_MIN_INTERVAL_MS,
      );
    };
    check();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [viewId, enabled, session, requestRef]);

  return enabled && session?.id === viewId && session.elements.cursor !== null
    ? session.elements
    : null;
}

type RenderableRecord = CustomElementRecord & {
  snapshot: CustomElementSnapshot;
  constraints: CustomElementOfferConstraints;
};

type SlotProps = {
  viewId: string;
  record: RenderableRecord;
  Component: React.ComponentType<AdaptyCustomElementProps> | undefined;
};

const CustomElementSlot = memo<SlotProps>(({ viewId, record, Component }) => {
  const { instance_id, attach_seq, custom_id, custom_type, snapshot } = record;
  const { revision, direction } = record;
  const maxWidth = record.constraints.max_width ?? undefined;
  // Memoised by value: snapshot-only revisions keep the identity
  const constraints = useMemo(() => ({ maxWidth }), [maxWidth]);
  const rawPayload = snapshot.payload;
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
      return sendCustomElementMessage(viewId, instance_id, attach_seq, message);
    },
    [viewId, instance_id, attach_seq],
  );

  // Hugs its content: no width or height, only the offered cap
  const style: ViewStyle = {
    position: 'absolute',
    start: 0,
    top: 0,
    ...(maxWidth !== undefined && { maxWidth }),
    ...(direction && { direction }),
  };

  return (
    <View
      nativeID={slotMarkedNativeId(instance_id, attach_seq, revision)}
      collapsable={false}
      style={style}
    >
      {Component ? (
        <Component
          constraints={constraints}
          id={custom_id}
          type={custom_type}
          payload={payload}
          rawPayload={rawPayload}
          strings={snapshot.strings}
          bindings={snapshot.bindings}
          assets={snapshot.assets}
          sendMessage={sendMessage}
        />
      ) : null}
    </View>
  );
});

CustomElementSlot.displayName = 'CustomElementSlot';

// Render gate: no slot until the first offer is published
const isRenderable = (
  record: CustomElementRecord,
): record is RenderableRecord =>
  record.snapshot !== undefined && record.constraints !== undefined;

/**
 * Renders a slot per attached instance with a snapshot and an offer; the
 * native view adopts it by `nativeID`. Every attach (`attach_seq`) remounts
 * the slot; other revisions only update it.
 *
 * @internal
 */
export const CustomElementSlots: React.FC<{
  viewId: string;
  elements: CustomElementsState;
  components: AdaptyCustomElements;
}> = ({ viewId, elements, components }) => (
  <>
    {Object.values(elements.records).map(record => {
      if (!record.attached || !isRenderable(record)) return null;
      return (
        <CustomElementSlot
          key={slotNativeId(record.instance_id, record.attach_seq)}
          viewId={viewId}
          record={record}
          Component={components[record.custom_type]}
        />
      );
    })}
  </>
);
