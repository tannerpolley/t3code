# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Notes

Notification permission and Android notification channels are controlled in system Settings. Background delivery requires T3 Connect; a direct or Tailscale connection alone does not enable push notifications. The mobile app does not need to maintain a connection to your environment. Force-stopping the Android app in system Settings prevents push delivery until you open it again.

## Route thread alerts by phone presence

In the desktop or web app, open **Settings → General → Notifications**. Select the environment that runs Tailscale and enter your phone’s Tailscale name under **Phone for notification routing**. Keep thread notifications enabled on the computer. Clear the phone name to turn off routing.

Desktop system notifications for input requests, approvals, completions, and failures always appear. Your phone receives them only when it is away or unreachable. While the environment reaches the phone directly on its local network, phone alerts are held back, and Live Activities and Android ongoing activity cards may lag. After you leave, the phone can alert for pending requests and results that are still current.

For the Android fork, install ntfy on your phone. In the same settings section, keep **ntfy server URL** at its default or enter your own ntfy server. Under **ntfy topic**, choose **Generate topic** and subscribe to that topic on the same server in ntfy. Keep the topic private. Anyone who knows an unprotected topic on ntfy.sh can read or post to it. Alerts contain the project, thread title or role, and status. Clear the topic to turn off ntfy alerts.

Tap an ntfy alert to open its thread. If you have both Android apps installed, both register the same link scheme. Select the fork if Android asks which app to open.
