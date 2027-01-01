# MC-APK Java-only migration into DutaCRAFT

Status: partial Java-only runtime integration is active on `rebuild/mc-apk-full-ui`; full MC-APK parity is not yet complete.

## Repositories and safety boundary

- Destination: `DutaNEW/DutaCRAFT`
- Source: `DutaNEW/MC-APK`
- Work branch: `rebuild/mc-apk-full-ui` (isolated from `main`)
- Base branch: `main` (do not commit migration changes directly to this branch)

DutaCRAFT is the destination application and remains the owner of its Android identity, Kotlin foreground runtime, WebView interface, local HTTP API, and BotDUTA modules. MC-APK is an extracted APK repository, not a drop-in Android source project. Its Node.js project can be inspected and selectively ported; APK binaries, DEX files, and native libraries must not be copied as a substitute for source integration.

## Verified architecture

### DutaCRAFT

- Node entry point: `app/src/main/assets/nodejs-project/main.js`
- Node package manifest: `app/src/main/assets/nodejs-project/package.json`
- Android runtime owner: `app/src/main/java/site/serbatools/botduta/BotRuntimeService.kt`
- Existing UI: `app/src/main/assets/index.html`
- Existing local API includes health/diagnostics, bot CRUD, connect/disconnect, settings, feature toggles, chat, console, Minecraft detection and connection tests.
- Existing engine is already a Mineflayer-based BotDUTA runtime with separate feature modules. Preserve this structure and avoid replacing it wholesale.

### MC-APK

- Node entry point: `base/assets/nodejs-project/main.js` (large monolithic entry point).
- Package manifest: `base/assets/nodejs-project/package.json`
- The entry point communicates with Android through `rn-bridge` and a JSON action/payload message envelope. DutaCRAFT instead exposes a loopback HTTP API to its WebView. These protocols are not interchangeable.
- MC-APK's Node project contains Java-oriented modules alongside Bedrock modules. The Java modules should be evaluated individually and adapted behind DutaCRAFT's existing runtime/API boundary.

## Java-only inclusion policy

Candidate Java-side modules include the Java authentication helpers, Java chat/automation helpers, Java connection monitoring, inventory readiness/operations, Java scene/input helpers, Java version hints, and shared connection/chat utilities. Each candidate still requires dependency and call-site review before copying.

Explicitly exclude:
- `bedrock-protocol` and Bedrock-only dependencies;
- `bedrock-*.js` modules;
- Bedrock Realm discovery/auth/signalling/transport modules;
- `vendor/bedrock-webrtc/` and Bedrock-specific native/runtime assets;
- Bedrock-only UI flows and Bedrock-specific connection defaults.

Do not exclude `java-realms.js` merely because its filename contains “realms”; inspect and retain it only if its implementation is Java Edition-specific and compatible with the destination.

## Integration rules

1. Keep DutaCRAFT's HTTP API and authentication/authorization checks as the public runtime boundary.
2. Do not expose the MC-APK `rn-bridge` protocol directly to the WebView. Translate only the required Java actions/events into DutaCRAFT's API and internal engine interfaces.
3. Reuse existing DutaCRAFT Mineflayer dependencies where compatible. Do not blindly replace its pinned Mineflayer/protocol forks or lockfile.
4. Port small, independently testable Java helpers first; port the monolithic entry-point behavior only after its action/event contract has been mapped.
5. Preserve multi-bot isolation, per-bot identity, session validation, and existing BotDUTA feature behavior.
6. Do not import opaque APK binaries or prebuilt native libraries without source, provenance, ABI, and license review.

## Work sequence

- [x] Create isolated migration branch from `main`.
- [x] Inspect destination runtime structure and source Node project boundary.
- [x] Identify the incompatible bridge boundary and Bedrock-only file/dependency families.
- [ ] Build a source-to-destination module/dependency map from actual imports and call sites.
- [x] Port Java connection diagnostics and modern enchantment-component compatibility into `botduta/java/`.
- [x] Port Java chat click actions with one-time, session-bound command execution and expose them through the HTTP API.
- [x] Port Java inventory readiness and briefly wait for the authoritative inventory packet before resuming tasks (5-second fallback).
- [x] Port passive nearby-player alerts with a per-bot HTTP configuration endpoint; disabled by default.
- [x] Port an Indonesian Java kick-reason renderer for vanilla translation components and integrate it into the bot kicked event.
- [x] Integrate the helpers into the Android runtime's Mineflayer connection lifecycle.
- [x] Add focused Node tests and a branch CI workflow, including a syntax check of the runtime entry point.
- [ ] Continue porting additional Java-only features after their API/dependency mapping.
- [ ] Add an adapter from selected Java actions/events to DutaCRAFT's local API.
- [x] Redesign the existing Android WebView UI with a dark emerald control-center theme.
- [x] Connect nearby-player alert settings to the Java runtime API.
- [x] Render server-issued Java chat command actions with session-bound confirmation.
- [x] Display safe Java connection phase/version/network-byte diagnostics in the feature page.
- [ ] Integrate UI for the remaining Java features as their runtime adapters are completed.
- [ ] Run Node tests, Android build, and device-level Java Edition smoke tests.
- [ ] Open a pull request for review; do not merge automatically.

## Current limitation

This is still a partial migration, not a completed clone or full engine port. Selected Java helper logic is adapted into DutaCRAFT and the redesigned UI now exposes the implemented Java controls. The MC-APK entry point and incompatible `rn-bridge` are intentionally not copied. The next implementation step remains the source-to-destination import/dependency map, followed by carefully selected Java modules and API/UI adapters. Copying the 300 KB monolithic entry point wholesale would create a broken bridge and risk importing Bedrock behavior.


## Not yet ported

The following source areas remain intentionally out of this checkpoint:
- Java dialogs/forms: require a matching WebView form renderer and submit UI before enabling server-provided forms.
- Java version hints: parser and supported-version selection still need to be adapted to DutaCRAFT's version selector and retry lifecycle.
- Java left/right click: depends on compatible world raycasting and interaction policy modules; must not be copied without validating Mineflayer's pinned forks.
- Java server transfer: requires reconnect handoff, cookie preservation, destination approval, and saved-auth policy integration.
- Java proxy transport: requires a secure proxy configuration surface and lifecycle wiring.
- Java scene/click and AI/verification helpers: depend on additional scene, navigation, or AI subsystems not present in the Android runtime.
- The source Java automation module imports Bedrock AI directly; it must be split into Java-only code before any part is migrated.

These omissions are deliberate. Copying these modules without their UI, security checks, or supporting dependencies would create incomplete or unsafe features. The redesign branch currently has automated Java helper/UI syntax checks; Android build and physical-device testing must still be confirmed for the latest commit. No Bedrock implementation or Bedrock dependency is being added.
