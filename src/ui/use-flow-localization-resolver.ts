import { useInsertionEffect, useRef, useState } from 'react';
import { generateId, type FlowCustomLocalizationResolver } from '@adapty/core';
import { flowLocalizationRegistry } from './flow-localization';

/**
 * Keeps `customResolver` registered in {@link flowLocalizationRegistry} under a
 * stable id for the component's lifetime, answering with the resolver of the
 * last commit.
 *
 * @remarks
 * Registered in the insertion phase of the commit that mounts the native view,
 * before native can ask, and unregistered only on real unmount: unlike layout
 * effects, insertion effects are not cleaned up while an `<Activity>` hides the
 * (kept) native view. A cleanup→setup re-run registers the same id again.
 *
 * Returns the id for `localization_strategy.custom_id`, or `undefined` without
 * a resolver.
 *
 * @internal
 */
export function useFlowLocalizationResolverId(
  customResolver: FlowCustomLocalizationResolver | undefined,
): string | undefined {
  const [id] = useState(generateId);
  const resolverRef = useRef<FlowCustomLocalizationResolver | undefined>(
    undefined,
  );
  // Published at commit, so a discarded render can't answer an ask
  useInsertionEffect(() => {
    resolverRef.current = customResolver;
  });
  useInsertionEffect(() => {
    flowLocalizationRegistry.register(
      (preferredLocales, source) =>
        resolverRef.current?.(preferredLocales, source),
      id,
    );
    return () => flowLocalizationRegistry.unregister(id);
  }, [id]);

  return typeof customResolver === 'function' ? id : undefined;
}
