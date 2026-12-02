# Android task push

Android task alerts use Firebase Cloud Messaging directly. There is no Expo
hosted push relay, OEM push integration, paid aggregation service, or store
publication requirement. iOS notification behavior is unchanged.

The source-owned `modules/task-push` Expo module uses the Firebase Android SDK
(BoM 35.2.0) with Expo 57 / React Native 0.86. Expo autolinking includes the
module on Android only; `expo prebuild -p android --no-install` regenerates the
native app. Do not edit the generated `android/` directory.

## Enable a build

Register the actual Android application ID in your Firebase project. Download
its **Android client** `google-services.json` outside Git. The default production
ID is `ai.multica.mobile`; staging and development use different IDs. Set an
absolute file path before prebuild or the existing signed release command:

```bash
export MULTICA_ANDROID_GOOGLE_SERVICES_FILE=/protected/firebase/android-client.json
pnpm -C apps/mobile android:release
```

`app.config.ts` checks that the selected package is in the configuration and
rejects service-account files. Expo's Android prebuild configures Google
services. Firebase client identifiers are necessarily present in the APK;
they grant no server sending permission. **Never put a service-account private
key or `GOOGLE_APPLICATION_CREDENTIALS` file in the app.**

Without this variable the APK still builds and runs normally, but Settings →
Notifications reports that Firebase is unconfigured. It is not a push-enabled
APK. A future configured APK must use the same signing identity and a greater
versionCode to update an existing install.

## Enable a backend

Apply the database migrations first. On each API replica set:

```dotenv
MULTICA_FCM_PROJECT_ID=your-firebase-project
MULTICA_FCM_BACKEND_ID=replace-with-a-stable-random-uuid
MULTICA_FCM_ANDROID_PACKAGE=ai.multica.mobile
```

Use the same backend UUID on replicas and across restarts. Use different UUIDs
for independent deployments. The APK checks the backend's Firebase project
and package before registering. A backend using another Firebase project
requires a matching configured APK.

FCM uses HTTP v1 and OAuth Application Default Credentials with the
`https://www.googleapis.com/auth/firebase.messaging` scope. Give the server
identity the required `cloudmessaging.messages.create` permission on the target
project and enable the Firebase Cloud Messaging API. Prefer workload identity
on supported hosting. For a service-account file, mount it only in the backend
and set `GOOGLE_APPLICATION_CREDENTIALS` to its server-local path. Use the
existing deployment Secret mechanism; never add the credential to a ConfigMap,
APK, repository, logs or issue attachment.

All three non-secret settings must be valid. Missing settings or unavailable
ADC disable new registration and sending. The authenticated
`GET /api/mobile-push/config` reports `{"enabled":false}`. Existing endpoint
revocation remains available when sending is disabled. Removing configuration
from every replica is the operator's sending kill switch. No account, Firebase
project or production deployment is created by building the app.

## Phone behavior

After login, open Settings → Notifications → Android task push and choose
**Enable task notifications**. Android 13+ asks for notification permission.
The screen separately reports missing Firebase config, unavailable Google Play
services, denied app permission, blocked task channel, disabled server,
configuration mismatch, and registration failure. **Open notification settings**
opens the actual Android channel. Registration is not proof of delivery.

Only task-associated member inbox notifications are sent: the backend reuses
the existing assignment, mention, comment, status, subscriber and preference
rules. The source workspace's system-notification preference controls delivery,
even while viewing another workspace. Standalone chat replies and issue-less
notices remain in their existing paths and are not Android task pushes.

Both foreground and background alerts use one native display path. Realtime
events refresh the inbox and badges and do not produce an additional Android
banner. The notification text is generic and local to the APK. Task titles,
bodies, email addresses, session credentials and API URLs are never sent to
FCM. Payloads contain only versioned opaque delivery/binding/backend identifiers,
a binding generation and expiry.

A cold or warm tap is checked against the current native binding and expiry,
then resolved through an authenticated backend lookup which rechecks recipient,
workspace membership and private-project access. The server supplies the current
workspace slug, issue and optional comment or failed-run anchor. Receiving or resolving an
alert does not read the inbox. A focused, successfully loaded issue reads its
active unsnoozed notification group through the existing issue-read endpoint;
normal inbox events refresh other clients and authoritative unread counts.
The selected tap remains pending until navigation succeeds. Network failures,
timeouts and temporary server errors retry on resume or reconnect within the
same binding and session. Expired, retired and inaccessible targets are
discarded.

## Lifecycle and reliability

Each API backend gets its own installation ID and random 256-bit capability,
stored in Android's
private **no-backup** directory. Only its hash is stored on the backend. The
current member comes from authentication, never from a registration's claimed
user ID. Token ownership is unique, and another installation cannot replace it
without its capability. Reinstalling creates a different capability; obsolete
tokens are removed after an FCM `UNREGISTERED` response or 30 days without a
registration refresh.

Logout and backend/account changes retire the native binding synchronously,
increment its generation, cancel its tray alerts, and stop automatic token
initialization before deleting credentials. A pending token callback checks the
captured generation. Token refresh rotates the binding generation and
re-registers while the app runs; resume/reconnect also reconciles registration.
When the process is not running, server registration catches up on next launch.

Revocations are persisted locally and retried against their **original** API
without an account token. Their capability authenticates the revocation.
The server retains a generation tombstone so a delayed earlier registration
cannot resurrect the old endpoint. Creating a tombstone before the first
registration commits additionally requires a one-hour, purpose-scoped MAC ticket
obtained through the authenticated configuration endpoint. It cannot authenticate
an account or send a push. Anonymous requests cannot create arbitrary permanent
installation rows; an already registered endpoint can still be revoked with its
installation capability after that ticket expires. If a first-registration
request arrives after the ticket's expiry, local generation checks still suppress
its alerts and the server's 30-day endpoint expiry bounds stale registration.
An offline logout cannot immediately update
the backend or cancel work already accepted by FCM; the native service drops
old bindings before displaying them. Native state loss/reinstall creates a new
installation. Do not describe provider acceptance as actual receipt.

An inbox insert transaction creates a durable intent for every current
installation of its member recipient. A database trigger closes the crash gap
between the inbox commit and the process-local event bus; rollback removes the
intent too. Registering a device does not replay old inbox rows. This does not
make raw domain-event-to-inbox processing durable.

Replicas claim rows with `FOR UPDATE SKIP LOCKED` and a one-minute fenced lease.
Workers recheck unread/archive/snooze state, membership, private-project access,
group/system preferences, actor exclusion, active binding and recent endpoint
registration against the primary DB immediately before sending. Send attempts
have a 20-second deadline; transport requests have a 15-second timeout.

The initial TTL is at most one hour. Retries keep only the **remaining** TTL,
use exponential delays, respect bounded `Retry-After`, and stop after six
attempts or expiry. Quota rejections wait at least one minute, including when
`Retry-After` is absent or shorter; longer provider delays still apply.
An invalid payload does not delete a valid token; only
FCM's explicit `UNREGISTERED` invalidates an endpoint. Provider acceptance is
stored separately from terminal suppression/error outcomes. Completed queue
history is removed after seven days; expired registrations lose tokens after
30 days. Revocation tombstones retain only installation ID, capability hash and
generation (no account ID or token).

Provider requests may be repeated. A worker may crash after FCM accepts and before its
database acknowledgement. Stable delivery IDs are deduplicated in a bounded
native cache (last 128 alerts) and use stable tray tags. Exactly-once arrival,
recall of accepted messages, and perfect deduplication beyond that bound are
not promised. Operators should inspect queue age, attempts and outcome counts
in `mobile_push_delivery`; structured `mobile push delivery` logs contain only
delivery ID, attempt and outcome, never a token, capability, title or credential.

## Limits and verification

FCM requires functioning Google Play services and connectivity to Google.
Personal sideloading does not remove those requirements. ColorOS background
restrictions, Doze, user channel settings, DND, disabled Google services and
network filtering may delay or prevent notifications. Android force-stop
prevents the normal receive path until the user opens the app again. A
high-priority **data-only** HTTP v1 message lets our native service validate the
binding before showing a generic alert; this is not a periodic background
polling service. FCM may deprioritize high-priority traffic which does not lead
to visible notifications. No-GMS devices retain the inbox and foreground
resynchronization.

Run the mobile checks in `AGENTS.md`, the Go suite with a migrated isolated
PostgreSQL database, and the native module's
`:task-push:testReleaseUnitTest`. Build and verify a signed standalone Release
using `scripts/android-release.mjs`. The sidecars record source SHA, package,
versionCode, endpoint defaults, certificate and APK SHA-256. Record whether a
client Firebase configuration was supplied; the release metadata includes
`firebaseConfigured`.

Transport tests use an HTTP FCM substitute, lifecycle/navigation tests use
controlled native substitutes, and queue/authorization tests use PostgreSQL.
These verify request contracts and local behavior, **not real FCM delivery**.
Physical-device acceptance was explicitly waived for the personal APK request.
Real service sends require operator-provided client configuration and server
credentials and must be reported separately.

Official references:

- [Firebase Android setup](https://firebase.google.com/docs/android/setup)
- [FCM HTTP v1 authorization and sends](https://firebase.google.com/docs/cloud-messaging/send/v1-api)
- [Android receiving behavior](https://firebase.google.com/docs/cloud-messaging/android/receive-messages)
- [FCM priority and processing limits](https://firebase.google.com/docs/cloud-messaging/android/message-priority)
- [FCM error codes and quota backoff](https://firebase.google.com/docs/cloud-messaging/error-codes)
- [Android notification permissions](https://developer.android.com/develop/ui/views/notifications/notification-permission)
