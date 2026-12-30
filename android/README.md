# Toight Android app

A thin native wrapper around the Toight web client (`web/public/`) for Android 8.0
(API 26) and later. It adds what a browser tab cannot do on a phone:
notifications while the app is closed, and a tap that opens the
conversation or thread. Notifications use Google push by default, with
[UnifiedPush](https://unifiedpush.org/) as an opt-in private alternative
(see "Notification delivery").

- One WebView on the operator's HTTPS origin, read at runtime from a file on
  the device. Nothing about an org (URL, account, key) is compiled in.
- Chat, history, threads, search, and uploads are the web client's own. File
  inputs open the system picker, with the camera app as an extra choice; the
  page uploads what is picked through its usual path (`POST /v1/files`).
- Push is the sidecar's Web Push (`[push]`, [sidecar API, "Web Push"](../sidecar/docs/API.md#web-push)). The
  app's push endpoint is registered at `POST /v1/push/subscribe` by
  the page itself, with the page's own bearer token.
- Calls (1:1 audio, when the sidecar has `[calls]`): the page may use the
  microphone after Android's own prompt, on the configured origin only, and
  only while the app is in front. No camera.
- No native iOS, no TWA. (A TWA could not hand pushes to the app.)

## How push works

Android WebView has no Push API and no Notification API, so the web client's
`push.js` would report "unsupported". At document start, on the configured
origin only, the app injects `app/src/main/assets/webpush-shim.js`. The shim
provides the standard pieces `push.js` already uses
(`Notification.permission`, `Notification.requestPermission()`,
`registration.pushManager.subscribe/getSubscription`,
`subscription.toJSON/unsubscribe`), backed by the app over an
origin-restricted `addWebMessageListener` bridge:

1. The user taps **Enable notifications** in the user menu. That is the only
   place the page asks, as in a browser. The app asks for Android's
   notification permission (API 33+).
2. `push.js` fetches the sidecar's VAPID key and calls `subscribe()`. The app
   registers with the distributor for the chosen delivery (below) using
   that key. The
   distributor returns an endpoint (an `https://` URL on the push server),
   and the UnifiedPush connector generates the P-256 key and auth secret.
3. `push.js` posts `{endpoint, p256dh, auth, label}` to
   `/v1/push/subscribe` with its bearer token, exactly as a browser does.
   The label is the web client's own (`Chrome on Android` in a WebView).
4. The sidecar encrypts each push (RFC 8291) and signs it (VAPID). The
   distributor wakes the app and the connector decrypts the payload.
   `ChatPushService` shows a native notification with the same title and
   text as the web client's service worker. The message text is included
   only when the operator set `push_preview = true`. A `reminder` push (one
   of the user's own reminders came due) is titled "Reminder", gets its own
   notification per reminder, and a tap opens the linked message (or the
   app when there is none).
5. Sign-out runs `push.js`'s usual cleanup: it deletes the subscription at the
   sidecar and unregisters from the distributor.

The bearer token never leaves the page. When the operator has enabled
session tickets (`/v1/session/irc-ticket`, [docs/INSTALL.md](../docs/INSTALL.md#reload-safe-sign-in-optional)), the web client
keeps its revocable token in the WebView's DOM storage exactly as it does in
a browser. With **Stay signed in** checked, that token survives Android
killing the process. Without session tickets the session lives in memory
only. The activity is not recreated on rotation, and Back moves the app to
the background instead of closing the page. On each sign-in, `push.js`
registers the stored endpoint again. When a distributor changes the
endpoint while the page is open, the app posts the service worker's
`push-resubscribe` message to the page.

## Notification taps

A tap starts `MainActivity` with action
`com.decisionsciencecorp.toight.action.OPEN_CONVERSATION` with extras `conv` (`#channel`
or `@peer`) and `msgid`, both from the push payload. `DeepLink.kt` validates
them. Anything without a valid label, including intents from other apps,
opens the start page.

- **Page already open:** the app gives both to the page as the service
  worker's `{type: "push-open", conv, msgid}` message, and the web client
  opens the message once it can (after sign-in, after joining). Nothing
  reloads, so the session stays.
- **No page yet:** the app loads
  `<origin>/?conv=<label>#/c/<label>/m/<msgid>`, the URL the service worker
  opens. The hash is the web client's message permalink.

If the message is gone or the payload had no usable id, the conversation
opens instead.

## Runtime config

Java properties, UTF-8, at most 16 KiB. See
[toight.properties.example](toight.properties.example).

| Key | Required | Meaning |
| --- | --- | --- |
| `origin` | yes | `https://host[:port]`, the origin that serves `web/public/` and `/config.json`. No path, query, or user name. Only this origin loads in the app; other links open in the browser. |
| `unifiedpush_distributor` | no | Package name of the distributor to use for Private delivery when the user has not picked one, for example `io.heckel.ntfy`. |

Unknown keys are ignored. Do not put passwords or tokens in this file. The
app reads none, and the user signs in on the page.

The app looks in two places, first match wins:

1. `/sdcard/Android/data/<applicationId>/files/toight.properties`, which
   is `Context.getExternalFilesDir(null)`. The default `applicationId` is
   `com.decisionsciencecorp.toight`. Write it with adb (the directory exists after the
   app's first start):

   ```bash
   adb shell am start -n com.decisionsciencecorp.toight/.MainActivity   # creates the directory
   adb push toight.properties /sdcard/Android/data/com.decisionsciencecorp.toight/files/toight.properties
   ```

   Or have an MDM write it there.
2. The app's private files directory, a copy the app makes when the user
   taps **Choose config file** on the setup screen and picks the file (from
   Downloads, a mail attachment, and so on).

Without a usable file the app shows the setup screen with the exact path and
the reason. Tap **Try again** after pushing the file.

The origin needs a certificate the device trusts. The app accepts system CAs
only, with no user CAs and no cleartext.

## Notification delivery

In the app, **Notification settings** (user menu) has a
**Notification delivery** choice. Browsers never show it.

- **Standard (Google push)**, the default. The normal build bundles
  UnifiedPush's embedded FCM distributor
  (`org.unifiedpush.android:embedded-fcm-distributor` 3.1.0,
  `toight.fcm=true`). Because the sidecar signs with VAPID, the endpoint is
  Google's FCM Web Push endpoint (`https://fcm.googleapis.com/...`) and no
  gateway is involved. The library does not read `google-services.json`, so
  the build needs no Firebase project and no file from the operator.
  `.gitignore` blocks `google-services.json` anyway. Never commit one, or any
  key. Standard always uses the embedded distributor, even when a
  UnifiedPush app is installed. It needs Google Play services. Without them
  (or in a `-Ptoight.fcm=false` build) the setting says Standard is
  unavailable and offers Private.
- **Private (UnifiedPush)**, opt-in. The user installs a UnifiedPush
  distributor app, for example ntfy. With exactly one installed, the app uses
  it. With several, it uses `unifiedpush_distributor`, then the one saved
  earlier, then asks. Private never uses the embedded FCM distributor. With
  no distributor app, the app explains what to install and the setting shows
  the error. The user is never moved back to Google without choosing it.

The choice is stored on the device. Switching deletes the old endpoint at the
sidecar (`DELETE /v1/push/subscribe/{id}`, by the page), unregisters the old
registration in the app, and registers with the new distributor. Each mode
has its own UnifiedPush instance (`fcm` for Standard, `default` for
Private), so a late answer for the old registration cannot replace the new
one. Installs from before the choice keep Private when they already had an
endpoint from a UnifiedPush app; everything else starts on Standard.

The selection logic is plain Kotlin (`PushChoice.kt`) with JVM tests. The page
reaches it through the shim's `window.chatAppPush`
(`delivery()`, `setDelivery("standard" | "private")`, both resolving to
`{mode, standard, private, error}`), carried as the bridge ops `delivery`
and `set-delivery`. Both sides reject anything else.

The sidecar accepts only public `https://` endpoints (sidecar `docs/API.md`).
A self-hosted ntfy server therefore needs a public HTTPS name.

Real-device delivery for both modes is checked by hand on a phone; the tests
here do not cover Google's or a distributor's servers.

## Build

Requires JDK 17 or later and the Android SDK (platform 36, build-tools for AGP 8.13).
Versions are pinned: AGP 8.13.2, Kotlin 2.2.21, Gradle 8.14.3.

The Gradle wrapper is committed (`gradlew`, `gradle/wrapper/`). It downloads
Gradle 8.14.3 and checks the distribution's SHA-256 checksum:

```bash
cd android
./gradlew :app:testDebugUnitTest :app:assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```

There is no `gradlew.bat` for Windows.

Flags (`-P...` or `gradle.properties`): `toight.fcm` (default `true`;
`false` builds without Google code, leaving only Private delivery), and
`toight.applicationId=<id>` to rebrand the package. The config path follows
the id. The debug APK is signed with the host's debug key. Release signing is
the operator's, and no keystore lives here.

## Tests

- JVM unit tests (`app/src/test/java`, `./gradlew :app:testDebugUnitTest`):
  - intent and deep-link parsing: conversation labels, and missing or
    invalid intents and labels;
  - start URLs and the `push-open` script escaping;
  - config parsing and same-origin checks;
  - bridge messages and push payloads;
  - the notification delivery choice (`PushChoiceTest`): Standard by
    default, the stored choice, switching, stale registrations, and no
    silent fallback.
- Shim against the real `web/public/js/core/push.js`, no SDK needed:

  ```bash
  node --test android/app/src/test/js/*.test.mjs
  ```

Device and emulator checks are separate: install, config, sign-in,
notifications, taps, camera upload.

## Limits

- Downloading a file attachment from the app shows a hint to use a browser.
  The web client builds downloads from `blob:` URLs, which WebView cannot
  hand to the download manager. Inline images display as usual.
- WebView older than Chrome 84-class (`WEB_MESSAGE_LISTENER`) gets chat
  without push.
- The sidecar holds back pushes for muted conversations and during Do Not
  Disturb. The app shows every push it gets.

## Layout

```
android/
  settings.gradle.kts, build.gradle.kts, gradle.properties
  toight.properties.example
  app/build.gradle.kts
  app/src/main/AndroidManifest.xml
  app/src/main/assets/webpush-shim.js       Push API shim for push.js
  app/src/main/java/com/decisionsciencecorp/toight/
    MainActivity.kt     WebView, navigation policy, file inputs, taps
    ChatConfig.kt       runtime config parsing (pure JVM)
    ConfigFiles.kt      where the config file lives, import
    DeepLink.kt         intent and URL handling (pure JVM)
    PushBridge.kt       answers the shim: permission, subscribe, get, unsubscribe, delivery
    PushChoice.kt       notification delivery choice: Standard or Private (pure JVM)
    BridgeMessage.kt    bridge message format (pure JVM)
    PushHub.kt          endpoint events between the service and the page
    PushStore.kt        endpoint and public keys
    ChatPushService.kt  UnifiedPush events, background notifications
    PushPayload.kt      sidecar push payload to notification text
    Notifier.kt         notification channel and tap intent
  app/src/test/java/...  JVM unit tests
  app/src/test/js/...    shim test (node)
```

How the pieces fit together: [docs/dev/android.md](../docs/dev/android.md). Install steps for operators: [docs/INSTALL.md](../docs/INSTALL.md#6-android-app-optional).
