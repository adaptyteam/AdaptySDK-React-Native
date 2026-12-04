import type { EmitterSubscription } from 'react-native';
import {
  FLOW_ASK_LOCALIZATION_EVENT_ID,
  FlowLocalizationResolverRegistry,
  parseFlowLocalizationEvent,
  type FlowDidAskLocalizationEvent,
} from '@adapty/core';
import { $bridge } from '@/bridge';
import { Log, LogContext } from '@/logger';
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
      (json: string) => this.answer(json),
    );
  }

  private answer(json: string): void {
    const ctx = new LogContext();
    const log = ctx.event({ methodName: FLOW_ASK_LOCALIZATION_EVENT_ID });

    log.start(() => ({ json }));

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

    const resolution = flowLocalizationRegistry.resolve(ask);
    const result = resolution.locale;
    if (
      resolution.locale === undefined &&
      resolution.reason !== 'no_answer' &&
      resolution.reason !== 'unknown_resolver'
    ) {
      const { reason, error } = resolution;
      Log.warn(
        FLOW_ASK_LOCALIZATION_EVENT_ID,
        () =>
          `Custom localization resolver gave no localization (${reason}); the fallback resolver is used. It must synchronously return a localization id or undefined.`,
        () => ({ reason, error, eventId: ask.eventId }),
      );
    }

    const body: Req['FlowViewDidAnswerLocalization.Request'] = {
      method: 'flow_view_did_answer_localization',
      event_id: ask.eventId,
      ...(result !== undefined && { result }),
    };

    $bridge
      .request(
        'flow_view_did_answer_localization',
        JSON.stringify(body),
        'Void',
        ctx,
      )
      .then(
        () => log.success(() => ({ eventId: ask.eventId, result })),
        (error: unknown) => log.failed(() => ({ error, eventId: ask.eventId })),
      );
  }
}
