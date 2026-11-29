import type { EmitterSubscription } from 'react-native';
import {
  FLOW_ASK_LOCALIZATION_EVENT_ID,
  FlowLocalizationResolverRegistry,
  parseFlowLocalizationEvent,
  type FlowDidAskLocalizationEvent,
} from '@adapty/core';
import { $bridge } from '@/bridge';
import { LogContext } from '@/logger';
import type { Req } from '@/types/schema';

/**
 * Custom localization resolvers of flow views being created.
 * @internal
 */
export const flowLocalizationRegistry = new FlowLocalizationResolverRegistry();

/**
 * Answers `flow_view_did_ask_localization` from {@link flowLocalizationRegistry}.
 *
 * @remarks
 * The subscription must outlive `removeAllListeners()`: native gates events on
 * the listener count, and an unanswered ask stalls view creation until timeout.
 * @internal
 */
export class FlowLocalizationResponder {
  private _subscription: EmitterSubscription | null = null;

  get subscription(): EmitterSubscription | null {
    return this._subscription;
  }

  subscribe(): void {
    if (this._subscription) return;
    // Raw: the generic parsers return null for this view-less event
    this._subscription = $bridge.addRawEventListener(
      FLOW_ASK_LOCALIZATION_EVENT_ID,
      (json: string) => void this.answer(json),
    );
  }

  private async answer(json: string): Promise<void> {
    const ctx = new LogContext();
    const log = ctx.event({ methodName: FLOW_ASK_LOCALIZATION_EVENT_ID });

    let event: FlowDidAskLocalizationEvent | null;
    try {
      event = parseFlowLocalizationEvent(json);
    } catch (error) {
      log.failed(() => ({ error }));
      return;
    }
    if (!event) {
      log.failed(() => ({ reason: 'unexpected_event', json }));
      return;
    }
    const ask = event;
    log.start(() => ({ eventId: ask.eventId, resolverId: ask.resolverId }));

    let result: string | undefined;
    try {
      result = await flowLocalizationRegistry.resolve(ask);
    } catch (error) {
      log.failed(() => ({ error, reason: 'resolver_failed' }));
    }

    const body: Req['FlowViewDidAnswerLocalization.Request'] = {
      method: 'flow_view_did_answer_localization',
      event_id: ask.eventId,
      ...(result !== undefined && { result }),
    };

    try {
      await $bridge.request(
        'flow_view_did_answer_localization',
        JSON.stringify(body),
        'Void',
        ctx,
      );
      log.success(() => ({ eventId: ask.eventId, result }));
    } catch (error) {
      log.failed(() => ({ error, eventId: ask.eventId }));
    }
  }
}
