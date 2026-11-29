/**
 * Integration test for flow_view_did_ask_localization.
 *
 * A flow view being created asks the JS custom localization resolver; the SDK
 * answers with flow_view_did_answer_localization, omitting `result` whenever
 * there is no answer so native falls back to its own resolver.
 */

import { Adapty } from '@/adapty-handler';
import { resetBridge } from '@/bridge';
import { createFlowView } from '@/ui/create-flow-view';
import { flowLocalizationRegistry } from '@/ui/flow-localization';
import type { components } from '@/types/api';
import {
  createNativeModuleMock,
  emitNativeEvent,
  extractNativeRequest,
  resetNativeModuleMock,
  type MockNativeModule,
} from '../shared/native-module-mock.utils';
import {
  ACTIVATE_RESPONSE_SUCCESS,
  ADAPTY_UI_CREATE_FLOW_VIEW_RESPONSE,
  EVENT_FLOW_VIEW_DID_ASK_LOCALIZATION,
  FLOW_VIEW_DID_ANSWER_LOCALIZATION_REQUEST,
  FLOW_VIEW_DID_ANSWER_LOCALIZATION_RESPONSE_SUCCESS,
  GET_FLOW_RESPONSE,
} from '../shared/bridge-samples';

type AnswerRequest =
  components['requests']['FlowViewDidAnswerLocalization.Request'];
type CreateFlowViewRequest =
  components['requests']['AdaptyUICreateFlowView.Request'];

const flush = () => new Promise(resolve => setImmediate(resolve));

const RESOLVER_IDS = ['res-1', 'res-a', 'res-b'];

describe('Adapty - Flow Localization Event', () => {
  let adapty: Adapty;
  let nativeMock: MockNativeModule;

  const emitAsk = (
    eventData: Partial<
      components['events']['FlowViewEvent.DidAskLocalization']
    > = {},
  ) =>
    emitNativeEvent({
      eventName: 'flow_view_did_ask_localization',
      eventData: { ...EVENT_FLOW_VIEW_DID_ASK_LOCALIZATION, ...eventData },
    });

  const answers = () =>
    nativeMock.handler.mock.calls
      .map((call, callIndex) => ({ method: call[0], callIndex }))
      .filter(({ method }) => method === 'flow_view_did_answer_localization')
      .map(({ callIndex }) =>
        extractNativeRequest<AnswerRequest>({
          nativeModule: nativeMock,
          callIndex,
        }),
      );

  beforeEach(async () => {
    nativeMock = createNativeModuleMock({
      activate: ACTIVATE_RESPONSE_SUCCESS,
      get_flow: GET_FLOW_RESPONSE,
      adapty_ui_create_flow_view: ADAPTY_UI_CREATE_FLOW_VIEW_RESPONSE,
      flow_view_did_answer_localization:
        FLOW_VIEW_DID_ANSWER_LOCALIZATION_RESPONSE_SUCCESS,
    });

    adapty = new Adapty();
    await adapty.activate('test_key');
    nativeMock.handler.mockClear();
  });

  afterEach(() => {
    RESOLVER_IDS.forEach(id => flowLocalizationRegistry.unregister(id));
    adapty.removeAllListeners();
    resetNativeModuleMock(nativeMock);
    resetBridge();
  });

  it('answers with the registered resolver result', async () => {
    const resolver = jest.fn(() => 'pt');
    flowLocalizationRegistry.register(resolver, 'res-1');

    emitAsk();
    await flush();

    expect(resolver).toHaveBeenCalledWith(['pt-BR'], {
      locales: ['en', 'pt'],
      defaultLocale: 'en',
    });
    expect(answers()).toStrictEqual([
      FLOW_VIEW_DID_ANSWER_LOCALIZATION_REQUEST,
    ]);
  });

  it('answers an ask sent while createFlowView is in flight', async () => {
    const flow = await adapty.getFlow('test_placement');
    const respond = nativeMock.handler.getMockImplementation()!;
    let customId: string | undefined;
    // Native asks before it answers the create request
    nativeMock.handler.mockImplementation(async (method, params) => {
      if (method === 'adapty_ui_create_flow_view') {
        const request = JSON.parse(params.args) as CreateFlowViewRequest;
        customId = request.localization_strategy.custom_id;
        emitAsk({ event_id: 'evt-1', resolver_id: customId });
        await flush();
      }
      return respond(method, params);
    });

    await createFlowView(flow, {
      localizationStrategy: { customResolver: () => 'pt' },
    });

    expect(typeof customId).toBe('string');
    expect(answers()).toStrictEqual([
      {
        method: 'flow_view_did_answer_localization',
        event_id: 'evt-1',
        result: 'pt',
      },
    ]);
    expect(flowLocalizationRegistry.has(customId!)).toBe(false);
  });

  it('answers without result for an unknown resolver', async () => {
    emitAsk();
    await flush();

    expect(answers()).toStrictEqual([
      { method: 'flow_view_did_answer_localization', event_id: 'evt-1' },
    ]);
  });

  it('answers without result once the resolver is unregistered', async () => {
    const resolver = jest.fn(() => 'pt');
    // As after create settles or the view unmounts
    flowLocalizationRegistry.register(resolver, 'res-1');
    flowLocalizationRegistry.unregister('res-1');

    emitAsk();
    await flush();

    expect(resolver).not.toHaveBeenCalled();
    expect(answers()).toStrictEqual([
      { method: 'flow_view_did_answer_localization', event_id: 'evt-1' },
    ]);
  });

  it('answers without result when the resolver throws', async () => {
    flowLocalizationRegistry.register(() => {
      throw new Error('boom');
    }, 'res-1');

    emitAsk();
    await flush();

    expect(answers()).toStrictEqual([
      { method: 'flow_view_did_answer_localization', event_id: 'evt-1' },
    ]);
  });

  it('answers without result when its promise rejects', async () => {
    flowLocalizationRegistry.register(
      () => Promise.reject(new Error('boom')),
      'res-1',
    );

    emitAsk();
    await flush();

    expect(answers()).toStrictEqual([
      { method: 'flow_view_did_answer_localization', event_id: 'evt-1' },
    ]);
  });

  it('answers concurrent asks with their own event ids', async () => {
    let resolveA: (value: string) => void = () => {};
    let resolveB: (value: string) => void = () => {};
    flowLocalizationRegistry.register(
      () => new Promise<string>(resolve => (resolveA = resolve)),
      'res-a',
    );
    flowLocalizationRegistry.register(
      () => new Promise<string>(resolve => (resolveB = resolve)),
      'res-b',
    );

    emitAsk({ event_id: 'evt-a', resolver_id: 'res-a' });
    emitAsk({ event_id: 'evt-b', resolver_id: 'res-b' });
    await flush();
    expect(answers()).toHaveLength(0);

    resolveB('b');
    await flush();
    resolveA('a');
    await flush();

    expect(answers()).toStrictEqual([
      {
        method: 'flow_view_did_answer_localization',
        event_id: 'evt-b',
        result: 'b',
      },
      {
        method: 'flow_view_did_answer_localization',
        event_id: 'evt-a',
        result: 'a',
      },
    ]);
  });

  it('does not answer an ask without event_id', async () => {
    const { event_id: _eventId, ...withoutEventId } =
      EVENT_FLOW_VIEW_DID_ASK_LOCALIZATION;
    emitNativeEvent({
      eventName: 'flow_view_did_ask_localization',
      eventData: withoutEventId,
    });
    await flush();

    expect(nativeMock.handler).not.toHaveBeenCalled();
  });

  it('keeps the ask subscription through removeAllListeners', async () => {
    const subscription = adapty['flowLocalizationResponder'].subscription;
    expect(subscription).not.toBeNull();

    adapty.removeAllListeners();
    flowLocalizationRegistry.register(() => 'pt', 'res-1');

    emitAsk();
    await flush();

    expect(answers()).toStrictEqual([
      FLOW_VIEW_DID_ANSWER_LOCALIZATION_REQUEST,
    ]);
    expect(adapty['flowLocalizationResponder'].subscription).toBe(subscription);
  });

  it('subscribes once across repeated activate calls', async () => {
    await adapty.activate('test_key');
    nativeMock.handler.mockClear();
    flowLocalizationRegistry.register(() => 'pt', 'res-1');

    emitAsk();
    await flush();

    expect(answers()).toHaveLength(1);
  });
});
