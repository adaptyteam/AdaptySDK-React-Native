/**
 * Sample React Native App
 * https://github.com/facebook/react-native
 *
 * @format
 */

import React, { useEffect } from 'react';
import { Button, Platform, Text } from 'react-native';
import { NavigationContainer, useNavigation } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';

import { adapty, GetPlacementForDefaultAudienceParamsInput } from 'react-native-adapty';
import adaptyVersion from 'react-native-adapty/dist/version';

import { readCredentials, readPlacementId, useJsLogs } from './src/helpers';

import LottieScreen from './src/lottie/LottieScreen';
import HomeScreen from './src/screens/Home';
import LogsScreen from './src/screens/Logs';
import LogPayloadScreen from './src/screens/LogPayload';

const Stack = createNativeStackNavigator();

async function init() {
  // Check credentials (only for this example)
  // This is for demonstration purposes only
  let token: string;
  let placementId: string;
  
  try {
    token = readCredentials();
    placementId = readPlacementId();
  } catch (error: any) {
    console.error('[ADAPTY] Failed to read credentials:', error.message);
    return;
  }

  try {
    console.info('[ADAPTY] Activating Adapty SDK...');
    // Async activate Adapty
    await adapty.activate(token, {
      __ignoreActivationOnFastRefresh: __DEV__,
      logLevel: 'verbose',
    });

    let params: GetPlacementForDefaultAudienceParamsInput = {
      fetchPolicy: 'reload_revalidating_cache_data',
    };

    // Get flow for default audience
    adapty.getFlowForDefaultAudience(placementId, params);
  } catch (error: any) {
    console.warn('[ADAPTY] Error activating Adapty SDK', error.message);
  }
}

init();

const App: React.FC = () => {
  const logs = useJsLogs();

  useEffect(() => {
    adapty.addEventListener('onLatestProfileLoad', data => {
      console.log('NEW PROFILE EVENT', data);
    });

    return () => {
      // Unsubscribe from adapty events
      console.log('[ADAPTY] Unsubscribing from adapty events');
      adapty.removeAllListeners();
    };
  }, []);

  return (
    <NavigationContainer>
      <Stack.Navigator>
        <Stack.Group>
          <Stack.Screen
            name="Home"
            component={HomeScreen}
            options={{
              title: `react-native-adapty@${adaptyVersion}`,
              headerLeft: () => <HeaderButton title="Lottie" screen="Lottie" />,
              headerRight: () => <HeaderButton title="Logs" screen="Logs" />,
            }}
          />
          <Stack.Screen name="Lottie" component={LottieScreen} />
          <Stack.Screen
            name="Logs"
            options={{
              headerRight: () => Platform.OS === 'ios' ? (
                <Text style={{ color: '#4777FF', fontSize: 20 }}>📋</Text>
              ) : null,
            }}>
            {(props: any) => <LogsScreen {...props} logs={logs} />}
          </Stack.Screen>
        </Stack.Group>
        <Stack.Group screenOptions={{ presentation: 'modal' }}>
          <Stack.Screen
            name="LogPayload"
            options={{
              title: 'Log payload',
            }}>
            {(props: any) => <LogPayloadScreen {...props} />}
          </Stack.Screen>
        </Stack.Group>
      </Stack.Navigator>
    </NavigationContainer>
  );
};

const HeaderButton: React.FC<{ title: string; screen: string }> = ({
  title,
  screen,
}) => {
  const navigation = useNavigation<any>();

  return <Button title={title} onPress={() => navigation.navigate(screen)} />;
};

export default App;
