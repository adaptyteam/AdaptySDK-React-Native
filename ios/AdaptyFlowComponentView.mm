#ifdef RCT_NEW_ARCH_ENABLED
#import <React/RCTViewComponentView.h>
#import <React/RCTMountingTransactionObserving.h>
#import <React/RCTFabricComponentsPlugins.h>
#import <react/renderer/components/RNAdaptySpec/ComponentDescriptors.h>
#import <react/renderer/components/RNAdaptySpec/Props.h>
#import <react/renderer/components/RNAdaptySpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

NS_ASSUME_NONNULL_BEGIN
// Mirrors the Swift class by hand; never import any *-Swift.h here.
// Custom elements v1 (AdaptyCustomElementsV1.swift): the child methods return NO for a child that is not a v1 slot
@interface AdaptyFlowWrapperView : UIView
@property (nonatomic, strong) NSString *viewId;
@property (nonatomic, strong) NSString *flowJson;
@property (nonatomic, copy) NSArray<NSString *> *customElementTypes;
- (void)dispose;
- (BOOL)mountCustomElementChild:(UIView *)child;
- (BOOL)unmountCustomElementChild:(UIView *)child;
- (void)customElementsDidMount;
@end

NS_ASSUME_NONNULL_END

// Fabric host of the Swift wrapper that the Paper view manager also serves
@interface AdaptyFlowComponentView : RCTViewComponentView <RCTAdaptyFlowViewViewProtocol, RCTMountingTransactionObserving>
@end

@implementation AdaptyFlowComponentView {
  AdaptyFlowWrapperView *_wrapper;
}

// Registers through RCTViewComponentView +load where the C provider is compiled out (dynamic frameworks)
+ (void)load
{
  [super load];
}

+ (ComponentDescriptorProvider)componentDescriptorProvider
{
  return concreteComponentDescriptorProvider<AdaptyFlowViewComponentDescriptor>();
}

// The wrapper owns a native view tied to viewId, so it is never reused for another instance
+ (BOOL)shouldBeRecycled
{
  return NO;
}

- (instancetype)initWithFrame:(CGRect)frame
{
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps = std::make_shared<const AdaptyFlowViewProps>();
    _props = defaultProps;
    _wrapper = [[AdaptyFlowWrapperView alloc] initWithFrame:CGRectZero];
    self.contentView = _wrapper;
  }
  return self;
}

// Custom element slots are not mounted here: the flow adopts them inside its SwiftUI tree.
// v1 slots ("<epoch>:<handle>:<token>") are bound to their native slot; a stale one stays unbound.
- (void)mountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index
{
  if ([_wrapper mountCustomElementChild:childComponentView]) {
    return;
  }
  [super mountChildComponentView:childComponentView index:index];
}

// Idempotent: unbinds only the binding of this exact child. The SDK also removes a child when its
// slot ends or is rebound; the adapter removes exactly its own, so a late unmount cannot pull a
// child out of a slot that took it since.
- (void)unmountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index
{
  if ([_wrapper unmountCustomElementChild:childComponentView]) {
    return;
  }
  [super unmountChildComponentView:childComponentView index:index];
}

// Slot frames and markers are sampled only after a whole transaction has been applied
- (void)mountingTransactionDidMount:(const MountingTransaction &)transaction
               withSurfaceTelemetry:(const SurfaceTelemetry &)surfaceTelemetry
{
  [_wrapper customElementsDidMount];
}

// Host drop: the view is never recycled, so this is the end of its configuration
- (void)invalidate
{
  [_wrapper dispose];
  [super invalidate];
}

- (void)updateProps:(const Props::Shared &)props oldProps:(const Props::Shared &)oldProps
{
  const auto &oldViewProps = *std::static_pointer_cast<const AdaptyFlowViewProps>(_props);
  const auto &newViewProps = *std::static_pointer_cast<const AdaptyFlowViewProps>(props);
  if (oldViewProps.viewId != newViewProps.viewId) {
    _wrapper.viewId = [NSString stringWithUTF8String:newViewProps.viewId.c_str()] ?: @"";
  }
  if (oldViewProps.flowJson != newViewProps.flowJson) {
    _wrapper.flowJson = [NSString stringWithUTF8String:newViewProps.flowJson.c_str()] ?: @"";
  }
  if (oldViewProps.customElementTypes != newViewProps.customElementTypes) {
    NSMutableArray<NSString *> *types = [NSMutableArray arrayWithCapacity:newViewProps.customElementTypes.size()];
    for (const auto &type : newViewProps.customElementTypes) {
      [types addObject:[NSString stringWithUTF8String:type.c_str()] ?: @""];
    }
    _wrapper.customElementTypes = types;
  }
  [super updateProps:props oldProps:oldProps];
}

@end

// C linkage: RN 0.75-0.76 static builds reference it from the generated RCTThirdPartyFabricComponentsProvider
extern "C" Class<RCTComponentViewProtocol> AdaptyFlowViewCls(void);
Class<RCTComponentViewProtocol> AdaptyFlowViewCls(void)
{
  return AdaptyFlowComponentView.class;
}
#endif
