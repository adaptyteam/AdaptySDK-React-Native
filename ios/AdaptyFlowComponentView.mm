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

// POC: Swift registry of custom element slots (AdaptyCustomElements.swift)
@interface AdaptyCustomElementSlots : NSObject
+ (BOOL)bindSlot:(UIView *)slot viewId:(NSString *)viewId instanceId:(NSString *)instanceId attachSeq:(NSInteger)attachSeq;
+ (void)didMountForViewId:(NSString *)viewId;
+ (void)unbindSlot:(UIView *)slot viewId:(NSString *)viewId instanceId:(NSString *)instanceId;
@end
NS_ASSUME_NONNULL_END

static NSString *const kCustomElementSlotPrefix = @"adapty-custom-element:";

// nativeID "adapty-custom-element:<instance_id>:<attach_seq>[:<revision>]"; NO for any other child.
// The optional revision is the applied-offer marker, read by Swift; a malformed id is a slot without a binding.
static BOOL AdaptyCustomElementSlotParse(UIView *view, NSString *_Nullable *_Nonnull instanceId, NSInteger *attachSeq)
{
  if (![view isKindOfClass:RCTViewComponentView.class]) {
    return NO;
  }
  NSString *nativeId = ((RCTViewComponentView *)view).nativeId;
  if (![nativeId hasPrefix:kCustomElementSlotPrefix]) {
    return NO;
  }
  NSString *rest = [nativeId substringFromIndex:kCustomElementSlotPrefix.length];
  NSArray<NSString *> *parts = [rest componentsSeparatedByString:@":"];
  *instanceId = nil;
  *attachSeq = -1;
  if ((parts.count == 2 || parts.count == 3) && parts[0].length != 0) {
    NSScanner *scanner = [NSScanner scannerWithString:parts[1]];
    scanner.charactersToBeSkipped = nil;
    NSInteger seq;
    if ([scanner scanInteger:&seq] && scanner.isAtEnd && seq > 0) {
      *instanceId = parts[0];
      *attachSeq = seq;
    }
  }
  return YES;
}

// Fabric host of the Swift wrapper that the legacy view manager also serves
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
// v1 slots ("<epoch>:<handle>:<token>") are adopted by their native lease; a stale one stays unbound.
// A legacy slot that does not match an attached instance stays unbound (a late insert of an old slot).
- (void)mountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index
{
  if ([_wrapper mountCustomElementChild:childComponentView]) {
    return;
  }
  NSString *instanceId = nil;
  NSInteger attachSeq = -1;
  if (!AdaptyCustomElementSlotParse(childComponentView, &instanceId, &attachSeq)) {
    [super mountChildComponentView:childComponentView index:index];
    return;
  }
  if (instanceId != nil) {
    [AdaptyCustomElementSlots bindSlot:childComponentView viewId:_wrapper.viewId instanceId:instanceId attachSeq:attachSeq];
  }
}

// Idempotent: unbinds only if the instance (v1: the lease) still holds this exact child
- (void)unmountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index
{
  if ([_wrapper unmountCustomElementChild:childComponentView]) {
    [childComponentView removeFromSuperview];
    return;
  }
  NSString *instanceId = nil;
  NSInteger attachSeq = -1;
  if (!AdaptyCustomElementSlotParse(childComponentView, &instanceId, &attachSeq)) {
    [super unmountChildComponentView:childComponentView index:index];
    return;
  }
  if (instanceId != nil) {
    [AdaptyCustomElementSlots unbindSlot:childComponentView viewId:_wrapper.viewId instanceId:instanceId];
  }
  [childComponentView removeFromSuperview];
}

// Slot frames and markers are sampled only after a whole transaction has been applied
- (void)mountingTransactionDidMount:(const MountingTransaction &)transaction
               withSurfaceTelemetry:(const SurfaceTelemetry &)surfaceTelemetry
{
  [_wrapper customElementsDidMount];
  [AdaptyCustomElementSlots didMountForViewId:_wrapper.viewId];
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
