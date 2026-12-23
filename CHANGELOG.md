# Changelog

All notable changes to this project will be documented in this file.

## [1.1.2]

### Fixed
- After `videoChange`, the next video's view was lost because its events were sent in the same batch as the previous view's. Each batch now carries one view only.
- A batch refused by the server (HTTP 400) was retried forever. Only network and 5xx errors are retried now.
- The last batch of a view was sent twice (`sendBeacon` and `fetch`). It is now sent once.

## [1.1.1]

### Added
- **Ad events as beacons.** `adbreakstart`, `adrequest`, `adresponse`, `adplay`, `adplaying`, `adpause`, `adfirstquartile`, `admidpoint`, `adthirdquartile`, `adended`, `aderror`, and `adbreakend` are now sent as rows. Every ad row carries the full `view_ad_*` context and the cumulative ad counters, the same way request rows carry every `request_*` key.
- **`adplaying`** is the SDK-observed first frame and is counted once per ad as the impression; a second `adplaying` for the same ad after an `adpause` is the resume.
- **Quartile events** `adfirstquartile`, `admidpoint`, `adthirdquartile`, once per ad attempt. On hls.js they are inferred from the ad's own playhead and fire only when playback progresses through the threshold: a seek past a threshold fires nothing, a pause or stall never re-fires one. Wrappers forward their ad SDK's native quartile callbacks under the same names; a wrapper report and an engine crossing of the same threshold produce one row.
- **`adrequest` / `adresponse`** rows for breaks that load an `X-ASSET-LIST`, stamped with the break's own position, offset, and duration.

### How it works with HLS Interstitials
- **Automatic with hls.js 1.6 or later.** Breaks signalled in the playlist with `EXT-X-DATERANGE` `CLASS="com.apple.hls.interstitial"` (pre-roll, mid-roll, and post-roll, using `X-ASSET-URI` or `X-ASSET-LIST`) are tracked from hls.js's `interstitialsManager` and its `INTERSTITIAL_*` / `ASSET_LIST_*` events. No extra code is needed beyond the existing `fastpixMetrix.tracker()` setup.
- **Event mapping.** Break start and end come from the interstitial's start and end, `adplay` from each asset starting, `adplaying` from its first rendered frame, `adended` from the asset ending, and `aderror` from asset and asset-list errors. Quartiles and `adpause` are derived from the ad player's playhead and the media element.
- **Skips need one call.** hls.js has no skip event, so call `video.fp.dispatch("adskipped")` just before `hls.interstitialsManager.skip()`; otherwise a skipped ad is reported as ended.

### Fixed
- `configure()` threw `ReferenceError: document is not defined` outside a browser (React Native, Node) because of a bare `document !== undefined` check. Restored the `typeof` guards from 1.0.7 and applied the same to the two `window` reads.

## [1.1.0]

### Added
- **Rendition tracking** - `view_rendition_upshift_count`, `view_rendition_downshift_count`, `view_last_rendition_changed_time`,`video_source_rendition_name` and initial-bitrate capture on both HLS and DASH.
- **Viewer environment fields** - browser viewport dimensions, cookies-enabled, and Do Not Track.
- **Player state fields** - mute, volume, loop, playback rate, viewable percentage, and picture-in-picture usage.
- **New pass-through metadata** - `application_name`, `application_version`, `page_type`, the three `viewer_plan*` fields, eight `video_*` title fields, DRM level, CDN edge/origin, time-shift and captions/PiP capability flags.
- **Ad tracking for HLS Interstitials** (`EXT-X-DATERANGE CLASS="com.apple.hls.interstitial"`) - break identity and position, per-asset identity and index, attempt/impression/error counters, preroll request and load timing, and ad rebuffering.
- **Ad tracking for DASH multi-Period SSAI** - ad breaks are detected from the `AssetIdentifier` descriptor, accepting both the MPEG (`urn:mpeg:dash:asset-id:2013`) and DASH-IF (`urn:org:dashif:asset-id:2013`) scheme identifiers, since encoders emit both. The content asset is identified as the asset id owning the greatest total duration across periods, so a leading preroll period is never mistaken for content.

## [1.0.9]
### Fixed
- SSR crash: importing the SDK in Node/server environments (e.g. Next.js server rendering) threw `ReferenceError: window is not defined` due to an unsafe `window !== undefined` guard; now uses `typeof window !== "undefined"`.

### Added
- Bundled TypeScript declarations (`dist/index.d.ts`): typed `fastpixMetrix` API, exported `EventMetaData` tracker-config type, and global typing for the `fp` monitoring handle attached to media elements.
- `player_fastpix_sdk_name` and `player_fastpix_sdk_version` declared in the metadata types.

### Changed
- `player_init_time` now accepts `number | string`, matching attribute-driven players that read it via `getAttribute`. No runtime change - the SDK's arithmetic already coerced numeric strings.
- Build migrated from esbuild CLI scripts to tsup (identical output filenames); `tsc --noEmit` type-check now runs as part of the build.
- Removed unused `@types/node` dev dependency.

## [1.0.8]
### Changed
- Switched to native `crypto` APIs for random number and UUID generation, removing the external `uuid` dependency and reducing bundle size.
- Updated the default metrics collection endpoint domain.
- Added local test pages for HLS and DASH player integration.
- General code sanitization and hygiene improvements across the SDK internals to enhance reliability and long-term maintainability.

## [1.0.7]
### Changed
- Updated the SDK’s default metrics collection domain to improve endpoint reliability and alignment with current infrastructure.
- Explicitly configured custom domains continue to be respected.

## [1.0.6]
### Changed
- Updated npm authentication from Classic token to Granular token for improved security and fine-grained permissions.

## [1.0.5]
- Added support for accepting user-provided player_software_name and player_software_version via user-passable data.

## [1.0.4]
- Added `request_url` to capture each video chunk URL in hls and dash players.
- Implemented strict checks for `document` and `window` objects to ensure execution only in browser environments.
- Fixed bug where `destroyHlsMonitoring` could throw a runtime error.
- Updated UUID generation method to work seamlessly across both web and mobile applications.

## [1.0.3]
- Updated `package.json` to include additional keywords related to video analytics, HLS, and DASH players.

## [1.0.2]
- Added support for DASH.js video player monitoring
- Enhanced analytics collection for DASH streams
- Improved error tracking for DASH.js players

## [1.0.1]
- Resolved proper cleanup of HLS streams upon the viewComplete event.
- Enhanced stream handling logic: when a new player instance is initialized while another is in progress, the SDK now correctly destroys the previous player's data monitoring and seamlessly switches to capture analytics for the incoming player.

## [1.0.0]

### Added
- Initial release of FastPix Video Data Core SDK
- Support for HLS.js video player monitoring
- Real-time analytics collection and reporting
- Custom event tracking capabilities
- Error tracking and diagnostics
- Performance metrics collection
- Stream-level analytics
- User interaction tracking
