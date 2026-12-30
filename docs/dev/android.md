# Android internals

The Toight Android app (`android/`, application id `com.decisionsciencecorp.toight`) is a native shell around the web client. It loads the operator's HTTPS origin in one WebView and adds what a browser tab cannot do on a phone: notifications while the app is closed, and a tap that opens the right conversation. Build steps, the runtime config, and the delivery modes are documented in [android/README.md](../../android/README.md). This page covers how the pieces fit together.

## Contents

- [Facts](#facts)
- [Source files](#source-files)
- [Page and app boundary](#page-and-app-boundary)
- [Push path](#push-path)
- [Notification taps](#notification-taps)
- [Security choices](#security-choices)
- [Tests](#tests)

## Facts

| Item | Value |
|------|-------|
| Minimum Android | 8.0 (API 26) |
| Target and compile SDK | 36 |
| Language and JVM target | Kotlin 2.2.21, Java 17 bytecode |
| Build | Android Gradle Plugin 8.13.2, Gradle 8.14.3 (wrapper committed, distribution checksum pinned) |
| Permissions | `INTERNET`, `POST_NOTIFICATIONS` |
| Push libraries | UnifiedPush connector 3.3.6; embedded FCM distributor 3.1.0 when `toight.fcm=true` (default) |
| Version | `versionName` 0.1.0, `versionCode` 1 |

## Source files

All in `android/app/src/main/java/com/decisionsciencecorp/toight/`.

| File | Role | Pure JVM |
|------|------|----------|
| `MainActivity.kt` | The WebView, navigation policy (only the configured origin loads in the app; other links open in the browser), file inputs with a camera option, notification taps | no |
| `ChatConfig.kt` | Parses the runtime config (Java properties, at most 16 KiB) and normalizes the origin | yes |
| `ConfigFiles.kt` | Where the config file lives and importing it from the setup screen | no |
| `DeepLink.kt` | Validates tap intents and builds start URLs and the `push-open` script | yes |
| `BridgeMessage.kt` | Message format between the shim and the app | yes |
| `PushBridge.kt` | Answers the shim: permission, subscribe, get subscription, unsubscribe, delivery choice | no |
| `PushChoice.kt` | The Standard / Private delivery decision | yes |
| `PushHub.kt` | Endpoint events between the push service and the open page | no |
| `PushStore.kt` | Stored endpoint and public keys | no |
| `ChatPushService.kt` | UnifiedPush callbacks: new endpoint, message, registration failed, unregistered | no |
| `PushPayload.kt` | Sidecar push payload to notification text | yes |
| `Notifier.kt` | Notification channel and tap intent | no |

`app/src/main/assets/webpush-shim.js` is the JavaScript side of the bridge.

## Page and app boundary

Android WebView has no Push API and no Notification API. At document start, on the configured origin only, the app injects `webpush-shim.js`. The shim provides the standard objects the web client's `core/push.js` already uses (`Notification.permission`, `Notification.requestPermission()`, `registration.pushManager.subscribe/getSubscription`, `subscription.toJSON/unsubscribe`) and talks to the app through an origin-restricted `addWebMessageListener` bridge. It also exposes `window.chatAppPush` with `delivery()` and `setDelivery("standard" | "private")`, which the web client's notification settings use inside the app only.

The web client does not know it runs in an app, apart from the delivery setting. It registers the push endpoint with the sidecar itself (`POST /v1/push/subscribe`) using its own bearer token. The bearer token never crosses the bridge.

## Push path

1. The user taps **Enable notifications** in the web client. The app asks for Android's notification permission (API 33 and later).
2. `push.js` fetches the sidecar's VAPID key and calls `subscribe()`. The app registers with the distributor for the chosen delivery mode, which returns an `https://` endpoint. The UnifiedPush connector generates the P-256 key pair and auth secret.
3. `push.js` posts `{endpoint, p256dh, auth, label}` to the sidecar, as a browser would.
4. The sidecar encrypts and signs each push. The distributor wakes the app; the connector decrypts; `ChatPushService` shows a notification with the same title and text the service worker would use.
5. On sign-out, `push.js` deletes the subscription at the sidecar and the app unregisters from the distributor.

Each delivery mode has its own UnifiedPush instance (`fcm` for Standard, `default` for Private), so a late answer for an old registration cannot replace a new one.

## Notification taps

A tap starts `MainActivity` with action `com.decisionsciencecorp.toight.action.OPEN_CONVERSATION` and extras `conv` and `msgid`. `DeepLink.kt` validates both; anything invalid, including intents from other apps, opens the start page. With the page already loaded, the app posts `{type: "push-open", conv, msgid}` to it, the same message the service worker sends; otherwise it loads `<origin>/?conv=<label>#/c/<label>/m/<msgid>`.

## Security choices

- HTTPS only, system CAs only (`res/xml/network_security_config.xml`): no cleartext, no user-installed CAs.
- `allowBackup="false"`.
- No origin, account, or key is compiled in; the runtime config holds only the origin and an optional distributor package name.
- The bridge accepts messages only from the configured origin, and both sides reject unknown operations.
- `google-services.json`, keystores, and device config files are git-ignored.

## Tests

- JVM unit tests: `./gradlew :app:testDebugUnitTest` (`app/src/test/java/`).
- The shim against the real `web/public/js/core/push.js`: `node --test android/app/src/test/js/*.test.mjs` (no Android SDK needed).

Device and emulator checks (install, config, sign-in, notifications, taps, camera upload) are manual.
