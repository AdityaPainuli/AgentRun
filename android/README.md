# AgentRun Android beta

Bring-your-own-key beta. Testers paste their own Mobilerun API key, pick or create a cloud phone, optionally share location, then run read-only errands (price comparison, medicine prices, ticket options, order tracking) routed through India.

The app talks to Mobilerun directly with the tester's key, stored encrypted with the Android Keystore. When we move to our own keys, the app switches to the backend API and this onboarding step goes away.

## Dot mode (backend)

Testers with a Dot invite code tap "I have a Dot invite code", enter the backend address and the code. The app then talks to the Dot backend (`backend/src/contracts.ts`) instead of Mobilerun; the token is stored with `SecurePrefs`. Debug builds also accept `http://` addresses for a local backend.

Lock screen flow:
- Add the "Tell Dot" Quick Settings tile (the Dot screen has a button on Android 13+). It opens the voice panel over the lock screen, no unlock needed. A separate "Tell Dot" launcher entry and app shortcut do the same for phones that allow app shortcuts on the lock screen.
- The panel listens (en-IN), creates a turn with source `lock_screen`, shows the plan, asks questions, and reads back the message before sending. Only a tap on Send or a spoken "send" confirms; silence or a timeout never sends.
- Close the panel and `DotTurnService` keeps following the turn with notifications: answer buttons, a "Type a name" reply, Send / Cancel. Send from a notification requires unlocking (Android 12+; older versions open the panel instead). Lock screen notifications hide names and message text when the phone's lock screen privacy setting asks for it.

## Build

Needs JDK 17 and the Android SDK (platform 36). Put `sdk.dir=...` in `local.properties`.

```bash
JAVA_HOME=/opt/homebrew/opt/openjdk@17 ./gradlew :app:assembleRelease
```

The APK is `app/build/outputs/apk/release/app-release.apk`, signed with the debug key so testers can sideload it.

Errand prompts are copied from `backend/src/errands.ts`. Keep the two in step.
