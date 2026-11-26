import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { TurboModuleRegistry, View, type ViewStyle } from 'react-native';
import { $bridge } from '@/bridge';
import { Log, LogContext } from '@/logger';
import type { Spec as NativeRNAdaptySpec } from '@/specs/NativeRNAdapty';

// POC: custom elements of an embedded flow rendered by React Native.

/**
 * A JSON object, e.g. a message a custom element sends to the flow script.
 * @public
 */
export type AdaptyJsonObject = { [key: string]: unknown };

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
   * Width limit in dp: the element is never laid out wider.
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
   * Resolves `true` when the SDK context of the active slot took the message,
   * `false` after the slot mount ended or on any failure.
   */
  sendMessage: (message: AdaptyJsonObject) => Promise<boolean>;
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
const EMPTY_SYNC: FlowViewSyncResult = { records: [], cursor: 0 };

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
 * tombstones newer than it survive.
 * @internal
 */
export function applyReplay(
  state: CustomElementsState,
  replay: FlowViewSyncResult,
): CustomElementsState {
  const { cursor } = replay;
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
    typeof custom_id !== 'string' ||
    typeof custom_type !== 'string' ||
    typeof revision !== 'number' ||
    typeof attached !== 'boolean' ||
    typeof attach_seq !== 'number'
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

/**
 * Event barrier and replay of one configuration. Never rejects: any failure
 * resolves an empty replay so the host still mounts.
 * @internal
 */
export async function flowViewSync(
  viewId: string,
): Promise<FlowViewSyncResult> {
  const log = new LogContext().bridge({ methodName: SYNC_METHOD });
  log.start(() => ({ viewId }));
  try {
    const module = nativeModule();
    if (!module) throw new Error('RNAdapty native module is not available');
    const response = await module.handle(SYNC_METHOD, {
      args: JSON.stringify({ view_id: viewId }),
    });
    const value = parseJson(response);
    if (
      !isObject(value) ||
      !Array.isArray(value['records']) ||
      typeof value['cursor'] !== 'number'
    ) {
      throw new Error(
        `Unexpected ${SYNC_METHOD} response: ${String(response)}`,
      );
    }
    const records = value['records']
      .map(parseRecord)
      .filter(
        (record): record is CustomElementRecord =>
          record !== null && record.view_id === viewId,
      );
    log.success(() => ({ viewId, count: records.length }));
    return { records, cursor: value['cursor'] };
  } catch (error) {
    log.failed(() => ({ viewId, error }));
    return EMPTY_SYNC;
  }
}

async function sendCustomElementMessage(
  viewId: string,
  instanceId: string,
  attachSeq: number,
  message: AdaptyJsonObject,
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

type Session = {
  id: string;
  elements: CustomElementsState;
};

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
 * Call after the flow event subscription in the same component: effects run
 * in declaration order, so the sync goes out after both subscriptions.
 *
 * @internal
 */
export function useFlowViewSession(
  viewId: string,
  enabled: boolean,
): CustomElementsState | null {
  const [session, setSession] = useState<Session | null>(null);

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

    void flowViewSync(viewId).then(replay => {
      if (active) update(state => applyReplay(state, replay));
    });

    return () => {
      active = false;
      subscription.remove();
    };
  }, [viewId, enabled]);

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

  // The slot mount bounds sendMessage: false once it ended. Starts true so
  // child mount effects (run before this one) can already send
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sendMessage = useCallback(
    async (message: AdaptyJsonObject): Promise<boolean> => {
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
