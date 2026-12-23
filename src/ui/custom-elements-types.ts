import type React from 'react';
import type { AdaptyFlowMessage } from './types';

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
  /** Localized strings under the keys of the configuration, tags substituted; a declared string that is unresolved is `''`, `null` only for an undeclared key */
  strings: Readonly<Record<string, string | null>>;
  /** Current values of the bindings under the keys of the configuration */
  bindings: Readonly<Record<string, unknown>>;
  assets: Readonly<Record<string, AdaptyCustomElementAsset>>;
  /**
   * Whether the element is enabled in the flow (`false`: it must not take
   * input). The SDK blocks touch, focus and accessibility of a disabled slot
   * (its slot view gets `pointerEvents="none"` and is hidden from
   * accessibility); reflect it in the controls (`editable`, `disabled`) too.
   * On Android a press that starts just after the flow disabled the element,
   * before React has applied it, can still run `onPress`; the SDK does not
   * accept its message (`sendMessage` resolves `false`). Put an action that
   * must not happen twice, or not while disabled, behind the answer:
   * `if (await sendMessage(message)) { … }`. A press handler without a message
   * needs its own guard.
   * On Android it can be `false` during a fade-in while `sendMessage` is still
   * accepted: sending follows `ui_enabled`, not opacity.
   */
  enabled: boolean;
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
   * Resolves `true` when the SDK context of the slot took the message; the
   * SDK may still drop it. A send does not wait for the native bind.
   * Resolves `false` when the element does not accept commands, after the slot
   * or its mount has ended, or on any failure. Commands follow `enabled` on
   * iOS; on Android they follow `ui_enabled` of the element and its ancestors,
   * not opacity, so a send during a fade-in is taken while `enabled` is still
   * `false`.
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
 *
 * A component may suspend (`React.lazy`, `use`). Before its first appearance
 * the authored fallback stays; later the slot keeps the size of the last
 * content and is empty until the component is back.
 * @public
 */
export type AdaptyCustomElements = Readonly<
  Record<string, React.ComponentType<AdaptyCustomElementProps>>
>;
