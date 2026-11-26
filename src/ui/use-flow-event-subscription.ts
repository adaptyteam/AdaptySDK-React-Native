import { RefObject, useInsertionEffect, useLayoutEffect, useRef } from 'react';
import { Log } from '@/logger';
import { createFlowEventHandlers } from './create-flow-event-handlers';
import {
  DEFAULT_FLOW_EVENT_HANDLERS,
  FlowEventHandlers,
  STALE_FLOW_EVENT_HANDLERS,
} from './types';

type Published = {
  viewId: string;
  handlers: Partial<FlowEventHandlers>;
};

/**
 * Subscribes to native flow events for `viewId` once per view, reading the
 * handlers of the last commit so callback identity changes don't churn the
 * native listeners. Re-subscribes only when `viewId` changes. Omitted handlers
 * fall back to {@link DEFAULT_FLOW_EVENT_HANDLERS}. Events of a `viewId` that is
 * not the committed one go to {@link STALE_FLOW_EVENT_HANDLERS}: no user
 * callbacks, no default UI actions.
 *
 * Subscribes in the layout phase, before native setup, so early native events
 * are not lost.
 *
 * Returns the id of the last committed render (`null` after unmount or while
 * hidden by `<Activity>`). On updates of a visible view it is published before
 * the commit's layout effects; on first mount and on `<Activity>` show, in this
 * hook's own layout effect.
 *
 * @internal
 */
export function useFlowEventSubscription(
  handlers: Partial<FlowEventHandlers>,
  viewId: string,
): RefObject<string | null> {
  // Id and handlers are published together at commit, never from a render
  // that may not commit (transition, Suspense)
  const publishedRef = useRef<Published | null>(null);
  const committedIdRef = useRef<string | null>(null);
  // Latest committed values, kept while hidden to restore on <Activity> show
  const latestRef = useRef<Published>({ handlers, viewId });
  const visibleRef = useRef(false);
  // Updates of a visible view: published at commit before any layout effect,
  // so earlier siblings see the new id
  useInsertionEffect(() => {
    latestRef.current = { handlers, viewId };
    if (!visibleRef.current) return;
    publishedRef.current = latestRef.current;
    committedIdRef.current = viewId;
  });
  // Insertion effects don't re-run on <Activity> show: restore here; clear only
  // on unmount or hide, a per-commit cleanup would null them mid-commit
  useLayoutEffect(() => {
    visibleRef.current = true;
    publishedRef.current = latestRef.current;
    committedIdRef.current = latestRef.current.viewId;
    return () => {
      visibleRef.current = false;
      publishedRef.current = null;
      committedIdRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    // (DEFAULT has 21 keys; onAndroidSystemBack/onDisappeared aren't props.)
    const wrappers: Record<string, (...args: unknown[]) => unknown> = {};
    (
      Object.keys(DEFAULT_FLOW_EVENT_HANDLERS) as (keyof FlowEventHandlers)[]
    ).forEach(key => {
      wrappers[key] = (...args: unknown[]): unknown => {
        const published = publishedRef.current;
        let handler: unknown;
        if (published?.viewId === viewId) {
          handler = published.handlers[key] ?? DEFAULT_FLOW_EVENT_HANDLERS[key];
        } else {
          Log.verbose(
            key,
            () => 'Event of a stale flow view configuration',
            () => ({ viewId }),
          );
          handler = STALE_FLOW_EVENT_HANDLERS[key];
        }
        return (handler as (...handlerArgs: unknown[]) => unknown)(...args);
      };
    });

    return createFlowEventHandlers(
      wrappers as unknown as Partial<FlowEventHandlers>,
      viewId,
    );
  }, [viewId]);

  return committedIdRef;
}
