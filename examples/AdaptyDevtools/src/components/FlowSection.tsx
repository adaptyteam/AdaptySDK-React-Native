import React, { useState } from 'react';
import { Alert, Linking } from 'react-native';
import { createFlowView } from 'react-native-adapty/dist/ui';
import { FlowViewController } from 'react-native-adapty/dist/ui/flow-view-controller';
import {
  adapty,
  AdaptyError,
  AdaptyFlow,
  AdaptyPaywallProduct,
  GetPlacementForDefaultAudienceParamsInput,
} from 'react-native-adapty';

import { Group } from './Group';
import { LineButton } from './LineButton';
import { LineParam } from './LineParam';
import { Bool } from './Bool';
import { readPlacementId } from '../helpers';

interface Props {
  placementId?: string;
}

const countFlowProductIds = (flow: AdaptyFlow): number =>
  flow.paywalls.reduce(
    (count, paywall) => count + paywall.productIdentifiers.length,
    0,
  );

export const FlowSection: React.FC<Props> = ({ placementId }) => {
  const [flow, setFlow] = useState<AdaptyFlow | null>(null);
  const [products, setProducts] = useState<AdaptyPaywallProduct[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // Kept even after the native view is released by destroy() to test SDK's own error,
  const [flowView, setFlowView] = useState<FlowViewController | null>(null);

  const fetchFlow = async () => {
    if (isLoading) return;

    setIsLoading(true);
    try {
      const flow_ = await loadFlow();
      if (flow_) {
        await loadProducts(flow_);
      }
    } finally {
      setIsLoading(false);
    }
  };

  const loadFlow = async (): Promise<AdaptyFlow | null> => {
    try {
      const effectivePlacementId = placementId || readPlacementId();

      console.log(
        '[ADAPTY]: Fetching flow for default audience:',
        effectivePlacementId,
      );

      const params: GetPlacementForDefaultAudienceParamsInput = {
        fetchPolicy: 'reload_revalidating_cache_data',
      };

      const flow_ = await adapty.getFlow(effectivePlacementId, params);
      setFlow(flow_);
      // Products of a previously loaded flow must not linger
      setProducts([]);

      await adapty.logShowFlow(flow_);

      console.log('[ADAPTY] Flow loaded successfully:', flow_.name);
      return flow_;
    } catch (error: any) {
      console.log('[ADAPTY] Error getting flow:', error.message);
      if (error instanceof AdaptyError) {
        Alert.alert(
          `Error fetching flow #${error.adaptyCode}`,
          error.localizedDescription,
        );
      }
      return null;
    }
  };

  const loadProducts = async (flow_: AdaptyFlow) => {
    // The SDK rejects an empty product ID set with noProductIDsFound (#1000)
    if (countFlowProductIds(flow_) === 0) {
      console.log(
        '[ADAPTY] Flow has no products, skipping getPaywallProducts:',
        flow_.name,
      );
      return;
    }

    try {
      const products_ = await adapty.getPaywallProducts(flow_);
      setProducts(products_);
      console.log('[ADAPTY] Flow products loaded:', products_.length);
    } catch (error: any) {
      // The flow itself is loaded and can still be presented
      console.log('[ADAPTY] Error getting flow products:', error.message);
      if (error instanceof AdaptyError) {
        Alert.alert(
          `Error fetching flow products #${error.adaptyCode}`,
          `Flow "${flow_.name}" is loaded, its products are not.\n\n${error.localizedDescription}`,
        );
      }
    }
  };

  const presentFlow = async () => {
    if (!flow) {
      Alert.alert('Error', 'Flow not loaded. Please load flow first.');
      return;
    }

    let view: FlowViewController | null = null;

    try {
      // Create flow view
      view = await createFlowView(flow, {
        preferredLocales: [],
        customTags: {
          USERNAME: 'User',
          CITY: 'React Native',
        },
      });

      console.log('[ADAPTY] Flow view created successfully');
      setFlowView(view);
    } catch (error: any) {
      console.log('[ADAPTY] Failed to create flow view:', error.message);
      if (error instanceof AdaptyError) {
        Alert.alert('Failed to create flow view', error.message);
      }
      return;
    }

    if (!view) {
      Alert.alert('Error', 'Failed to create flow view');
      return;
    }

    // Register event handlers
    view.setEventHandlers({
      onCloseButtonPress() {
        console.log('[ADAPTY]: Close button pressed');
        return true;
      },
      onAndroidSystemBack() {
        console.log('[ADAPTY]: Android system back');
        return false;
      },
      onProductSelected(productId) {
        console.log('[ADAPTY]: Product selected', productId);
        return false;
      },
      onLoadingProductsFailed(error) {
        console.log('[ADAPTY]: Loading products failed', error);
        return false;
      },
      onPurchaseCompleted(purchaseResult, product) {
        console.log(
          '[ADAPTY]: Purchase completed. Result:',
          purchaseResult,
          'Product:',
          product,
        );

        switch (purchaseResult.type) {
          case 'success':
            console.log('Access levels:', purchaseResult.profile.accessLevels);
            const isSubscribed =
              purchaseResult.profile?.accessLevels?.['premium']?.isActive;
            console.log('Is subscribed:', isSubscribed);
            break;
          case 'user_cancelled':
            console.log('User cancelled purchase');
            break;
          case 'pending':
            console.log('Purchase is pending');
            break;
        }

        return purchaseResult.type !== 'user_cancelled';
      },
      onPurchaseFailed(error, product) {
        console.log(
          '[ADAPTY]: Purchase failed. Error:',
          error,
          'Product:',
          product,
        );
        return false;
      },
      onPurchaseStarted(product) {
        console.log('[ADAPTY]: Purchase started', product);
        return false;
      },
      onError(error) {
        console.log('[ADAPTY]: Flow view error', error);
        Alert.alert('Flow view error', error.message);
        return false;
      },
      onRestoreStarted() {
        console.log('[ADAPTY]: Restore started');
        return false;
      },
      onRestoreCompleted(profile) {
        console.log('[ADAPTY]: Restore completed', profile);
        return true;
      },
      onRestoreFailed(error) {
        console.log('[ADAPTY]: Restore failed', error);
        return false;
      },
      onCustomAction(actionId) {
        console.log('[ADAPTY]: Custom action', actionId);
        return false;
      },
      onUrlPress(url) {
        console.log('[ADAPTY]: URL press', url);
        Linking.openURL(url);
        return false;
      },
      onWebPaymentNavigationFinished(product, error) {
        console.log(
          '[ADAPTY]: Web payment navigation finished',
          product || error,
        );
        return false;
      },
      onAppeared() {
        console.log('[ADAPTY]: Flow appeared');
        return false;
      },
      onDisappeared() {
        console.log('[ADAPTY]: Flow disappeared');
        return false;
      },
      onRequestAppReview() {
        console.log('[ADAPTY]: App review requested');
        return false;
      },
      onAnalytics(name, params) {
        console.log('[ADAPTY]: Analytics event', name, params);
        return false;
      },
    });

    try {
      await view.present();
      console.log('[ADAPTY] Flow presented successfully');
    } catch (error: any) {
      console.log('[ADAPTY] Failed to present flow:', error.message);
      if (error instanceof AdaptyError) {
        Alert.alert('Failed to present flow', error.message);
      }
    }
  };

  const presentExistingFlow = async () => {
    if (!flowView) {
      Alert.alert('Error', 'No flow view. Present the flow first.');
      return;
    }

    try {
      await flowView.present();
      console.log('[ADAPTY] Existing flow presented');
    } catch (error: any) {
      console.log('[ADAPTY] Failed to present existing flow:', error.message);
      Alert.alert('Failed to present existing flow', error.message);
    }
  };

  const dismissFlowKeepingView = async () => {
    if (!flowView) {
      Alert.alert('Error', 'No flow view to dismiss.');
      return;
    }

    try {
      await flowView.dismiss({ destroy: false });
      console.log('[ADAPTY] Flow dismissed, view kept alive');
    } catch (error: any) {
      console.log('[ADAPTY] Failed to dismiss flow:', error.message);
      Alert.alert('Failed to dismiss flow', error.message);
    }
  };

  const destroyFlowView = async () => {
    if (!flowView) {
      Alert.alert('Error', 'No flow view to destroy.');
      return;
    }

    try {
      await flowView.destroy();
      console.log('[ADAPTY] Flow view destroyed');
    } catch (error: any) {
      console.log('[ADAPTY] Failed to destroy flow view:', error.message);
      Alert.alert('Failed to destroy flow view', error.message);
    }
  };

  const renderFlowInfo = () => {
    if (!flow) return null;

    return (
      <>
        <LineParam label="Flow Name" value={flow.name} bordered />
        <LineParam label="Variation ID" value={flow.variationId} bordered />
        <LineParam
          label="Revision"
          value={flow.placement.revision.toString()}
          bordered
        />
        <LineParam
          label="Has Remote Config"
          value={<Bool value={!!flow.remoteConfigs?.length} />}
          bordered
        />
        <LineParam
          label="Paywalls Count"
          value={flow.paywalls.length.toString()}
          bordered
        />
        <LineParam
          label="Product IDs in Flow"
          value={countFlowProductIds(flow).toString()}
          bordered
        />
        <LineParam
          label="Products Count"
          value={products.length.toString()}
          bordered={products.length > 0}
        />

        {products.map((product, index) => (
          <LineParam
            key={product.vendorProductId}
            label={`  ${product.localizedTitle}`}
            value={product.price?.localizedString || 'N/A'}
            bordered={index < products.length - 1}
          />
        ))}
      </>
    );
  };

  return (
    <Group title="Flow" postfix="Default Audience">
      <LineButton
        text={flow ? 'Refresh Flow' : 'Load Flow'}
        bordered
        topRadius
        loading={isLoading}
        onPress={fetchFlow}
      />

      <LineButton
        text="Present Flow"
        bordered
        disabled={!flow}
        onPress={presentFlow}
      />

      <LineButton
        text="Present Existing"
        bordered
        disabled={!flowView}
        onPress={presentExistingFlow}
      />

      <LineButton
        text="Dismiss (keep alive)"
        bordered
        disabled={!flowView}
        onPress={dismissFlowKeepingView}
      />

      <LineButton
        text="Destroy View"
        bordered={!!flow}
        bottomRadius={!flow}
        disabled={!flowView}
        onPress={destroyFlowView}
      />

      {renderFlowInfo()}
    </Group>
  );
};
