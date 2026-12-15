/**
 * Compile-time checks of the event ids `$bridge` accepts. The calls sit in a
 * function that is never invoked, so nothing subscribes at runtime.
 */
import {
  FLOW_ASK_LOCALIZATION_EVENT_ID,
  FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID,
} from '@adapty/core';
import { $bridge } from '@/bridge';

function typeChecks(): void {
  // The localization ask has no parser, so a parsed subscription never delivers
  // @ts-expect-error
  $bridge.addEventListener(FLOW_ASK_LOCALIZATION_EVENT_ID, () => {});

  $bridge.addRawEventListener(FLOW_ASK_LOCALIZATION_EVENT_ID, () => {});

  // The slot-set event (custom elements v1) is raw only: no flow callback
  // @ts-expect-error
  $bridge.addEventListener(FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID, () => {});

  $bridge.addRawEventListener(FLOW_CUSTOM_ELEMENTS_CHANGED_EVENT_ID, () => {});

  // @ts-expect-error unknown id
  $bridge.addRawEventListener('flow_view_did_apear', () => {});
}

describe('$bridge event ids', () => {
  it('are checked at compile time', () => {
    expect(typeof typeChecks).toBe('function');
  });
});
