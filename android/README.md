# AgentRun Android beta

Bring-your-own-key beta. Testers paste their own Mobilerun API key, pick or create a cloud phone, optionally share location, then run read-only errands (price comparison, medicine prices, ticket options, order tracking) routed through India.

The app talks to Mobilerun directly with the tester's key, stored encrypted with the Android Keystore. When we move to our own keys, the app switches to the backend API and this onboarding step goes away.

## Build

Needs JDK 17 and the Android SDK (platform 36). Put `sdk.dir=...` in `local.properties`.

```bash
JAVA_HOME=/opt/homebrew/opt/openjdk@17 ./gradlew :app:assembleRelease
```

The APK is `app/build/outputs/apk/release/app-release.apk`, signed with the debug key so testers can sideload it.

Errand prompts are copied from `backend/src/errands.ts`. Keep the two in step.
