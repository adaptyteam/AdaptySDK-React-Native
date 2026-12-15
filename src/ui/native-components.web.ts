// Web has no native views and NativeComponentRegistry breaks the web bundle.
import { AdaptyFlowViewMock } from './AdaptyFlowView.mock';
import { AdaptyOnboardingViewMock } from './AdaptyOnboardingView.mock';

export const AdaptyFlowViewHost = AdaptyFlowViewMock;
export const AdaptyOnboardingViewHost = AdaptyOnboardingViewMock;

// Same as native-components.ts: web renders no slots, but the import must resolve
/** @internal */
export const customElementSlotMarker = (
  epoch: number,
  handle: string,
  token: number,
): string => `${epoch}:${handle}:${token}`;
