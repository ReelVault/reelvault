# Push notifications

Push sends a short alert to the ReelVault app on a phone when a notification is created. It is off until an administrator turns it on, and it makes one cloud hop that the rest of the server does not. This page lists what leaves the server, what Expo sees, and what the server never holds. Paths are relative to the `reelvault/` repo root.

## Switch

`notifications.pushEnabled` is a system setting that defaults to `false` (`src/config/definitions/notifications.definitions.ts`).

- **On:** phones may register their Expo push token, and new notifications are sent to every registered device that the notification reaches.
- **Off:** registration is refused with `notifications.push_disabled`, and nothing is sent. Device rows that already exist are kept, but they receive nothing until the setting is turned on again (`src/services/notifications/push/push-devices.service.ts`, `src/services/notifications/push/push-delivery.service.ts`).

## The cloud hop

Push is the only notification path that leaves the server for a third party. Each batch goes to Expo Push Service:

- Endpoint: `https://exp.host/--/api/v2/push/send` (`src/integrations/expo-push/expo-push.adapter.ts`).
- Expo forwards each message to Apple or Google, which deliver it to the phone. The server does not talk to Apple or Google directly.
- Batches hold up to 100 messages. A send request times out after 10 seconds. Each delivery is queued in the `notification_deliveries` table in the same transaction as its notification, and a failed send is retried with bounded exponential backoff (first retry after 30 seconds, doubling up to one hour, five attempts in all); the same queue carries webhook, digest and quiet-hours deliveries, so nothing is lost to a restart. A delivery that exhausts its attempts stays in the table as `failed` with its last error code and can be replayed. A failed request leaves every device registered.

Turning `notifications.pushEnabled` off removes this hop completely.

## What Expo sees

Each message contains:

| Field   | Value                                                       |
| ------- | ----------------------------------------------------------- |
| `to`    | the phone's Expo push token, stored in `push_devices.token` |
| `title` | the fixed text `ReelVault`                                  |
| `body`  | the fixed text `You have a new notification.`               |
| `data`  | `notificationId`, `type` and `link` of the notification     |
| `sound` | `default`                                                   |

The title and body are the same for every notification, so the notification's message text, profile name and translations never leave the server. The app shows the full notification after it opens (`src/services/notifications/push/push-delivery.service.ts`). The API never returns a push token (`push_devices` schema, `GET /v1/me/push-devices`).

Expo also sees what any outbound HTTPS request reveals, such as the server's address and the time of the call.

## What the server never holds

The server holds no Firebase Cloud Messaging key and no Apple Push Notification service key. There are no FCM or APNs credentials in `src/`. The Expo request carries only `accept` and `content-type` headers, with no access token. Expo is the party that holds the credentials for the app's Android and iOS builds.

## Which devices receive pushes

- A device registers through `POST /v1/me/push-devices` with the platform `android` or `ios` (`PushDevicePlatformSchema` in `@reelvault/sdk/common`), and is bound to the sign-in session that registered it.
- There is no push to TV devices. A TV browser has no push token and cannot register.
- An account may register at most 10 devices (`MAX_PUSH_DEVICES_PER_USER`). A registration beyond that is refused with `notifications.push_device_limit`.
- Revoking one session or signing out of it removes only the device registered under that session; the account's other sessions keep their devices. Revoking all of an account's sessions removes all of its devices (`docs/security.md`).
- Expo answers `DeviceNotRegistered` for a token that is no longer valid, and the server deletes that device. Five `InvalidCredentials` answers, counted until a successful send clears the count, also remove the device (`PUSH_MAX_FAILURES`).

## App build requirements

The app's push code is in `app/src/features/notifications/push/`. A build that sends pushes needs:

- **Expo project id.** The app reads it from `Constants.easConfig.projectId`, or from `extra.eas.projectId` in the Expo config. Without it the app does not request a token, so the device never registers.
- **`google-services.json` for Android.** Required for Firebase Cloud Messaging on Android builds. The app repository's `app.config.ts` does not reference this file, so set it up in the build configuration before shipping an Android build.
- **An APNs key for iOS.** Upload it to the Expo project so Expo can deliver to iOS devices. The app repository does not contain it, and it must never be committed.

The server needs none of these.
