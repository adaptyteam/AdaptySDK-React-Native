import React from 'react';
import { Alert, Button, Platform } from 'react-native';
import { adapty } from 'react-native-adapty';
import { createFlowView } from 'react-native-adapty/dist/ui';

// The placement exists only in assets/ios/lottie_fallback.json, not in the Adapty Dashboard
const PLACEMENT_ID = 'lottie-example';

async function showFlow() {
  try {
    await adapty.setFallback({
      ios: { fileName: 'lottie_fallback.json' },
      // Not used: the button is iOS only
      android: { relativeAssetPath: 'lottie_fallback.json' },
    });
    const flow = await adapty.getFlow(PLACEMENT_ID);
    const view = await createFlowView(flow, { preferredLocales: [] });
    await view.present();
  } catch (error: any) {
    Alert.alert('Failed to show the flow', error.message);
  }
}

/** Without react-native-adapty-lottie the flow shows the fallback of the element. */
const LottieFlowButton: React.FC = () =>
  // The Lottie addon does not support Android yet
  Platform.OS === 'ios' ? (
    <Button title="Show flow with adapty.lottie" onPress={showFlow} />
  ) : null;

export default LottieFlowButton;
