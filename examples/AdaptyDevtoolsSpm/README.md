# AdaptyDevtoolsSpm

The same devtools UI as [`examples/AdaptyDevtools`](../AdaptyDevtools), but the iOS project is
integrated through React Native's **[Swift Package Manager support](https://reactnative.dev/blog/2026/12/09/react-native-0.89#swift-package-manager-default-for-new-projects)**
(`npx react-native spm`, RN 0.87+, the default for new apps since 0.89) instead of CocoaPods.

> **`src/` is generated — do not edit it here.** Its contents are mirrored from
> `examples/AdaptyDevtools/src`, the single source of truth for the UI. See
> [JS sources](#js-sources) below.

It exists to exercise the SwiftPM path of `react-native-adapty` — the repo's root
[`Package.swift`](../../Package.swift) — which CocoaPods never reads.

## iOS: no `pod install`

There is no CocoaPods integration here. `ios/Podfile` is kept **as a marker only**: the React
Native CLI resolves `project.ios.sourceDir` from the Podfile's location and autolinking fails
without it. Do not add pods to it and do not run `pod install` — that would break the SwiftPM
package graph.

The SwiftPM equivalent of `pod install` is:

```sh
yarn update-native-modules      # = cd ios && npx react-native spm
```

Run it after a fresh clone, after every `yarn install`, and after every `yarn update-sdk-full`.

Since RN 0.88 it also generates `ios/ReactNativeSPM/` (the `ReactNativeSPM.xcconfig` the app target
is based on, and the scripts its build phases run). Those files are committed — the Xcode project
references them.

> `yarn install` also **replaces the locally built SDK** with the published `latest` from npm
> (`react-native-adapty` is declared as `"latest"`, same as in `examples/AdaptyDevtools`). After any
> install, re-run `yarn update-sdk-full && yarn update-native-modules` — otherwise you are testing
> the released SDK, and `yarn tsc` will fail on APIs that only exist in this working copy.

> **Why it is not optional.** The Xcode project carries a `Sync SPM Autolinking` build phase that
> regenerates the autolinking manifest, but it runs *inside* the build — after Xcode has already
> resolved the package graph. A build started right after the SDK was reinstalled therefore
> **succeeds while silently omitting the dependency**. Always run the command above first.

## JS sources

`src/` is **not committed** — only `src/.gitkeep` is. Everything else in it is a verbatim mirror
of `examples/AdaptyDevtools/src`:

```sh
yarn sync-src     # rsync -a --delete --exclude .gitkeep ../AdaptyDevtools/src/ ./src/
```

So there is one copy of the devtools UI to maintain, not two.

- **Edit `examples/AdaptyDevtools/src`**, then run `yarn sync-src` here. Editing `src/` in this app
  is pointless: `--delete` wipes anything that is not upstream on the next sync.
- Keep shared UI changes compatible with both examples.
- The sync runs automatically from `postinstall` and `prestart`. It is also an explicit step in the
  `build-ios-spm` and Kids Mode CI jobs, because those skip `yarn install` on a `node_modules` cache
  hit and would otherwise build against an empty `src/`.
- After a fresh clone, `src/` holds only `.gitkeep`. Until it is synced, `yarn tsc` and any iOS
  build that bundles JS will fail on unresolved imports from `App.tsx`.

`App.tsx` is the one UI file kept locally — it is the app's entry point, so it stays committed and
is not overwritten by the sync.

## Local SDK build

```sh
yarn update-sdk-full            # build react-native-adapty from this repo and install it here
yarn update-native-modules      # re-run SwiftPM autolinking (see above)
```

## Run

```sh
yarn credentials                # writes .adapty-credentials.json (gitignored)
yarn start                      # Metro
yarn ios                        # or: yarn android
```

`yarn credentials` also rewrites `PRODUCT_BUNDLE_IDENTIFIER` in `project.pbxproj`. That change is
local only — the committed project keeps the template identifier, so revert the pbxproj before
committing.

## Third-party native dependencies

`react-native-screens` and `react-native-safe-area-context` ship their own `Package.swift`, which
`npx react-native spm` uses as is, so nothing is scaffolded or patched.

## Lottie in flows

The `Lottie` screen shows two animations: one of `lottie-react-native` and, by the button (iOS only), one
of the `adapty.lottie` element of a flow. The flow is bundled in `assets/ios/lottie_fallback.json`, no setup
in the Adapty Dashboard is needed. Its animation is `src/lottie/animation.json` in base64.

The screen is in `src/lottie/`, so it is mirrored from `examples/AdaptyDevtools` like the rest of
`src/`, see [JS sources](#js-sources).

Without the addon [`react-native-adapty-lottie`](https://github.com/adaptyteam/AdaptySDK-Addon-Lottie/tree/main/react-native)
the flow shows the fallback of the element. The addon is not published yet, so it is not in
`package.json`. To try it, install it from a checkout, `ADDON` is the path to it. Do not commit the
changes of `package.json` and `yarn.lock`:

```sh
ADDON=../../../AdaptySDK-Addon-Lottie/react-native
yarn add "file:$ADDON/$(cd "$ADDON" && npm pack | tail -1)"
yarn update-sdk-full && yarn update-native-modules
```

## Kids Mode

**This example builds with Kids Mode OFF — the same trait configuration shipping users get.**
Kids Mode (COPPA / App Store Kids Category) is opt-in here: the SDK's `AdaptyReactNativeKidsMode`
trait forwards to AdaptySDK-iOS's `KidsMode` trait, which compiles out all IDFA / AdSupport /
AppTrackingTransparency code.

```sh
yarn kids-mode:enable     # opt in
yarn kids-mode:disable    # back to the default
```

Both are just the SDK's own CLI — `adapty-spm-kids-mode enable|disable` — which edits **the
installed copy** at `node_modules/react-native-adapty/Package.swift`, never the repo's tracked
manifest.

## Android

Unchanged from the standard template — SwiftPM affects iOS only. Android CI coverage lives with
`examples/AdaptyDevtools`; this app is not built for Android in CI.
