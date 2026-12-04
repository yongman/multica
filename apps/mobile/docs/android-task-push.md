# Android notifications through a trusted relay

This APK uses a **standalone trusted push relay**, not `/api/mobile-push/*` on
the Multica backend. No Multica server changes, database migrations, or new
backend APIs are required. Both Issue Inbox events and standalone Chat replies
are covered, with best-effort REST recovery. The relay uses FCM directly, not
Expo's hosted push service. iOS behavior is unchanged.

The source-owned `modules/task-push` Expo module uses Firebase Android BoM
35.2.0 with Expo 57 / React Native 0.86. Android prebuild regenerates native
projects; do not edit the generated `android/` directory.

## Build configuration

1. Register the actual Android application ID in an approved Firebase project.
   Default production ID: `ai.multica.mobile`; development/staging IDs differ.
2. Obtain its Android **client** `google-services.json` outside Git. The config
   plugin rejects service-account files and mismatched package IDs.
3. Set a deliberate trusted relay/upstream pair before prebuild/release. Prebuild
   embeds the same pair in immutable Android application metadata; the native
   transport checks it independently of the JS bundle:

```bash
export MULTICA_ANDROID_GOOGLE_SERVICES_FILE=/protected/firebase/android-client.json
export EXPO_PUBLIC_PUSH_RELAY_URL=https://relay.example.com
export EXPO_PUBLIC_PUSH_UPSTREAM_URL=https://multica.example.com
pnpm -C apps/mobile android:release
```

The normal release command still requires release-signing inputs; see
[Android release](android-release.md). Use the same signing identity and a
higher versionCode to update an existing APK. The relay URL must be an HTTPS
origin without credentials, path, query or fragment. The current backend must
match the compiled upstream; switching to another server does not forward its
login credential to an unrelated relay. Configuring another pair requires a
new native build (prebuild plus APK), not only a JS update. A missing/mismatched
native pair fails closed. There is no origin in an FCM payload or deep link.
All relay routes use a dedicated native, cookie-free HTTPS client with a fixed
route/method policy, bounded time/body sizes and no redirect dispatch. The
background FCM handler uses the same transport for `POST /v1/preview` with an
eight-second call timeout and sends only the device capability fields from the
FCM pointer. It never sends the user's PAT or login bearer from the service.

Firebase client identifiers and these two URLs are public configuration, not
sending credentials. **Never put Firebase private keys, service-account JSON,
PATs, login tokens or `GOOGLE_APPLICATION_CREDENTIALS` in the APK/build config.**
Without Firebase client configuration or a trusted relay pair the app keeps
normal login, Inbox and foreground sync, but cannot receive relay push.

For CI/tag releases, the [protected pairing handoff](../../../push-relay/RELEASING.md#pairing-handoff-to-the-operator)
uses public origin/project variables and existing encrypted Android client/signing
secrets. An isolated `push-relay-vX.Y.Z` tag builds the relay image and matching
APK without publishing the original services. The APK sidecar records both
compiled origins and Firebase project; the build also checks native manifest
metadata. Missing approved real inputs mean no matched test APK is available.

## Independent relay

Use [the relay deployment, protocol and operations guide](../../../push-relay/README.md).
It owns its own SQLite store, PAT custody, authenticated registration/resolution,
WS auth, initial baselines, Inbox/Chat backfill, outbox, expiry and retries.
Deploy one replica behind HTTPS and rate limits; no original backend migration
or `/api/mobile-push/config` setting is involved. Provisioning a build does not
create a Firebase project or publish/deploy a service.

## User authorization and revocation

After signing in, open **Settings → Notifications → Android task push**.
The masked PAT input and consent text identify the compiled trusted relay.
Create a dedicated personal PAT and choose **Authorize and enable notifications**.
The relay validates the current login and PAT identify the same user and stores
the PAT encrypted. **A PAT grants full account access, not only notification
reads. Trust the relay operator with that access.** The app does not persist
the entered PAT. Never enter daemon/agent task credentials.

For an existing valid grant, leave the input empty to reconcile registration.
Android 13+ requests notification permission. The screen reports unavailable
Google Play services, permission/channel denial, missing Firebase config,
missing authorization and Firebase configuration mismatch separately.
**Open notification settings** opens the native channel settings. Registration
is not delivery evidence.

**Revoke this installation** retires the native binding immediately, clears tray
alerts and persists an offline revocation. The relay destroys its stored PAT
when no active devices remain. To stop all relay access even with an offline
phone, revoke the dedicated PAT in Multica's account settings. To rotate it,
enter the new PAT here, enable, then revoke the old PAT. Grants expire after
30 days without registration refresh; new unbound grants expire in five minutes.
PAT rotation or an incomplete second-device enrollment preserves another active
installation's existing lease and queued notifications.

Logout, account/backend changes and permission loss retire native binding
UUID/generation before credentials change. Stale FCM pointers are discarded.
Revocation retries use the original compiled relay and device capability, not
the current account bearer. Replacing the build's relay configuration requires
revoking old grants first. An offline phone cannot recall messages FCM has
already accepted.

## Receive and click behavior

FCM is high-priority **data-only**. The native service verifies version, backend,
binding generation, pointer expiry and bounded duplicate history before asking
the pinned relay for a display preview. The relay authenticates the delivery
with the active device capability and encrypted PAT, then rechecks the source
Issue or Chat in its workspace. Issue previews return a bounded status key,
optional custom `status_name`, title and optional `comment_summary`; Chat
previews return the session title and optional `comment_summary`. Issue
summaries prefer the inbox row's triggering comment and otherwise use the
newest nondeleted comment. Chat summaries prefer the target message and
otherwise use the newest valid assistant reply. The relay uses the existing
unparameterized comments API with a 512 KiB response cap and a two-second
timeout; summary failures degrade to the status/title response.
Android formats the title as `status: title` or `Chat reply: title`, with
localized built-in status labels and a custom status name when present. The
summary is shown in the private notification body; if it is absent, the
formatted title is used as the body.

The native handler releases its state lock before the network request and
performs the bounded preview request synchronously on the FCM service worker
thread. It reacquires the lock before committing the delivery and returns from
`onMessageReceived` only after preview, fallback selection, and notification
dispatch finish. A concurrent logout, revoke, backend switch or token rotation
therefore prevents the alert from being shown.
Explicit relay suppression for read, archived, snoozed, muted, inaccessible or
expired resources drops the notification. Preview timeout, offline operation,
malformed data and transient relay/upstream errors fall back to the original
generic text. The full notification uses `BigTextStyle` with private visibility;
its public lock-screen version remains generic and never includes the comment
summary. Only short-lived delivery/binding/backend UUIDs, generation and expiry
go to FCM. The relay does not log comment/message bodies or notification
summaries. Realtime still updates caches without producing another Android
banner.

A warm/cold tap uses the current login plus device capability to resolve the
pointer at the relay. The app then reads the original Issue or Chat through the
existing Multica API with the source workspace header. Only after that
succeeds does it navigate and acknowledge the tap. Issues open their source
workspace's issue screen; **Chat opens its source workspace's chat-session list**
in this first version. Receiving/resolving alone does not mark read. Malformed,
foreign, expired or inaccessible targets do not navigate. Temporary failures
retain the tap for resume/reconnect within the same binding/session/expiry.

## Reliability and verification

The relay does not provide absolute lossless replay or guaranteed delivery.
Initial authorization establishes an identity snapshot after WS authentication,
not a timestamp-only history replay. Whole-second REST times include the initial
second: snapshot identities suppress existing items while subsequent IDs and
observed concurrent live events remain eligible, with durable source-ID dedupe.
Unobserved events included in an initial snapshot can still be indistinguishable
from history; the relay guide defines this conservative boundary.
Inbox has an upstream 2000-row active-list boundary; Chat recovery has
bounded cursor pages and cannot reconstruct all live-only eligibility state.
The relay guide documents these tradeoffs and the 15-minute source-event TTL.

Google Play services, network access to Google, notification permission and an
enabled channel are required. Doze, DND, OEM restrictions and FCM priority
policies can delay/prevent display. Ordinary process reclamation or swiping away
is **not** Android force-stop: force-stop blocks normal receives until the app
is opened again. No-GMS devices retain Inbox/foreground sync; this version has
no OEM fallback channel. FCM accepted does not mean received or displayed.

Run mobile typecheck/lint/tests and, after prebuild,
`:task-push:testReleaseUnitTest` for native gate/state and real loopback HTTPS
transport tests. These exercise the production Kotlin client and the Android
app's resolved OkHttp dependency under JVM/Robolectric, including preview
title/body fallback and generic public-version content. They do not exercise an
instrumented APK or a device display. Relay tests run
independently with `python -m unittest -v` in `push-relay/`. Those tests use
controlled HTTP/WS/native/FCM substitutes, not production credentials.
A separate approved test account, Firebase sender/client configuration and GMS
device are required for real foreground/background/lockscreen/reclaimed-process
and click verification. Record native receipt, display and navigation separately
from provider acceptance. Do not claim device acceptance without that evidence.

References: [FCM Android receive](https://firebase.google.com/docs/cloud-messaging/android/receive-messages),
[HTTP v1 sends](https://firebase.google.com/docs/cloud-messaging/send/v1-api),
[message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority),
[notification permission](https://developer.android.com/develop/ui/views/notifications/notification-permission).
