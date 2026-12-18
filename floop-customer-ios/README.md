# Floop customer — iOS app

Capacitor 8.5.3 (Swift Package Manager, no CocoaPods). Bundle ID
`com.floop.customer`, name **Floop**, iPhone only, portrait, iOS 15+,
version 1.0.0 (1).

Web content: customer build **b944** (`20261001gu-b944`, the Dec 18 preview —
live web was b937 when this was made). To update the app content, replace
`www/` with the chosen customer build (no `src-app.js`, no APK), then
`npx cap sync ios`.

Plugins, only what the app uses: `@capacitor/app`, `@capacitor/geolocation`,
`@capacitor/push-notifications`. Camera, Haptics and Firebase Authentication
were removed — the web code never calls them, and unused plugins invite App
Store questions. Phone OTP in the web code is Firebase web auth.

Permissions: location when-in-use only. No camera, photos, microphone or
tracking. All network hosts are HTTPS, so no App Transport Security
exceptions.

Icon: Lokesh's option A, the full new logo, 1024×1024 on white, no alpha.
Launch screen: same logo centred on white; the animated logo splash inside
the web app follows it.

## Build

No Mac here — GitHub Actions `macos-15` does it
(`.github/workflows/ios-build.yml`, branch `ios-customer`). The repo is
public, so macOS minutes are free. Current workflow is an **unsigned
simulator compile proof**. A real device/TestFlight/App Store build needs
signing (below).

Local Mac equivalent:

```bash
npm ci --ignore-scripts
npx cap sync ios
open ios/App/App.xcodeproj
```

## Still needed before a real build

1. **Apple Developer Program** ($99/year), Lokesh's account. Then App ID
   `com.floop.customer` with Push Notifications capability, and an App Store
   Connect API key added by Lokesh to GitHub secrets (never chat).
2. **Firebase iOS app**: Firebase Console → FLOOP (`floop-d2ffa`) → Add app →
   iOS → `com.floop.customer` → download `GoogleService-Info.plist`. It is
   not on disk today.
3. **APNs**: Apple Developer → Keys → APNs key (.p8), uploaded to Firebase
   Cloud Messaging settings. Note: `@capacitor/push-notifications` on iOS
   returns an APNs token, not an FCM token, so the current FCM backend sender
   will not deliver to it as-is. The clean fix is
   `@capacitor-firebase/messaging` once the plist exists, or direct APNs in
   the backend. Push registration failure is handled in the web code, so the
   app runs without it.
4. Real OTP (Firebase Console Phone provider + SMS regions) or an Apple
   review account — see `APP-STORE-READINESS.md`.

No credentials, certificates or keys belong in this repo or in chat.
