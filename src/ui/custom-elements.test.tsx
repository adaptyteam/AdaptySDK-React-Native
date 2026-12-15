import React, { useEffect, useLayoutEffect } from 'react';
import { TurboModuleRegistry, View } from 'react-native';
import renderer, {
  act,
  ReactTestInstance,
  ReactTestRenderer,
} from 'react-test-renderer';
import type { AdaptyFlow } from '@/types';
import type {
  AdaptyCustomElementProps,
  AdaptyCustomElements,
  CustomElementRecord,
  CustomElementsState,
} from './custom-elements';
import type {
  AdaptyFlowMessageValue,
  NativeAdaptyFlowViewProps,
} from './types';
import { Log, LogScope } from '@/logger';

jest.mock('@/coders/factory', () => ({
  coderFactory: {
    createFlowCoder: () => ({
      encode: (flow: { id: string; version: number }) => ({ ...flow }),
    }),
    createUiCreateFlowViewParamsCoder: () => ({
      encode: (params: Record<string, unknown>) => ({ ...params }),
    }),
  },
}));

jest.mock('@/utils', () => ({
  ...jest.requireActual('@/utils'),
  shouldEnableMock: () => false,
}));

jest.mock('./native-components', () => ({
  AdaptyFlowViewHost: 'AdaptyFlowView',
}));

type Listener = (data: unknown) => void;
const mockListeners = new Map<string, Set<Listener>>();
const mockLog: string[] = [];

jest.mock('@/bridge', () => {
  const add = (event: string, cb: (data: unknown) => void) => {
    mockLog.push(`subscribe:${event}`);
    const set = mockListeners.get(event) ?? new Set();
    mockListeners.set(event, set);
    set.add(cb);
    return {
      remove: () => {
        mockLog.push(`unsubscribe:${event}`);
        set.delete(cb);
      },
    };
  };
  return { $bridge: { addEventListener: add, addRawEventListener: add } };
});

import { AdaptyFlowView } from './AdaptyFlowView';
import {
  applyLiveRecord,
  applyReplay,
  CUSTOM_ELEMENT_STATE_EVENT,
  EMPTY_CUSTOM_ELEMENTS_STATE,
  parseRecord,
  SYNC_COOLDOWN_MS,
  SYNC_RETRY_DELAYS_MS,
  TOMBSTONE_RESYNC_MIN_INTERVAL_MS,
  TOMBSTONE_RESYNC_THRESHOLD,
  useFlowViewSession,
} from './custom-elements';

type Deferred = {
  viewId: string;
  resolve: (response: string) => void;
  reject: (error: unknown) => void;
};

let syncCalls: Deferred[];
let sendResponse: () => Promise<string>;
const mockHandle = jest.fn(
  (method: string, params: { args: string }): Promise<string> => {
    const args = JSON.parse(params.args) as Record<string, unknown>;
    mockLog.push(`handle:${method}`);
    if (method === 'flow_view_sync') {
      return new Promise((resolve, reject) => {
        syncCalls.push({ viewId: args['view_id'] as string, resolve, reject });
      });
    }
    return sendResponse();
  },
);
const getModule = TurboModuleRegistry.get as jest.Mock;

const flowA = (): AdaptyFlow =>
  ({ id: 'a', version: 1 }) as unknown as AdaptyFlow;
const flowB = (): AdaptyFlow =>
  ({ id: 'b', version: 1 }) as unknown as AdaptyFlow;

let rendered: AdaptyCustomElementProps[];
let mounts: number;
const Card: React.FC<AdaptyCustomElementProps> = props => {
  rendered.push(props);
  useEffect(() => {
    mounts += 1;
  }, []);
  return <View />;
};
const CARDS: AdaptyCustomElements = { card: Card };

let tree: ReactTestRenderer | undefined;

const render = async (element: React.ReactElement) => {
  await act(async () => {
    if (tree) tree.update(element);
    else tree = renderer.create(element);
  });
};

const flush = () => act(async () => {});

const hosts = () => tree!.root.findAllByType('AdaptyFlowView' as never);
const hostProps = () => hosts()[0]!.props as NativeAdaptyFlowViewProps;
const viewId = () => hostProps().viewId;

const slotNodes = (): ReactTestInstance[] =>
  tree!.root.findAll(
    node =>
      node.type === ('View' as never) &&
      typeof node.props['nativeID'] === 'string',
  );
const nativeIds = () =>
  slotNodes().map(node => node.props['nativeID'] as string);
// Binding part of nativeID (the React key), without the revision marker
const slotKeys = () =>
  nativeIds().map(id => id.split(':').slice(0, 3).join(':'));
const lastProps = () => rendered[rendered.length - 1]!;

const resolveSync = async (
  index: number,
  records: Partial<CustomElementRecord>[] = [],
  cursor = 0,
) => {
  const call = syncCalls[index]!;
  await act(async () => {
    call.resolve(
      JSON.stringify({
        records: records.map(r => record({ view_id: call.viewId, ...r })),
        cursor,
      }),
    );
  });
};

let currentViewId = '';
const record = (
  overrides: Partial<CustomElementRecord> = {},
): CustomElementRecord => ({
  view_id: currentViewId,
  instance_id: 'i1',
  custom_id: 'c1',
  custom_type: 'card',
  revision: 1,
  attached: true,
  attach_seq: 1,
  snapshot: { payload: null, strings: {}, bindings: {}, assets: {} },
  constraints: { max_width: 100 },
  direction: 'ltr',
  ...overrides,
});

const emit = async (...records: Partial<CustomElementRecord>[]) => {
  await act(async () => {
    records.forEach(r => {
      const raw = JSON.stringify(record(r));
      mockListeners.get(CUSTOM_ELEMENT_STATE_EVENT)?.forEach(cb => cb(raw));
    });
  });
};

const listenerCount = (event: string) => mockListeners.get(event)?.size ?? 0;

// Mounts a map configuration and resolves its sync with the given replay
const mountWithReplay = async (
  records: Partial<CustomElementRecord>[] = [],
  cursor = 0,
  element = (
    <AdaptyFlowView
      params={{ preferredLocales: [] }}
      flow={flowA()}
      customElements={CARDS}
    />
  ),
) => {
  await render(element);
  currentViewId = syncCalls[syncCalls.length - 1]!.viewId;
  await resolveSync(syncCalls.length - 1, records, cursor);
};

beforeEach(() => {
  tree = undefined;
  syncCalls = [];
  rendered = [];
  mounts = 0;
  mockListeners.clear();
  mockLog.length = 0;
  mockHandle.mockClear();
  sendResponse = async () => JSON.stringify({ success: true });
  getModule.mockImplementation(() => ({ handle: mockHandle }));
});

afterEach(async () => {
  if (tree) await act(async () => tree!.unmount());
});

describe('custom element reducer', () => {
  const state = (overrides: Partial<CustomElementsState> = {}) => ({
    ...EMPTY_CUSTOM_ELEMENTS_STATE,
    ...overrides,
  });

  it('drops a live attach missed by an empty replay and ignores it later', () => {
    const live = applyLiveRecord(state(), record({ revision: 2 }));
    expect(Object.keys(live.records)).toEqual(['i1']);

    const replayed = applyReplay(live, { records: [], cursor: 5 });
    expect(replayed.records).toEqual({});
    expect(replayed.revisions).toEqual({});

    expect(applyLiveRecord(replayed, record({ revision: 4 }))).toBe(replayed);
  });

  it('ignores a replay older than the applied cursor', () => {
    const s = applyReplay(state(), {
      records: [record({ revision: 8 })],
      cursor: 10,
    });
    expect(applyReplay(s, { records: [], cursor: 9 })).toBe(s);
  });

  it('keeps per-instance thresholds: other instances do not move them', () => {
    let s = applyReplay(state(), { records: [], cursor: 10 });
    s = applyLiveRecord(s, record({ instance_id: 'i2', revision: 20 }));
    s = applyLiveRecord(s, record({ instance_id: 'i1', revision: 11 }));
    expect(Object.keys(s.records).sort()).toEqual(['i1', 'i2']);
  });

  it('keeps only tombstones newer than the replay', () => {
    let s = applyLiveRecord(state(), record({ revision: 3, attached: false }));
    s = applyLiveRecord(
      s,
      record({ instance_id: 'i2', revision: 8, attached: false }),
    );
    s = applyReplay(s, {
      records: [record({ revision: 2 }), record({ instance_id: 'i2' })],
      cursor: 5,
    });
    expect(Object.keys(s.records)).toEqual(['i1']);
    expect(s.revisions).toEqual({ i2: 8 });
  });

  // iOS deletes and recreates the native host under the same viewId when the
  // subtree is hidden. Counters are process-global: old host 1 used revisions
  // 1–2 and its close() tombstone took 3; the new host opens instance 2 at 4–5
  describe('recreated native host under the same viewId', () => {
    const NEW_ATTACH = { instance_id: '2', custom_id: 'c1', revision: 4 };
    const NEW_LAYOUT = {
      ...NEW_ATTACH,
      revision: 5,
      constraints: { max_width: 402 },
    };

    // Old host: replayed attach, then a live layout change
    const oldHostState = () =>
      applyLiveRecord(
        applyReplay(state(), {
          records: [record({ instance_id: '1', revision: 1 })],
          cursor: 1,
        }),
        record({
          instance_id: '1',
          revision: 2,
          constraints: { max_width: 402 },
        }),
      );

    it('tombstone missed, replay before the new host opens: drops the old instance, accepts the new one', () => {
      let s = applyReplay(oldHostState(), { records: [], cursor: 3 });
      expect(s).toEqual({ cursor: 3, records: {}, revisions: {} });

      s = applyLiveRecord(s, record(NEW_ATTACH));
      s = applyLiveRecord(s, record(NEW_LAYOUT));
      expect(Object.keys(s.records)).toEqual(['2']);
      expect(s.records['2']).toMatchObject({
        revision: 5,
        constraints: { max_width: 402 },
      });
    });

    it('tombstone missed, new host emits before the replay: the replay with the global cursor drops the old instance', () => {
      let s = applyLiveRecord(oldHostState(), record(NEW_ATTACH));
      s = applyLiveRecord(s, record(NEW_LAYOUT));
      // Stale record stays until the replay
      expect(Object.keys(s.records).sort()).toEqual(['1', '2']);

      s = applyReplay(s, { records: [record(NEW_LAYOUT)], cursor: 5 });
      expect(Object.keys(s.records)).toEqual(['2']);
      expect(s.revisions).toEqual({});
    });

    it('new host events emitted before the subscription come with the replay', () => {
      const s = applyReplay(oldHostState(), {
        records: [record(NEW_LAYOUT)],
        cursor: 5,
      });
      expect(Object.keys(s.records)).toEqual(['2']);
      expect(applyLiveRecord(s, record(NEW_ATTACH))).toBe(s);
    });

    it('tombstone delivered live (no resync): removes the old instance, accepts the new one', () => {
      let s = applyLiveRecord(
        oldHostState(),
        record({ instance_id: '1', revision: 3, attached: false }),
      );
      expect(s.records).toEqual({});
      s = applyLiveRecord(s, record(NEW_ATTACH));
      expect(Object.keys(s.records)).toEqual(['2']);
      expect(s.revisions).toEqual({ '1': 3, '2': 4 });
    });

    it('relies on global counters: a host that restarted them is ignored', () => {
      // Pre-global behaviour observed on iOS: instance 1, revisions 1–2 again.
      // Native now never sends cursor 0; the same shape is the JS failed-sync fallback
      const s = applyReplay(oldHostState(), { records: [], cursor: 0 });
      expect(Object.keys(s.records)).toEqual(['1']);
      expect(
        applyLiveRecord(s, record({ instance_id: '1', revision: 1 })),
      ).toBe(s);
    });

    it('accepts later records when the global cursor is far past this view', () => {
      // Other views moved the global counter meanwhile
      let s = applyReplay(oldHostState(), {
        records: [record(NEW_LAYOUT)],
        cursor: 40,
      });
      expect(Object.keys(s.records)).toEqual(['2']);
      expect(applyLiveRecord(s, record({ ...NEW_LAYOUT, revision: 40 }))).toBe(
        s,
      );

      s = applyLiveRecord(
        s,
        record({
          ...NEW_LAYOUT,
          revision: 41,
          constraints: { max_width: 300 },
        }),
      );
      expect(s.records['2']).toMatchObject({
        revision: 41,
        constraints: { max_width: 300 },
      });
      s = applyLiveRecord(
        s,
        record({ instance_id: '2', revision: 42, attached: false }),
      );
      expect(s.records).toEqual({});
    });
  });
});

describe('custom elements of AdaptyFlowView', () => {
  it('mounts the host after the subscriptions and the sync of its id', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );

    expect(hosts()).toHaveLength(0);
    expect(
      mockLog.indexOf(`subscribe:${CUSTOM_ELEMENT_STATE_EVENT}`),
    ).toBeLessThan(mockLog.indexOf('handle:flow_view_sync'));
    expect(mockLog.indexOf('subscribe:flow_view_did_appear')).toBeLessThan(
      mockLog.indexOf('handle:flow_view_sync'),
    );

    currentViewId = syncCalls[0]!.viewId;
    await resolveSync(0);
    expect(hosts()).toHaveLength(1);
    expect(viewId()).toBe(currentViewId);
  });

  it('replays events emitted before the subscription and keeps newer live ones', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    currentViewId = syncCalls[0]!.viewId;
    // Live record newer than the replay cursor, delivered before the replay
    await emit({ instance_id: 'i2', custom_id: 'c2', revision: 4 });
    expect(hosts()).toHaveLength(0);

    await resolveSync(0, [{ revision: 2 }], 3);
    expect(slotKeys().sort()).toEqual([
      'adapty-custom-element:i1:1',
      'adapty-custom-element:i2:1',
    ]);
  });

  it('survives a StrictMode double effect: the stale sync is ignored', async () => {
    await act(async () => {
      tree = renderer.create(
        <React.StrictMode>
          <AdaptyFlowView
            params={{ preferredLocales: [] }}
            flow={flowA()}
            customElements={CARDS}
          />
        </React.StrictMode>,
      );
    });

    expect(syncCalls).toHaveLength(2);
    expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(1);
    currentViewId = syncCalls[1]!.viewId;

    await resolveSync(0, [{ instance_id: 'stale' }], 1);
    expect(hosts()).toHaveLength(0);

    await resolveSync(1, [{ instance_id: 'fresh' }], 1);
    expect(slotKeys()).toEqual(['adapty-custom-element:fresh:1']);
  });

  describe('same-id resubscribe (<Activity> hidden → visible)', () => {
    const view = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}>
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
        />
      </React.Activity>
    );
    // A placeholder flip would unmount the slot and its component state
    let cardInits: number;
    const StatefulCard: React.FC<AdaptyCustomElementProps> = () => {
      React.useState(() => {
        cardInits += 1;
      });
      return <View />;
    };
    const statefulView = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}>
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={{ card: StatefulCard }}
        />
      </React.Activity>
    );

    beforeEach(() => {
      cardInits = 0;
    });

    it('keeps the host when a live record arrives before the delayed replay', async () => {
      await render(statefulView('visible'));
      currentViewId = syncCalls[0]!.viewId;
      await resolveSync(0, [{ revision: 1 }], 1);
      expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
      expect(cardInits).toBe(1);

      await render(statefulView('hidden'));
      expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(0);
      await render(statefulView('visible'));
      expect(syncCalls).toHaveLength(2);
      expect(syncCalls[1]!.viewId).toBe(currentViewId);

      // Live record between the new subscription and its replay
      await emit({ instance_id: 'i2', custom_id: 'c2', revision: 3 });
      expect(hosts()).toHaveLength(1);
      expect(slotKeys().sort()).toEqual([
        'adapty-custom-element:i1:1',
        'adapty-custom-element:i2:1',
      ]);

      await resolveSync(1, [{ revision: 1 }], 2);
      expect(hosts()).toHaveLength(1);
      expect(viewId()).toBe(currentViewId);
      expect(slotKeys().sort()).toEqual([
        'adapty-custom-element:i1:1',
        'adapty-custom-element:i2:1',
      ]);
      expect(cardInits).toBe(2);
    });

    it('keeps the host across hide/show and applies the new replay as authoritative', async () => {
      await mountWithReplay([{ revision: 1 }], 1, view('visible'));
      const id = viewId();

      await render(view('hidden'));
      await render(view('visible'));
      expect(hosts()).toHaveLength(1);
      expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);

      // Detached while hidden: the replay is authoritative up to its cursor
      await resolveSync(1, [{ instance_id: 'i3', custom_id: 'c3' }], 4);
      expect(viewId()).toBe(id);
      expect(slotKeys()).toEqual(['adapty-custom-element:i3:1']);

      // Thresholds keep working against the new cursor
      await emit({ instance_id: 'i1', revision: 4 });
      expect(slotKeys()).toEqual(['adapty-custom-element:i3:1']);
      await emit({ instance_id: 'i1', revision: 5 });
      expect(slotKeys().sort()).toEqual([
        'adapty-custom-element:i1:1',
        'adapty-custom-element:i3:1',
      ]);
    });

    it('drops a late replay of the setup that ended while hidden', async () => {
      await render(view('visible'));
      currentViewId = syncCalls[0]!.viewId;
      await render(view('hidden'));
      await render(view('visible'));
      expect(syncCalls).toHaveLength(2);

      await resolveSync(1, [{ instance_id: 'fresh' }], 2);
      expect(slotKeys()).toEqual(['adapty-custom-element:fresh:1']);

      await resolveSync(0, [{ instance_id: 'stale' }], 1);
      expect(hosts()).toHaveLength(1);
      expect(slotKeys()).toEqual(['adapty-custom-element:fresh:1']);
    });
  });

  // iOS: a hidden subtree deletes the native host, showing it creates a new
  // one under the same viewId. Global counters: old instance 1 at revisions
  // 1–2, its close() tombstone at 3, the new host's instance 2 at 4–5
  describe('native host recreated under the same viewId', () => {
    const OLD_SLOT = 'adapty-custom-element:1:1';
    const NEW_SLOT = 'adapty-custom-element:2:1';
    const view = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}>
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
        />
      </React.Activity>
    );
    const openOldHost = async (element: React.ReactElement) => {
      await mountWithReplay([{ instance_id: '1', revision: 1 }], 1, element);
      await emit({
        instance_id: '1',
        revision: 2,
        constraints: { max_width: 402 },
      });
      expect(slotKeys()).toEqual([OLD_SLOT]);
      expect(mounts).toBe(1);
    };
    const tombstone = () =>
      emit({ instance_id: '1', revision: 3, attached: false });
    const openNewHost = () =>
      emit(
        { instance_id: '2', revision: 4 },
        { instance_id: '2', revision: 5, constraints: { max_width: 402 } },
      );

    it('<Activity>: tombstone missed, replay before the new host opens', async () => {
      await openOldHost(view('visible'));
      const id = viewId();

      await render(view('hidden'));
      await tombstone(); // no listener while hidden
      await render(view('visible'));
      expect(syncCalls).toHaveLength(2);
      expect(slotKeys()).toEqual([OLD_SLOT]);
      const shownMounts = mounts; // <Activity> re-runs effects on show

      await resolveSync(1, [], 3);
      expect(slotKeys()).toEqual([]);

      await openNewHost();
      expect(hosts()).toHaveLength(1);
      expect(viewId()).toBe(id);
      expect(slotKeys()).toEqual([NEW_SLOT]);
      expect(mounts).toBe(shownMounts + 1);
      expect(slotNodes()[0]!.props['style']).toMatchObject({ maxWidth: 402 });
    });

    it('<Activity>: new host opens before the replay resolves', async () => {
      await openOldHost(view('visible'));

      await render(view('hidden'));
      await tombstone();
      await render(view('visible'));
      const shownMounts = mounts;
      await openNewHost();
      expect(slotKeys().sort()).toEqual([OLD_SLOT, NEW_SLOT]);

      await resolveSync(
        1,
        [{ instance_id: '2', revision: 5, constraints: { max_width: 402 } }],
        5,
      );
      expect(hosts()).toHaveLength(1);
      expect(slotKeys()).toEqual([NEW_SLOT]);
      expect(mounts).toBe(shownMounts + 1);
    });

    it('<Activity>: new host events before the subscription arrive with the replay', async () => {
      await openOldHost(view('visible'));

      await render(view('hidden'));
      await tombstone();
      await openNewHost(); // also missed
      await render(view('visible'));

      await resolveSync(
        1,
        [{ instance_id: '2', revision: 5, constraints: { max_width: 402 } }],
        5,
      );
      expect(slotKeys()).toEqual([NEW_SLOT]);
    });

    it('without an effect re-run (display: none): live tombstone and new records', async () => {
      await openOldHost(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
        />,
      );
      const host = hosts()[0];
      const id = viewId();

      await tombstone();
      expect(slotKeys()).toEqual([]);
      await openNewHost();
      expect(hosts()).toHaveLength(1);
      expect(hosts()[0]).toBe(host);
      expect(viewId()).toBe(id);
      expect(slotKeys()).toEqual([NEW_SLOT]);
      expect(syncCalls).toHaveLength(1);
      expect(mounts).toBe(2);
    });
  });

  it('does not re-serialise flowJson for element updates', async () => {
    await mountWithReplay([{ revision: 1 }], 1);
    const { flowJson } = hostProps();
    const stringify = jest.spyOn(JSON, 'stringify');

    await emit({ revision: 2, constraints: { max_width: 200 } });
    expect(rendered.length).toBeGreaterThan(0);
    expect(
      stringify.mock.calls.filter(
        ([value]) => Array.isArray(value) && value[0] === flowJson,
      ),
    ).toHaveLength(0);
    stringify.mockRestore();
  });

  it('removes a slot whose detach was missed and ignores an old attach after an empty replay', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    currentViewId = syncCalls[0]!.viewId;
    await emit({ revision: 2 });
    await resolveSync(0, [], 5);
    expect(slotKeys()).toEqual([]);

    await emit({ revision: 4 });
    expect(slotKeys()).toEqual([]);

    await emit({ revision: 6 });
    expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
  });

  it('ignores an attach older than the tombstone of the same instance', async () => {
    await mountWithReplay([], 10);
    await emit({ revision: 12, attached: false, attach_seq: 2 });
    await emit({ revision: 11, attached: true, attach_seq: 2 });
    expect(slotKeys()).toEqual([]);
  });

  it('applies an offer that arrived before the replay with the first snapshot', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    currentViewId = syncCalls[0]!.viewId;
    await emit({ revision: 5, constraints: { max_width: 240 } });
    await resolveSync(0, [{ revision: 3, constraints: undefined }], 4);

    expect(slotNodes()[0]!.props['style']).toEqual({
      position: 'absolute',
      start: 0,
      top: 0,
      maxWidth: 240,
      direction: 'ltr',
    });
    expect(slotNodes()[0]!.props['collapsable']).toBe(false);
  });

  it('drops a replayed instance whose tombstone arrived first', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    currentViewId = syncCalls[0]!.viewId;
    await emit({ revision: 4, attached: false });
    await resolveSync(0, [{ revision: 3 }], 3);
    expect(slotKeys()).toEqual([]);
  });

  it('renders a slot only for an attached record with a snapshot', async () => {
    await mountWithReplay([{ revision: 1, snapshot: undefined }], 1);
    expect(slotKeys()).toEqual([]);
    await emit({ revision: 2 });
    expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
  });

  it('ignores records of another view', async () => {
    await mountWithReplay([], 0);
    await emit({ view_id: 'other:0', revision: 1 });
    expect(slotKeys()).toEqual([]);
  });

  it('remounts on detach → attach in one batch and keeps two instances of one custom_id apart', async () => {
    await mountWithReplay(
      [{ revision: 1 }, { instance_id: 'i2', revision: 2 }],
      2,
    );
    expect(slotKeys().sort()).toEqual([
      'adapty-custom-element:i1:1',
      'adapty-custom-element:i2:1',
    ]);
    expect(mounts).toBe(2);

    await emit(
      { revision: 3, attached: false },
      { revision: 4, attached: true, attach_seq: 2 },
    );
    expect(slotKeys().sort()).toEqual([
      'adapty-custom-element:i1:2',
      'adapty-custom-element:i2:1',
    ]);
    expect(mounts).toBe(3);
  });

  it('passes the record to the component and parses the payload once per rawPayload', async () => {
    await mountWithReplay(
      [
        {
          custom_id: 'review',
          snapshot: {
            payload: '{"stars":5}',
            strings: { title: 'Hi' },
            bindings: { count: 1 },
            assets: { bg: { type: 'color', value: '#fff' } },
          },
        },
      ],
      1,
    );
    const first = lastProps();
    expect(first).toMatchObject({
      id: 'review',
      type: 'card',
      payload: { stars: 5 },
      rawPayload: '{"stars":5}',
      strings: { title: 'Hi' },
      bindings: { count: 1 },
      assets: { bg: { type: 'color', value: '#fff' } },
    });

    await emit({
      custom_id: 'review',
      revision: 2,
      snapshot: {
        payload: '{"stars":5}',
        strings: {},
        bindings: { count: 2 },
        assets: {},
      },
    });
    expect(lastProps().bindings).toEqual({ count: 2 });
    expect(lastProps().payload).toBe(first.payload);
  });

  it.each([
    ['a primitive', '42', 42],
    ['an array', '[1,"a"]', [1, 'a']],
    ['JSON null', 'null', null],
    ['an absent payload', null, null],
    ['broken JSON', '{"a":', null],
  ])('parses %s', async (_name, raw, expected) => {
    await mountWithReplay(
      [{ snapshot: { payload: raw, strings: {}, bindings: {}, assets: {} } }],
      1,
    );
    expect(lastProps().payload).toEqual(expected);
    expect(lastProps().rawPayload).toBe(raw);
  });

  it('sends a message for the slot mount and resolves false from an old mount', async () => {
    await mountWithReplay([{ revision: 1 }], 1);
    const oldSend = lastProps().sendMessage;

    await emit(
      { revision: 2, attached: false },
      { revision: 3, attached: true, attach_seq: 2 },
    );
    const newSend = lastProps().sendMessage;

    mockHandle.mockClear();
    await expect(oldSend({ a: 1 })).resolves.toBe(false);
    expect(mockHandle).not.toHaveBeenCalled();

    await expect(newSend({ a: 1 })).resolves.toBe(true);
    expect(mockHandle).toHaveBeenCalledWith('custom_element_send_message', {
      args: JSON.stringify({
        view_id: currentViewId,
        instance_id: 'i1',
        attach_seq: 2,
        message: { a: 1 },
      }),
    });
  });

  it('sends from the mount effect of the element component', async () => {
    let result: Promise<boolean> | undefined;
    const Hello: React.FC<AdaptyCustomElementProps> = ({ sendMessage }) => {
      useEffect(() => {
        result = sendMessage({ ready: true });
      }, [sendMessage]);
      return null;
    };
    await mountWithReplay(
      [{ revision: 1 }],
      1,
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ card: Hello }}
      />,
    );

    await expect(result).resolves.toBe(true);
    expect(mockHandle).toHaveBeenCalledWith('custom_element_send_message', {
      args: JSON.stringify({
        view_id: currentViewId,
        instance_id: 'i1',
        attach_seq: 1,
        message: { ready: true },
      }),
    });
  });

  it('keeps the slot and its sendMessage when the component under the key is replaced', async () => {
    await mountWithReplay([{ revision: 1 }], 1);
    const slot = slotNodes()[0];
    const send = lastProps().sendMessage;
    const viewIdBefore = viewId();

    const Other: React.FC<AdaptyCustomElementProps> = props => {
      rendered.push(props);
      return null;
    };
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={{ card: Other }}
      />,
    );

    expect(viewId()).toBe(viewIdBefore);
    expect(slotNodes()[0]).toBe(slot);
    expect(lastProps().sendMessage).toBe(send);
    await expect(send({ a: 1 })).resolves.toBe(true);
  });

  it.each([
    ['success: false', async () => JSON.stringify({ success: false })],
    ['a rejected call', () => Promise.reject(new Error('native'))],
    ['a non-JSON response', async () => 'oops'],
  ])('resolves false on %s', async (_name, response) => {
    await mountWithReplay([{ revision: 1 }], 1);
    sendResponse = response;
    await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(false);
  });

  it('logs a failed send and still resolves false', async () => {
    await mountWithReplay([{ revision: 1 }], 1);
    const failed = jest.spyOn(LogScope.prototype, 'failed');
    const error = new Error('native');
    sendResponse = () => Promise.reject(error);
    try {
      await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(false);
      expect(failed).toHaveBeenCalledTimes(1);
      const args = failed.mock.calls[0]?.[0];
      const logged = typeof args === 'function' ? args() : args;
      expect(logged).toEqual(expect.objectContaining({ error }));
    } finally {
      failed.mockRestore();
    }
  });

  it('resolves false when the message cannot be serialised or the module is missing', async () => {
    await mountWithReplay([{ revision: 1 }], 1);
    const cyclic: Record<string, AdaptyFlowMessageValue> = {};
    cyclic['self'] = cyclic;
    await expect(lastProps().sendMessage(cyclic)).resolves.toBe(false);

    getModule.mockImplementation(() => null);
    await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(false);
  });

  it.each([
    ['a rejected sync', (call: Deferred) => call.reject(new Error('nope'))],
    ['a malformed response', (call: Deferred) => call.resolve('{"error":1}')],
  ])('mounts the host with an empty replay after %s', async (_name, fail) => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    currentViewId = syncCalls[0]!.viewId;
    await emit({ revision: 1 });
    await act(async () => fail(syncCalls[0]!));

    expect(hosts()).toHaveLength(1);
    // Fallback cursor 0 keeps the newer live record
    expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
  });

  it('forwards ViewProps to the placeholder until the host mounts', async () => {
    const onLayout = jest.fn();
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
        testID="flow"
        style={{ flex: 1 }}
        onLayout={onLayout}
      />,
    );
    expect(hosts()).toHaveLength(0);
    const placeholder = tree!.root.find(
      node =>
        node.type === ('View' as never) && node.props['testID'] === 'flow',
    );
    expect(placeholder.props).toMatchObject({ style: { flex: 1 }, onLayout });
  });

  it('mounts the host when the native module is missing', async () => {
    getModule.mockImplementation(() => null);
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    await flush();
    expect(hosts()).toHaveLength(1);
  });

  it('applies the sync confirmation only to the expected configuration id', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowB()}
        customElements={CARDS}
      />,
    );
    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[0]!.viewId).not.toBe(syncCalls[1]!.viewId);

    currentViewId = syncCalls[0]!.viewId;
    await resolveSync(0, [{ revision: 1 }], 1);
    expect(hosts()).toHaveLength(0);

    await resolveSync(1, [], 0);
    expect(viewId()).toBe(syncCalls[1]!.viewId);
    expect(slotKeys()).toEqual([]);
  });

  it('empty → non-empty map: new id, placeholder until its sync', async () => {
    await render(
      <AdaptyFlowView params={{ preferredLocales: [] }} flow={flowA()} />,
    );
    const oldId = viewId();

    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    expect(hosts()).toHaveLength(0);
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0]!.viewId).not.toBe(oldId);
    expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(1);

    await resolveSync(0);
    expect(viewId()).toBe(syncCalls[0]!.viewId);
    expect(hostProps().customElementTypes).toEqual(['card']);
  });

  it('non-empty → empty map: new id, host at once, old raw listener removed', async () => {
    await mountWithReplay([{ revision: 1 }], 1);
    const oldId = viewId();
    expect(slotKeys()).toHaveLength(1);
    expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(1);

    await render(
      <AdaptyFlowView params={{ preferredLocales: [] }} flow={flowA()} />,
    );
    expect(hosts()).toHaveLength(1);
    expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(0);
    expect(syncCalls).toHaveLength(1);
    expect(viewId()).not.toBe(oldId);
    expect('customElementTypes' in hostProps()).toBe(false);
    expect(slotKeys()).toEqual([]);

    await emit({ view_id: oldId, revision: 2 });
    expect(slotKeys()).toEqual([]);
  });
});

describe('flow event ordering of AdaptyFlowView', () => {
  const emitAppeared = (cb: Listener, id: string) =>
    act(async () => cb({ id: 'flow_view_did_appear', view: { id } }));
  const appearedListener = () => {
    const [cb] = mockListeners.get('flow_view_did_appear') ?? [];
    return cb!;
  };

  it.each([
    ['without a map', undefined],
    ['with an empty map', {}],
  ])(
    'delivers the first onAppeared with an empty map (%s)',
    async (_name, customElements) => {
      const onAppeared = jest.fn();
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={customElements}
          onAppeared={onAppeared}
        />,
      );
      expect(hosts()).toHaveLength(1);
      expect(mockLog).not.toContain('handle:flow_view_sync');
      expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(0);

      await emitAppeared(appearedListener(), viewId());
      expect(onAppeared).toHaveBeenCalledWith({ id: viewId() });
    },
  );

  it.each([
    ['without a map', undefined],
    ['with an empty map', {}],
  ])(
    'forwards caller children to the host of an ordinary flow (%s)',
    async (_name, customElements) => {
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={customElements}
        >
          <View testID="loading" />
        </AdaptyFlowView>,
      );
      expect(hosts()).toHaveLength(1);
      expect(
        hosts()[0]!.findAll(node => node.props['testID'] === 'loading'),
      ).not.toHaveLength(0);
      expect(mockLog).not.toContain('handle:flow_view_sync');
      expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(0);
    },
  );

  it('renders only slots in a custom element flow, without caller children', async () => {
    await mountWithReplay(
      [{ revision: 1 }],
      1,
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      >
        <View testID="loading" />
      </AdaptyFlowView>,
    );
    expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
    expect(
      tree!.root.findAll(node => node.props['testID'] === 'loading'),
    ).toHaveLength(0);
  });

  it('keeps caller children out of the placeholder of a custom element flow', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
        testID="flow"
      >
        <View testID="loading" />
      </AdaptyFlowView>,
    );
    expect(hosts()).toHaveLength(0);
    expect(
      tree!.root.findAll(node => node.props['testID'] === 'loading'),
    ).toHaveLength(0);
  });

  it('remounts an empty-map view on a params change without a placeholder', async () => {
    await render(
      <AdaptyFlowView flow={flowA()} params={{ preferredLocales: ['en'] }} />,
    );
    const oldHost = hosts()[0];
    const oldId = viewId();

    await render(
      <AdaptyFlowView flow={flowA()} params={{ preferredLocales: ['es'] }} />,
    );
    expect(hosts()).toHaveLength(1);
    expect(hosts()[0]).not.toBe(oldHost);
    expect(viewId()).not.toBe(oldId);
    expect(syncCalls).toHaveLength(0);
    expect(listenerCount(CUSTOM_ELEMENT_STATE_EVENT)).toBe(0);
  });

  it('keeps a late onAppeared of the old configuration away from user callbacks', async () => {
    // Fires from a layout effect: after the switch commit, before the passive
    // cleanup of the old subscription
    const Probe: React.FC<{ fire?: () => void }> = ({ fire }) => {
      useLayoutEffect(() => fire?.());
      return null;
    };
    const onAppeared = jest.fn();
    const view = (flow: AdaptyFlow, fire?: () => void) => (
      <>
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flow}
          onAppeared={onAppeared}
        />
        <Probe fire={fire} />
      </>
    );

    await render(view(flowA()));
    const oldId = viewId();
    const oldListener = appearedListener();

    let oldSubscribed = false;
    await render(
      view(flowB(), () => {
        oldSubscribed = listenerCount('flow_view_did_appear') === 1;
        oldListener({ id: 'flow_view_did_appear', view: { id: oldId } });
      }),
    );
    expect(oldSubscribed).toBe(true);
    expect(onAppeared).not.toHaveBeenCalled();

    const newId = viewId();
    await emitAppeared(appearedListener(), newId);
    expect(onAppeared).toHaveBeenCalledTimes(1);
    expect(onAppeared).toHaveBeenCalledWith({ id: newId });
  });
});

describe('parseRecord sizing fields', () => {
  const raw = (overrides: Record<string, unknown> = {}) => ({
    view_id: 'v',
    instance_id: 'i1',
    custom_id: 'c1',
    custom_type: 'card',
    revision: 1,
    attached: true,
    attach_seq: 1,
    direction: 'ltr',
    ...overrides,
  });
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Log, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it.each([
    ['a number', 320.5],
    ['zero', 0],
    ['null (unbounded)', null],
  ])('accepts max_width as %s', (_name, maxWidth) => {
    const parsed = parseRecord(raw({ constraints: { max_width: maxWidth } }));
    expect(parsed?.constraints).toEqual({ max_width: maxWidth });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['with a negative max_width', { max_width: -1 }],
    ['with a NaN max_width', { max_width: NaN }],
    ['with an Infinity max_width', { max_width: Infinity }],
    ['with a string max_width', { max_width: '100' }],
    ['without max_width', {}],
    ['that are not an object', 100],
    ['that are null', null],
  ])('treats constraints %s as absent and logs it', (_n, c) => {
    // NaN and Infinity cannot travel as JSON: pass the object itself
    const parsed = parseRecord(raw({ constraints: c }));
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('constraints');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps constraints absent without a log when they are omitted', () => {
    const parsed = parseRecord(JSON.stringify(raw()));
    expect(parsed).not.toHaveProperty('constraints');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['ltr', 'rtl'] as const)('keeps direction %s', direction => {
    expect(parseRecord(raw({ direction }))?.direction).toBe(direction);
  });

  it.each([['auto'], [1], [null]])('drops an invalid direction %p', d => {
    const parsed = parseRecord(raw({ direction: d }));
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('direction');
  });

  it('ignores a legacy width', () => {
    const parsed = parseRecord(JSON.stringify(raw({ width: 402 })));
    expect(parsed).not.toHaveProperty('width');
    expect(parsed).not.toHaveProperty('constraints');
  });

  it('accepts proposed_height without letting it affect validity', () => {
    expect(
      parseRecord(raw({ constraints: { max_width: 200, proposed_height: 48 } }))
        ?.constraints,
    ).toEqual({ max_width: 200, proposed_height: 48 });
    expect(
      parseRecord(
        raw({ constraints: { max_width: null, proposed_height: null } }),
      )?.constraints,
    ).toEqual({ max_width: null, proposed_height: null });
    expect(
      parseRecord(
        raw({ constraints: { max_width: 200, proposed_height: 'x' } }),
      )?.constraints,
    ).toEqual({ max_width: 200 });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('custom element slot sizing', () => {
  const SLOT = 'adapty-custom-element:i1:1';
  const slotStyle = () =>
    slotNodes()[0]!.props['style'] as Record<string, unknown>;
  const emitRaw = async (value: Record<string, unknown>) => {
    await act(async () => {
      const raw = JSON.stringify({ ...record(), ...value });
      mockListeners.get(CUSTOM_ELEMENT_STATE_EVENT)?.forEach(cb => cb(raw));
    });
  };

  let cardInits: number;
  const StatefulCard: React.FC<AdaptyCustomElementProps> = props => {
    rendered.push(props);
    React.useState(() => {
      cardInits += 1;
    });
    return <View />;
  };
  const statefulView = () => (
    <AdaptyFlowView
      params={{ preferredLocales: [] }}
      flow={flowA()}
      customElements={{ card: StatefulCard }}
    />
  );

  beforeEach(() => {
    cardInits = 0;
  });

  describe('render gate', () => {
    it('renders no slot without constraints and mounts it when a later revision brings them', async () => {
      await mountWithReplay([{ revision: 1, constraints: undefined }], 1);
      expect(slotKeys()).toEqual([]);
      expect(rendered).toHaveLength(0);

      await emit({ revision: 2, constraints: { max_width: 120 } });
      expect(nativeIds()).toEqual([`${SLOT}:2`]);
      expect(mounts).toBe(1);
    });

    it('renders no slot for invalid constraints', async () => {
      const warn = jest.spyOn(Log, 'warn').mockImplementation(() => undefined);
      try {
        await mountWithReplay([], 0);
        await emitRaw({ revision: 1, constraints: { max_width: -5 } });
        expect(slotKeys()).toEqual([]);
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('slot style', () => {
    it('places the slot at the start with maxWidth and direction, never width or height', async () => {
      await mountWithReplay(
        [{ revision: 1, constraints: { max_width: 180 }, direction: 'rtl' }],
        1,
      );
      expect(slotStyle()).toEqual({
        position: 'absolute',
        start: 0,
        top: 0,
        maxWidth: 180,
        direction: 'rtl',
      });
    });

    it('sets no maxWidth for an unbounded offer and no direction when absent', async () => {
      await mountWithReplay(
        [
          {
            revision: 1,
            constraints: { max_width: null },
            direction: undefined,
          },
        ],
        1,
      );
      expect(slotStyle()).toEqual({ position: 'absolute', start: 0, top: 0 });
    });

    it('appends the LTR origin boundary to the host after the user style', async () => {
      const userStyle = { flex: 1, direction: 'rtl' as const };
      await mountWithReplay(
        [],
        0,
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
          style={userStyle}
        />,
      );
      // Last entry wins: the boundary overrides a user direction
      expect(hostProps().style).toEqual([userStyle, { direction: 'ltr' }]);
    });

    it('applies the boundary to a host with custom elements and no user style', async () => {
      await mountWithReplay([], 0);
      expect(hostProps().style).toEqual([undefined, { direction: 'ltr' }]);
    });

    it.each([
      ['a user style', { flex: 1, direction: 'rtl' as const }],
      ['no user style', undefined],
    ])(
      'passes %s unchanged to a host without custom elements',
      async (_name, userStyle) => {
        await render(
          <AdaptyFlowView
            params={{ preferredLocales: [] }}
            flow={flowA()}
            style={userStyle}
          />,
        );
        expect(hostProps().style).toBe(userStyle);
      },
    );

    it('keeps the user style on the placeholder without the boundary', async () => {
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
          testID="flow"
          style={{ flex: 1 }}
        />,
      );
      const placeholder = tree!.root.find(
        node =>
          node.type === ('View' as never) && node.props['testID'] === 'flow',
      );
      expect(placeholder.props['style']).toEqual({ flex: 1 });
    });
  });

  describe('applied-offer marker', () => {
    it('carries the rendered revision in nativeID and keeps the React key', async () => {
      await mountWithReplay([{ revision: 3 }], 3);
      const slot = slotNodes()[0];
      expect(nativeIds()).toEqual([`${SLOT}:3`]);

      await emit({ revision: 7 });
      expect(nativeIds()).toEqual([`${SLOT}:7`]);
      expect(slotNodes()[0]).toBe(slot);
      expect(mounts).toBe(1);
    });
  });

  describe('revisions that keep the slot', () => {
    it('keeps the slot and component state across offer-only and direction-only revisions', async () => {
      await mountWithReplay([{ revision: 1 }], 1, statefulView());
      const slot = slotNodes()[0];

      await emit({ revision: 2, constraints: { max_width: 260 } });
      expect(slotStyle()).toMatchObject({ maxWidth: 260 });
      await emit({
        revision: 3,
        constraints: { max_width: 260 },
        direction: 'rtl',
      });
      expect(slotStyle()).toMatchObject({ direction: 'rtl' });

      expect(slotNodes()[0]).toBe(slot);
      expect(cardInits).toBe(1);
    });

    it('attach held at host width 0, then bootstrap and a direction-only revision: one unbounded slot', async () => {
      await mountWithReplay(
        [{ revision: 1, constraints: undefined }],
        1,
        statefulView(),
      );
      expect(slotKeys()).toEqual([]);

      await emit({ revision: 2, constraints: { max_width: null } });
      const slot = slotNodes()[0];
      expect(slotStyle()).not.toHaveProperty('maxWidth');

      await emit({
        revision: 3,
        constraints: { max_width: null },
        direction: 'rtl',
      });
      expect(slotNodes()[0]).toBe(slot);
      expect(slotStyle()).toMatchObject({ direction: 'rtl' });
      expect(slotStyle()).not.toHaveProperty('maxWidth');
      expect(lastProps().constraints).toEqual({ maxWidth: undefined });
      expect(cardInits).toBe(1);
    });
  });

  describe('constraints prop', () => {
    it('maps null to undefined and exposes only maxWidth', async () => {
      await mountWithReplay(
        [{ revision: 1, constraints: { max_width: null } }],
        1,
      );
      expect(lastProps().constraints).toEqual({ maxWidth: undefined });

      await emitRaw({
        revision: 2,
        constraints: { max_width: 150, proposed_height: 40 },
      });
      expect(lastProps().constraints).toEqual({ maxWidth: 150 });
    });

    it('keeps its identity across snapshot-only revisions', async () => {
      await mountWithReplay([{ revision: 1 }], 1);
      const first = lastProps().constraints;

      await emit({
        revision: 2,
        snapshot: {
          payload: null,
          strings: {},
          bindings: { n: 2 },
          assets: {},
        },
      });
      expect(lastProps().bindings).toEqual({ n: 2 });
      expect(lastProps().constraints).toBe(first);

      await emit({ revision: 3, constraints: { max_width: 90 } });
      expect(lastProps().constraints).not.toBe(first);
      expect(lastProps().constraints).toEqual({ maxWidth: 90 });
    });
  });

  describe('publication interleavings', () => {
    it('attach, sync without constraints, detach, then a late constraints record of that attach', async () => {
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
        />,
      );
      currentViewId = syncCalls[0]!.viewId;
      await emit({ revision: 2, constraints: undefined });
      await resolveSync(0, [{ revision: 2, constraints: undefined }], 2);
      expect(slotKeys()).toEqual([]);

      await emit({ revision: 4, attached: false });
      await emit({ revision: 3, constraints: { max_width: 200 } });
      expect(slotKeys()).toEqual([]);
      expect(rendered).toHaveLength(0);
    });

    it('detach and reattach in one turn: the new slot does not start with the old bound', async () => {
      await mountWithReplay(
        [{ revision: 1, constraints: { max_width: 300 } }],
        1,
      );
      expect(slotStyle()).toMatchObject({ maxWidth: 300 });

      await emit(
        { revision: 2, attached: false },
        { revision: 3, attach_seq: 2, constraints: undefined },
      );
      expect(slotKeys()).toEqual([]);

      await emit({
        revision: 4,
        attach_seq: 2,
        constraints: { max_width: 120 },
      });
      expect(nativeIds()).toEqual(['adapty-custom-element:i1:2:4']);
      expect(slotStyle()).toMatchObject({ maxWidth: 120 });
      expect(lastProps().constraints).toEqual({ maxWidth: 120 });
      expect(mounts).toBe(2);
    });

    it('bootstrap null followed by a finite offer: same slot, new bound', async () => {
      await mountWithReplay(
        [{ revision: 1, constraints: { max_width: null } }],
        1,
        statefulView(),
      );
      const slot = slotNodes()[0];
      expect(slotStyle()).not.toHaveProperty('maxWidth');

      await emit({ revision: 2, constraints: { max_width: 200 } });
      expect(slotNodes()[0]).toBe(slot);
      expect(slotStyle()).toMatchObject({ maxWidth: 200 });
      expect(lastProps().constraints).toEqual({ maxWidth: 200 });
      expect(cardInits).toBe(1);
    });

    it('sync with a finite offer, then a deferred record of the same and of a newer state', async () => {
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
        />,
      );
      currentViewId = syncCalls[0]!.viewId;
      await resolveSync(
        0,
        [{ revision: 3, constraints: { max_width: 200 } }],
        3,
      );
      const first = lastProps().constraints;

      // Published before the sync took its cursor, delivered after it
      const renders = rendered.length;
      await emit({ revision: 3, constraints: { max_width: 200 } });
      expect(rendered).toHaveLength(renders);
      expect(nativeIds()).toEqual([`${SLOT}:3`]);

      await emit({ revision: 4, constraints: { max_width: 200 } });
      expect(nativeIds()).toEqual([`${SLOT}:4`]);
      expect(lastProps().constraints).toBe(first);

      await emit({ revision: 5, constraints: { max_width: 150 } });
      expect(nativeIds()).toEqual([`${SLOT}:5`]);
      expect(slotStyle()).toMatchObject({ maxWidth: 150 });
      expect(mounts).toBe(1);
    });

    it('a late replay older than a live offer record keeps the live offer', async () => {
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
        />,
      );
      currentViewId = syncCalls[0]!.viewId;
      await emit({ revision: 5, constraints: { max_width: 250 } });
      await resolveSync(
        0,
        [{ revision: 3, constraints: { max_width: null } }],
        4,
      );

      expect(nativeIds()).toEqual([`${SLOT}:5`]);
      expect(slotStyle()).toMatchObject({ maxWidth: 250 });
    });

    it('a failed sync keeps the live offer', async () => {
      await render(
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={CARDS}
        />,
      );
      currentViewId = syncCalls[0]!.viewId;
      await emit({ revision: 1, constraints: { max_width: 180 } });
      await act(async () => syncCalls[0]!.reject(new Error('nope')));

      expect(nativeIds()).toEqual([`${SLOT}:1`]);
      expect(slotStyle()).toMatchObject({ maxWidth: 180 });
    });

    it('same-id iOS recreation while another live host advances the global cursor', async () => {
      const view = (mode: 'visible' | 'hidden') => (
        <React.Activity mode={mode}>
          <AdaptyFlowView
            params={{ preferredLocales: [] }}
            flow={flowA()}
            customElements={CARDS}
          />
        </React.Activity>
      );
      await mountWithReplay(
        [{ instance_id: '1', revision: 1 }],
        1,
        view('visible'),
      );
      await render(view('hidden'));
      // Missed while hidden: the old tombstone and the new host's attach
      await emit(
        { instance_id: '1', revision: 3, attached: false },
        { instance_id: '2', revision: 4, constraints: undefined },
      );
      await render(view('visible'));
      // Another host's records take revisions 5–39
      await emit({ view_id: 'other:0', instance_id: '9', revision: 39 });

      await resolveSync(
        1,
        [{ instance_id: '2', revision: 4, constraints: undefined }],
        40,
      );
      expect(slotKeys()).toEqual([]);

      await emit({
        instance_id: '2',
        revision: 41,
        constraints: { max_width: 210 },
      });
      expect(nativeIds()).toEqual(['adapty-custom-element:2:1:41']);
      expect(slotStyle()).toMatchObject({ maxWidth: 210 });
    });
  });

  describe('sendMessage and the slot lifetime', () => {
    it('resolves false from an ended mount while the next attach waits for its offer', async () => {
      await mountWithReplay([{ revision: 1 }], 1);
      const oldSend = lastProps().sendMessage;

      await emit(
        { revision: 2, attached: false },
        { revision: 3, attach_seq: 2, constraints: undefined },
      );
      expect(slotKeys()).toEqual([]);
      mockHandle.mockClear();
      await expect(oldSend({ a: 1 })).resolves.toBe(false);
      expect(mockHandle).not.toHaveBeenCalled();

      await emit({ revision: 4, attach_seq: 2 });
      await expect(lastProps().sendMessage({ a: 1 })).resolves.toBe(true);
      expect(mockHandle).toHaveBeenCalledWith('custom_element_send_message', {
        args: JSON.stringify({
          view_id: currentViewId,
          instance_id: 'i1',
          attach_seq: 2,
          message: { a: 1 },
        }),
      });
    });

    let results: Promise<boolean>[];
    const settled = () => Promise.all(results);
    const EffectSender: React.FC<AdaptyCustomElementProps> = ({
      sendMessage,
    }) => {
      useEffect(() => {
        results.push(sendMessage({ from: 'effect' }));
      }, [sendMessage]);
      return <View />;
    };
    const LayoutSender: React.FC<AdaptyCustomElementProps> = ({
      sendMessage,
    }) => {
      useLayoutEffect(() => {
        results.push(sendMessage({ from: 'layout' }));
      }, [sendMessage]);
      return <View />;
    };
    const activityView = (
      mode: 'visible' | 'hidden',
      Component: React.ComponentType<AdaptyCustomElementProps>,
    ) => (
      <React.Activity mode={mode}>
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={{ card: Component }}
        />
      </React.Activity>
    );

    beforeEach(() => {
      results = [];
    });

    it('sends from a mount effect after <Activity> show with a retained slot', async () => {
      await mountWithReplay(
        [{ revision: 1 }],
        1,
        activityView('visible', EffectSender),
      );
      await render(activityView('hidden', EffectSender));
      await render(activityView('visible', EffectSender));
      // Same slot mount: the replay keeps it
      await resolveSync(1, [{ revision: 1 }], 1);
      expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
      await expect(settled()).resolves.toEqual([true, true]);
    });

    it('sends from both StrictMode effect runs', async () => {
      await mountWithReplay(
        [{ revision: 1 }],
        1,
        <React.StrictMode>
          <AdaptyFlowView
            params={{ preferredLocales: [] }}
            flow={flowA()}
            customElements={{ card: EffectSender }}
          />
        </React.StrictMode>,
      );
      expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
      await expect(settled()).resolves.toEqual([true, true]);
    });

    // Documented limit: child layout effects run before the slot's one
    it('a child layout effect on re-show gets false', async () => {
      await mountWithReplay(
        [{ revision: 1 }],
        1,
        activityView('visible', LayoutSender),
      );
      await render(activityView('hidden', LayoutSender));
      await render(activityView('visible', LayoutSender));
      await expect(settled()).resolves.toEqual([true, false]);
    });

    it('a saved callback called from a sibling layout effect during slot deletion resolves false without a bridge call', async () => {
      let saved: AdaptyCustomElementProps['sendMessage'] | undefined;
      const Saver: React.FC<AdaptyCustomElementProps> = ({ sendMessage }) => {
        saved = sendMessage;
        return <View />;
      };
      const Sibling: React.FC<{ phase: number }> = ({ phase }) => {
        useLayoutEffect(() => {
          if (phase === 2) results.push(saved!({ from: 'sibling' }));
        }, [phase]);
        return null;
      };
      const flow = (
        <AdaptyFlowView
          params={{ preferredLocales: [] }}
          flow={flowA()}
          customElements={{ card: Saver }}
        />
      );

      await mountWithReplay(
        [{ revision: 1 }],
        1,
        <>
          <Sibling phase={1} />
          {flow}
        </>,
      );
      expect(slotKeys()).toEqual(['adapty-custom-element:i1:1']);
      mockHandle.mockClear();

      // One commit: the slot is deleted and the sibling's layout effect runs
      await render(
        <>
          <Sibling phase={2} />
          {null}
        </>,
      );
      await expect(settled()).resolves.toEqual([false]);
      expect(mockHandle).not.toHaveBeenCalled();
    });

    it('accepts only JSON messages', () => {
      const typeCheck = (send: AdaptyCustomElementProps['sendMessage']) => {
        // @ts-expect-error functions are not JSON
        void send({ f: () => 1 });
        // @ts-expect-error undefined is not JSON: omit the key or use null
        void send({ d: undefined });
        void send({ n: null, list: [1, 'a', { b: true }] });
      };
      expect(typeCheck).toBeInstanceOf(Function);
    });
  });
});

describe('flow_view_sync resync', () => {
  const HARNESS_ID = 'v1';
  const syncRef: React.MutableRefObject<(() => void) | null> = {
    current: null,
  };
  let harnessState: CustomElementsState | null;
  const Harness: React.FC = () => {
    harnessState = useFlowViewSession(HARNESS_ID, true, syncRef);
    return null;
  };
  const harness = (mode: 'visible' | 'hidden' = 'visible') => (
    <React.Activity mode={mode}>
      <Harness />
    </React.Activity>
  );
  const view = (mode: 'visible' | 'hidden') => (
    <React.Activity mode={mode}>
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />
    </React.Activity>
  );
  const SLOT = 'adapty-custom-element:i1:1';

  const advance = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
    });
  const fail = (index: number) =>
    act(async () => syncCalls[index]!.reject(new Error('nope')));
  const resolveRaw = (index: number, value: unknown) =>
    act(async () => syncCalls[index]!.resolve(JSON.stringify(value)));
  const requestSync = () => act(async () => syncRef.current!());
  const reconnect = async () => {
    await render(view('hidden'));
    await render(view('visible'));
  };
  const microtasks = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    harnessState = null;
    syncRef.current = null;
    warn = jest.spyOn(Log, 'warn').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    if (tree) await act(async () => tree!.unmount());
    tree = undefined;
    jest.useRealTimers();
    warn.mockRestore();
  });

  it('exports the retry schedule', () => {
    expect(SYNC_RETRY_DELAYS_MS).toEqual([1000, 4000, 16000]);
    expect(SYNC_COOLDOWN_MS).toBe(16000);
  });

  it('a failed resync keeps replayed slots and the cursor', async () => {
    await mountWithReplay([{ revision: 8 }], 10, view('visible'));
    await reconnect();
    expect(syncCalls).toHaveLength(2);
    await fail(1);
    expect(slotKeys()).toEqual([SLOT]);

    await emit({ revision: 7, custom_id: 'stale' });
    expect(lastProps().id).toBe('c1');
    expect(nativeIds()).toEqual([`${SLOT}:8`]);
  });

  describe('a valid envelope with one malformed row is rejected as a whole', () => {
    it.each<[string, Record<string, unknown>]>([
      ['a non-numeric revision', { revision: 'x' }],
      ['another view_id', { view_id: 'other:0' }],
      ['a duplicate instance_id', { instance_id: 'i2' }],
      ['attached: false', { attached: false }],
      ['an empty instance_id', { instance_id: '' }],
      ['attach_seq 0', { attach_seq: 0 }],
      ['revision > cursor', { revision: 11 }],
    ])('%s', async (_name, malformed) => {
      await mountWithReplay(
        [{ instance_id: 'i0', revision: 1 }],
        5,
        view('visible'),
      );
      await reconnect();
      await resolveRaw(1, {
        records: [
          record({ instance_id: 'i1', revision: 2 }),
          record({ instance_id: 'i2', custom_id: 'c2', revision: 3 }),
          { ...record({ instance_id: 'i3', revision: 4 }), ...malformed },
        ],
        cursor: 10,
      });
      expect(slotKeys()).toEqual(['adapty-custom-element:i0:1']);

      // Cursor unchanged: a revision above 5 is still accepted
      await emit({ instance_id: 'i0', revision: 6 });
      expect(nativeIds()).toEqual(['adapty-custom-element:i0:1:6']);
    });
  });

  it('a missed detach is recovered by the retry after a failed reconnect', async () => {
    await mountWithReplay([{ revision: 1 }], 1, view('visible'));
    await render(view('hidden'));
    await emit({ revision: 2, attached: false }); // missed while hidden
    await render(view('visible'));
    await fail(1);
    expect(slotKeys()).toEqual([SLOT]);

    await advance(1000);
    expect(syncCalls).toHaveLength(3);
    await resolveSync(2, [], 5);
    expect(slotKeys()).toEqual([]);

    // cursor === 5
    await emit({ revision: 5 });
    expect(slotKeys()).toEqual([]);
    await emit({ revision: 6 });
    expect(slotKeys()).toEqual([SLOT]);
  });

  it('one initial request plus three failed retries (1 s, 4 s, 16 s) enter the cool-down, and a call after it resumes', async () => {
    await render(harness());
    expect(syncCalls).toHaveLength(1);

    await fail(0);
    await advance(999);
    expect(syncCalls).toHaveLength(1);
    await advance(1);
    expect(syncCalls).toHaveLength(2);

    await fail(1);
    await advance(3999);
    expect(syncCalls).toHaveLength(2);
    await advance(1);
    expect(syncCalls).toHaveLength(3);

    await fail(2);
    await advance(15999);
    expect(syncCalls).toHaveLength(3);
    await advance(1);
    expect(syncCalls).toHaveLength(4);

    await fail(3);
    expect(warn).toHaveBeenCalledTimes(1);
    await advance(60000);
    expect(syncCalls).toHaveLength(4);

    // Resumes with a fresh retry schedule
    await requestSync();
    expect(syncCalls).toHaveLength(5);
    await fail(4);
    await advance(1000);
    expect(syncCalls).toHaveLength(6);
  });

  it('a lower cursor resolved before React commits the previous replay arms backoff', async () => {
    await render(harness());
    await requestSync(); // demand during inFlight
    await act(async () => {
      syncCalls[0]!.resolve(JSON.stringify({ records: [], cursor: 10 }));
      await microtasks();
      expect(syncCalls).toHaveLength(2);
      syncCalls[1]!.resolve(JSON.stringify({ records: [], cursor: 9 }));
      await microtasks();
    });
    expect(harnessState?.cursor).toBe(10);

    await advance(999);
    expect(syncCalls).toHaveLength(2);
    await advance(1);
    expect(syncCalls).toHaveLength(3);
  });

  it('calls during in-flight failure, each backoff phase and the cool-down never bypass the backoff', async () => {
    await render(harness());
    await requestSync(); // inFlight: demand only
    expect(syncCalls).toHaveLength(1);
    await fail(0); // the retry consumes the demand
    expect(syncCalls).toHaveLength(1);
    await advance(999);
    await requestSync(); // backoff: no effect
    expect(syncCalls).toHaveLength(1);
    await advance(1);
    expect(syncCalls).toHaveLength(2);

    await requestSync();
    await fail(1);
    await requestSync();
    await advance(3999);
    expect(syncCalls).toHaveLength(2);
    await advance(1);
    expect(syncCalls).toHaveLength(3);

    await fail(2);
    await requestSync();
    await advance(15999);
    expect(syncCalls).toHaveLength(3);
    await advance(1);
    expect(syncCalls).toHaveLength(4);

    await fail(3); // cool-down
    await requestSync();
    await requestSync();
    await advance(SYNC_COOLDOWN_MS - 1);
    expect(syncCalls).toHaveLength(4);
    await advance(1);
    expect(syncCalls).toHaveLength(5);

    // The cool-down reset the schedule
    await fail(4);
    await advance(1000);
    expect(syncCalls).toHaveLength(6);
  });

  it('a lower-cursor response counts as a failed reconciliation and is retried', async () => {
    await render(harness());
    await resolveSync(0, [{ revision: 1 }], 10);
    expect(harnessState?.cursor).toBe(10);

    await requestSync();
    await resolveSync(1, [], 9);
    expect(harnessState?.cursor).toBe(10);
    expect(Object.keys(harnessState!.records)).toEqual(['i1']);

    await advance(1000);
    expect(syncCalls).toHaveLength(3);
    await resolveSync(2, [], 12);
    expect(harnessState).toMatchObject({ cursor: 12, records: {} });
  });

  it('cleanup with an armed retry timer starts no request', async () => {
    await render(harness());
    await fail(0);
    await act(async () => tree!.unmount());
    tree = undefined;
    await advance(60000);
    expect(syncCalls).toHaveLength(1);
  });

  it('a failed first sync releases the gate and keeps live records', async () => {
    await render(
      <AdaptyFlowView
        params={{ preferredLocales: [] }}
        flow={flowA()}
        customElements={CARDS}
      />,
    );
    currentViewId = syncCalls[0]!.viewId;
    await emit({ revision: 1 });
    expect(hosts()).toHaveLength(0);
    await fail(0);

    expect(hosts()).toHaveLength(1);
    expect(slotKeys()).toEqual([SLOT]);
  });

  describe('{error} and a cursor that is not a non-negative safe integer are failures', () => {
    it.each<[string, Record<string, unknown>]>([
      ['{error}', { error: 'boom', records: [], cursor: 3 }],
      ['cursor -1', { records: [], cursor: -1 }],
      ['cursor 1.5', { records: [], cursor: 1.5 }],
      ['cursor 2 ** 53', { records: [], cursor: 2 ** 53 }],
      ["cursor '3'", { records: [], cursor: '3' }],
    ])('%s', async (_name, response) => {
      await render(harness());
      await resolveRaw(0, response);
      // First-sync fallback, then a retry
      expect(harnessState).toEqual({ cursor: 0, records: {}, revisions: {} });
      await advance(1000);
      expect(syncCalls).toHaveLength(2);
    });
  });

  it('concurrent requests are coalesced into one extra sync', async () => {
    await render(harness());
    await requestSync();
    await requestSync();
    await requestSync();
    expect(syncCalls).toHaveLength(1);

    await resolveSync(0, [], 1);
    expect(syncCalls).toHaveLength(2);
    await resolveSync(1, [], 2);
    await advance(60000);
    expect(syncCalls).toHaveLength(2);
    expect(harnessState?.cursor).toBe(2);
  });

  describe('tombstone pruning', () => {
    // Detached instances with revisions from..from+count-1
    const detach = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        instance_id: `d${from + i}`,
        revision: from + i,
        attached: false,
      }));
    const mountHarness = async (element = harness()) => {
      await render(element);
      currentViewId = HARNESS_ID;
      await resolveSync(syncCalls.length - 1, [{ revision: 1 }], 1);
    };
    const tombstoneIds = () =>
      Object.keys(harnessState!.revisions).filter(
        id => !(id in harnessState!.records),
      );

    it('exports the threshold and the min interval', () => {
      expect(TOMBSTONE_RESYNC_THRESHOLD).toBe(64);
      expect(TOMBSTONE_RESYNC_MIN_INTERVAL_MS).toBe(1000);
    });

    it('64 tombstones do not trigger a sync', async () => {
      await mountHarness();
      await emit(...detach(2, 64));
      await advance(60000);
      expect(syncCalls).toHaveLength(1);
    });

    it('65 detached instances trigger one sync', async () => {
      await mountHarness();
      await emit({ instance_id: 'a1', revision: 2 });
      await emit(...detach(3, 65));
      expect(syncCalls).toHaveLength(2);

      await emit(...detach(68, 1));
      await emit(...detach(69, 2));
      expect(syncCalls).toHaveLength(2);

      await resolveSync(
        1,
        [{ revision: 1 }, { instance_id: 'a1', revision: 2 }],
        70,
      );
      expect(harnessState?.revisions).toEqual({});
      expect(Object.keys(harnessState!.records).sort()).toEqual(['a1', 'i1']);
      await advance(60000);
      expect(syncCalls).toHaveLength(2);
    });

    it('detaches while the threshold sync is pending beyond the interval add no sync', async () => {
      await mountHarness();
      await emit(...detach(2, 65));
      expect(syncCalls).toHaveLength(2);
      await emit(...detach(67, 1));
      await advance(TOMBSTONE_RESYNC_MIN_INTERVAL_MS * 3);
      await emit(...detach(68, 1));
      await advance(TOMBSTONE_RESYNC_MIN_INTERVAL_MS * 3);
      expect(syncCalls).toHaveLength(2);

      await resolveSync(1, [], 68);
      expect(harnessState?.revisions).toEqual({});
      await advance(60000);
      expect(syncCalls).toHaveLength(2);
    });

    it('StrictMode does not double the threshold sync', async () => {
      await mountHarness(<React.StrictMode>{harness()}</React.StrictMode>);
      const base = syncCalls.length;
      await emit(...detach(2, 65));
      expect(syncCalls).toHaveLength(base + 1);
      await advance(60000);
      expect(syncCalls).toHaveLength(base + 1);
    });

    it('records during the initial sync do not start a second request', async () => {
      await render(harness());
      currentViewId = HARNESS_ID;
      await emit(...detach(1, 70));
      await advance(5000);
      expect(syncCalls).toHaveLength(1);

      await resolveSync(0, [], 70);
      expect(harnessState?.revisions).toEqual({});
      await advance(60000);
      expect(syncCalls).toHaveLength(1);
    });

    it('an older cursor prunes only covered tombstones, and the next trigger waits for the min interval', async () => {
      await mountHarness();
      await emit(...detach(2, 65));
      expect(syncCalls).toHaveLength(2);
      await emit(...detach(67, 10));

      await resolveSync(1, [], 66);
      expect(tombstoneIds().sort()).toEqual(
        detach(67, 10)
          .map(d => d.instance_id)
          .sort(),
      );
      expect(syncCalls).toHaveLength(2);

      // Above the threshold again within the interval of the last trigger
      await advance(500);
      await emit(...detach(77, 60));
      expect(syncCalls).toHaveLength(2);
      await advance(499);
      expect(syncCalls).toHaveLength(2);
      await advance(1);
      expect(syncCalls).toHaveLength(3);
    });

    it('a partial replay leaving more than 64 newer tombstones is re-synced by the trailing check with no further live event', async () => {
      await mountHarness();
      await emit(...detach(2, 65));
      expect(syncCalls).toHaveLength(2);
      await emit(...detach(67, 65));

      await resolveSync(1, [], 66);
      expect(tombstoneIds()).toHaveLength(65);
      expect(syncCalls).toHaveLength(2);

      await advance(TOMBSTONE_RESYNC_MIN_INTERVAL_MS - 1);
      expect(syncCalls).toHaveLength(2);
      await advance(1);
      expect(syncCalls).toHaveLength(3);
      await advance(60000);
      expect(syncCalls).toHaveLength(3);

      await resolveSync(2, [], 131);
      expect(harnessState?.revisions).toEqual({});
    });

    it('a backward wall-clock adjustment does not delay the trailing check', async () => {
      await mountHarness();
      await emit(...detach(2, 65));
      expect(syncCalls).toHaveLength(2);
      await emit(...detach(67, 65));

      // The device clock moves back an hour after the threshold trigger
      const wallNow = Date.now();
      const dateNow = jest
        .spyOn(Date, 'now')
        .mockImplementation(() => wallNow - 3_600_000);
      try {
        await resolveSync(1, [], 66);
        expect(tombstoneIds()).toHaveLength(65);
        await advance(TOMBSTONE_RESYNC_MIN_INTERVAL_MS - 1);
        expect(syncCalls).toHaveLength(2);
        await advance(1);
        expect(syncCalls).toHaveLength(3);
      } finally {
        dateNow.mockRestore();
      }
    });

    it('failures back off through the coordinator', async () => {
      await mountHarness();
      let failed = 1;
      const failPending = async () => {
        for (; failed < syncCalls.length; failed += 1) await fail(failed);
      };
      let revision = 2;
      // A live detach every 500 ms, every request fails
      const run = async (ms: number) => {
        for (let t = 0; t < ms; t += 500) {
          await emit(...detach(revision, revision === 2 ? 65 : 1));
          revision = revision === 2 ? 67 : revision + 1;
          await failPending();
          await advance(500);
        }
      };

      // Threshold sync at 0, retries at 1 s, 5 s, 21 s, then the cool-down
      await run(36500);
      expect(syncCalls).toHaveLength(1 + 4);
      expect(warn).toHaveBeenCalledTimes(1);
      // The cool-down ends at 37 s and serves the coalesced trigger
      await run(1000);
      expect(syncCalls).toHaveLength(1 + 5);
    });

    it('a failed final retry with no further live event is re-synced after the cool-down', async () => {
      await mountHarness();
      await emit(...detach(2, 65));
      expect(syncCalls).toHaveLength(2);
      await fail(1);
      await advance(1000);
      await fail(2);
      await advance(4000);
      await fail(3);
      await advance(16000);
      expect(syncCalls).toHaveLength(5);
      // A detach while the final retry is in flight, then nothing more
      await emit(...detach(67, 1));
      await advance(TOMBSTONE_RESYNC_MIN_INTERVAL_MS * 2);
      await fail(4);
      expect(warn).toHaveBeenCalledTimes(1);

      await advance(SYNC_COOLDOWN_MS - 1);
      expect(syncCalls).toHaveLength(5);
      await advance(1);
      expect(syncCalls).toHaveLength(6);
      await resolveSync(5, [], 67);
      expect(harnessState?.revisions).toEqual({});
      await advance(60000);
      expect(syncCalls).toHaveLength(6);
    });

    describe('a view id change or unmount with a pending request drops its response', () => {
      let idState: CustomElementsState | null;
      const IdHarness: React.FC<{ id: string }> = ({ id }) => {
        idState = useFlowViewSession(id, true);
        return null;
      };
      const pendingThresholdSync = async () => {
        idState = null;
        await render(<IdHarness id="v1" />);
        currentViewId = 'v1';
        await resolveSync(0, [{ revision: 1 }], 1);
        await emit(...detach(2, 65));
        expect(syncCalls).toHaveLength(2);
        await emit(...detach(67, 1));
      };

      it('view id change', async () => {
        await pendingThresholdSync();
        await render(<IdHarness id="v2" />);
        expect(syncCalls).toHaveLength(3);
        expect(syncCalls[2]!.viewId).toBe('v2');

        await resolveSync(1, [{ instance_id: 'stale' }], 100);
        expect(idState).toBeNull();
        await advance(60000);
        expect(syncCalls).toHaveLength(3);

        await resolveSync(2, [], 5);
        expect(idState).toEqual({ cursor: 5, records: {}, revisions: {} });
      });

      it('unmount', async () => {
        await pendingThresholdSync();
        await act(async () => tree!.unmount());
        tree = undefined;
        await resolveSync(1, [], 100);
        await advance(60000);
        expect(syncCalls).toHaveLength(2);
      });
    });

    describe('a view id change, unmount or <Activity> hide cancels the trailing check', () => {
      const IdHarness: React.FC<{ id: string }> = ({ id }) => {
        useFlowViewSession(id, true);
        return null;
      };
      const view = (id: string, mode: 'visible' | 'hidden' = 'visible') => (
        <React.Activity mode={mode}>
          <IdHarness id={id} />
        </React.Activity>
      );

      it.each<[string, () => Promise<void>]>([
        ['view id change', () => render(view('v2'))],
        ['unmount', () => act(async () => tree!.unmount())],
        ['<Activity> hide', () => render(view('v1', 'hidden'))],
      ])('%s', async (_name, action) => {
        await render(view('v1'));
        currentViewId = 'v1';
        await resolveSync(0, [{ revision: 1 }], 1);
        await emit(...detach(2, 65));
        await emit(...detach(67, 65));
        await resolveSync(1, [], 66); // 65 tombstones left within the interval
        expect(jest.getTimerCount()).toBe(1);

        await action();
        expect(jest.getTimerCount()).toBe(0);
        await advance(60000);
        expect(syncCalls.filter(c => c.viewId === 'v1')).toHaveLength(2);
      });
    });
  });
});
