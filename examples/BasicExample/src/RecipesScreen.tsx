import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { adapty, createFlowView, LogLevel } from 'react-native-adapty';
import type {
  AdaptyProfile,
  AdaptyFlow,
  AdaptyPurchaseResult,
  AdaptyPaywallProduct,
} from 'react-native-adapty';
import { readCredentials, readPlacementId } from './helpers';
import { recipes, Recipe } from './recipes';
import { styles } from './styles';

export default function RecipesScreen() {
  // State management
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfile] = useState<AdaptyProfile | null>(null);
  const [flow, setFlow] = useState<AdaptyFlow | null>(null);
  const [selectedRecipe, setSelectedRecipe] = useState<Recipe | null>(null);

  // Initialize Adapty SDK on mount
  useEffect(() => {
    initializeAdapty();
  }, []);

  // Initialize Adapty: activate, load profile, load flow
  const initializeAdapty = async () => {
    try {
      setIsLoading(true);
      setError(null);

      // Step 0: Set log level (NOTE: This is for debugging in example app only. Don't use VERBOSE in production.)
      await adapty.setLogLevel(LogLevel.VERBOSE);

      // Step 1: Activate SDK
      await adapty.activate(readCredentials(), {
        __ignoreActivationOnFastRefresh: __DEV__,
      });

      // Step 2: Get user profile
      const userProfile = await adapty.getProfile();
      setProfile(userProfile);

      // Step 3: Load flow
      const flowData = await adapty.getFlow(readPlacementId());
      setFlow(flowData);

      setIsLoading(false);
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Failed to initialize Adapty SDK';
      setError(errorMessage);
      setIsLoading(false);
    }
  };

  // Check if user has premium access
  const isPremiumActive = profile?.accessLevels?.['premium']?.isActive ?? false;

  // Handle recipe click
  const handleRecipeClick = async (recipe: Recipe) => {
    // If recipe is not premium or user has premium access, show details
    const isRecipeFree = !recipe.isPremium;
    if (isRecipeFree || isPremiumActive) {
      setSelectedRecipe(recipe);
      return;
    }

    // Otherwise, show flow
    await showFlow();
  };

  // Show flow using Flow Builder
  const showFlow = async () => {
    if (!flow) {
      setError('Flow not loaded. Please try again.');
      return;
    }

    try {
      // Create flow view
      const view = await createFlowView(flow, { preferredLocales: [] });

      // Set up event handlers
      await view.setEventHandlers({
        onPurchaseCompleted: (
          purchaseResult: AdaptyPurchaseResult,
          _product: AdaptyPaywallProduct,
        ) => {
          // Purchase completed successfully
          if (purchaseResult.type === 'success') {
            // Update profile to reflect new access level
            setProfile(purchaseResult.profile);
            // Close flow by returning true
            return true;
          }
          // Don't close for cancelled or pending purchases
          return false;
        },
      });

      // Present the flow
      await view.present();
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Failed to show flow';
      setError(errorMessage);
    }
  };

  // Go back from recipe detail view
  const handleBack = () => {
    setSelectedRecipe(null);
  };

  // Loading state
  if (isLoading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#007bff" />
          <Text style={styles.loadingText}>Loading Adapty SDK...</Text>
        </View>
      </SafeAreaView>
    );
  }

  // Detail view for selected recipe
  if (selectedRecipe) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.detailView}>
          <Text style={styles.detailTitle}>{selectedRecipe.title}</Text>
          <Text style={styles.detailDescription}>
            {selectedRecipe.description}
          </Text>
          <TouchableOpacity style={styles.backButton} onPress={handleBack}>
            <Text style={styles.backButtonText}>← Back to Recipes</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  // Main recipe list view
  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>Adapty Recipes (RN)</Text>
        </View>

        {/* Error display */}
        {error && (
          <View style={styles.errorContainer}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}

        {/* Premium status bar */}
        <View
          style={[
            styles.statusBar,
            isPremiumActive ? styles.statusPremium : styles.statusFree,
          ]}
        >
          <Text style={styles.statusText}>
            {isPremiumActive ? '✓ Premium Active' : 'Free Plan'}
          </Text>
        </View>

        {/* Basic Recipes Section */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Basic Recipes (Free)</Text>
          {recipes
            .filter(recipe => !recipe.isPremium)
            .map(recipe => (
              <TouchableOpacity
                key={recipe.id}
                style={styles.recipeCard}
                onPress={() => handleRecipeClick(recipe)}
              >
                <Text style={styles.recipeTitle}>{recipe.title}</Text>
                <Text style={styles.recipeDescription}>
                  {recipe.description}
                </Text>
              </TouchableOpacity>
            ))}
        </View>

        {/* Premium Recipes Section */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Premium Recipes</Text>
          {recipes
            .filter(recipe => recipe.isPremium)
            .map(recipe => (
              <TouchableOpacity
                key={recipe.id}
                style={[
                  styles.recipeCard,
                  !isPremiumActive && styles.recipeCardLocked,
                ]}
                onPress={() => handleRecipeClick(recipe)}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  {!isPremiumActive && <Text style={styles.lockIcon}>🔒</Text>}
                  <Text style={styles.recipeTitle}>{recipe.title}</Text>
                </View>
                <Text style={styles.recipeDescription}>
                  {recipe.description}
                </Text>
              </TouchableOpacity>
            ))}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
