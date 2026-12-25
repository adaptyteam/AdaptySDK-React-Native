import LottieView from 'lottie-react-native';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import LottieFlowButton from './LottieFlowButton';

/** lottie-react-native and the Lottie addon of Adapty flows in one app. */
const LottieScreen: React.FC = () => (
  <View style={styles.container}>
    <Text>lottie-react-native</Text>
    <LottieView
      source={require('./animation.json')}
      autoPlay
      loop
      style={styles.animation}
    />
    <LottieFlowButton />
  </View>
);

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    flex: 1,
    gap: 16,
    justifyContent: 'center',
  },
  animation: { height: 240, width: 240 },
});

export default LottieScreen;
