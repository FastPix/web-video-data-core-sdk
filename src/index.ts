import "./types/global";
import {
  getDomainName,
  getHostName,
  analyzeVideo,
  identifyElement,
  checkDoNotTrack,
  identifyStreamingProtocol,
  buildRenditionName,
  utilityMethods,
} from "./CommonMethods/index";
import { EventMetaData } from "./DataType/index";
import { nucleusState } from "./MonitorMetrics/index";
import { setupHlsMonitoring } from "./StreamMonitoring/HlsMonitoring";
import { setupDashMonitoring } from "./StreamMonitoring/DashMonitoring";

// Replaced at build time with package.json's version (tsup.config.ts). It was
// a hardcoded "1.0.5", so every build reported the same version and a view
// could not be traced to the build that sent it.
declare const __SDK_VERSION__: string;
const SDK_VERSION: string =
  typeof __SDK_VERSION__ === "string" ? __SDK_VERSION__ : "";

const contextState: Record<string, string> = {};
const html5VideoEvents: string[] = [
  "loadstart",
  "pause",
  "play",
  "playing",
  "seeking",
  "seeked",
  "timeupdate",
  "waiting",
  "error",
  "ended",
];
const browserErrors: any = {
  1: "MEDIA_ERR_ABORTED",
  2: "MEDIA_ERR_NETWORK",
  3: "MEDIA_ERR_DECODE",
  4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
};

const determinePreloadType = function (data: string) {
  return ["auto", "metadata"].includes(data);
};

// Returns the currently displayed text track, if captions are switched on
const identifyActiveTextTrack = function (
  media: HTMLVideoElement,
): TextTrack | undefined {
  const textTracks = media.textTracks;

  for (let index = 0; index < (textTracks?.length ?? 0); index++) {
    if (textTracks[index].mode === "showing") {
      return textTracks[index];
    }
  }
};

// Maps the playhead to wall-clock time for live and DVR streams. hls.js exposes
// it once the manifest carries EXT-X-PROGRAM-DATE-TIME; dash.js reports seconds.
// The last content date per player. While an HLS interstitial holds the
// element, hls.js still works the date out from the element's clock - the
// ad's, a few seconds in - against the content's segment, and reports the
// stream's base date (QA: 2026-01-01T00:00:00Z on the post-roll rows, the
// view's last value). The content's date stands still during an ad.
const lastContentDates = new WeakMap<object, number>();
const measureProgramDateTime = function (
  hlstag: any,
  dashTag: any,
): number | undefined {
  if (hlstag && hlstag.interstitialsManager?.playingItem?.event) {
    return lastContentDates.get(hlstag);
  }

  const hlsPlayingDate = hlstag?.playingDate;

  if (hlsPlayingDate instanceof Date) {
    const date = hlsPlayingDate.getTime();
    if (Number.isFinite(date)) {
      lastContentDates.set(hlstag, date);
    }
    return date;
  }

  if (typeof dashTag?.timeAsUTC === "function") {
    const dashSeconds = dashTag.timeAsUTC();

    if (typeof dashSeconds === "number" && dashSeconds > 0) {
      return Math.floor(1e3 * dashSeconds);
    }
  }
};

// The content reached its end with a postroll still to play. Normally hls.js
// moves to the postroll a frame before the end and the element never ends on
// its own; a seek that lands on the very end beats it, and the element raised
// pause and ended before the postroll - then the postroll's own ended
// followed, two endings for one view (QA, seek 1:39 to 1:40 on slow 4G).
// The view ends once, after the postroll.
const postrollStillToPlay = function (
  media: HTMLVideoElement,
  hlstag: any,
): boolean {
  const manager = hlstag?.interstitialsManager;
  const schedule = manager?.schedule;
  if (!Array.isArray(schedule) || manager?.playingItem?.event) {
    return false;
  }
  const atEnd =
    media.ended ||
    (Number.isFinite(media.duration) &&
      media.duration > 0 &&
      media.currentTime >= media.duration - 0.5);
  if (!atEnd) {
    return false;
  }
  return schedule.some(
    (item: any) =>
      item?.event?.cue?.post === true && item?.event?.hasPlayed !== true,
  );
};

// The content's own length in ms. During an HLS interstitial the element is
// playing the ad, so its duration is the ad's: a view that ended in a postroll
// reported the last ad's length (15,014 for a 15 s ad) as the video's. hls.js
// keeps the primary timeline's duration separately; without it, the last
// content value is repeated while an ad holds the element. Never undefined
// there: view data reads a missing duration as a live stream.
const lastContentDurations = new WeakMap<HTMLVideoElement, number>();
const measureContentDuration = function (
  media: HTMLVideoElement,
  hlstag: any,
): number | undefined {
  const manager = hlstag?.interstitialsManager;
  const primary = Number(manager?.primary?.duration);
  let duration: number | undefined;
  if (Number.isFinite(primary) && primary > 0) {
    duration = Math.floor(1e3 * primary);
  } else if (manager?.playingItem?.event) {
    return lastContentDurations.get(media) ?? Math.floor(1e3 * media.duration);
  } else {
    duration = Math.floor(1e3 * media.duration);
  }
  if (Number.isFinite(duration) && duration > 0) {
    lastContentDurations.set(media, duration);
  }
  return duration;
};

// Returns forward buffer in ms, measured from the range holding the playhead
const measureBufferLength = function (
  media: HTMLVideoElement,
): number | undefined {
  const buffered = media.buffered;
  const playhead = media.currentTime;

  for (let index = 0; index < (buffered?.length ?? 0); index++) {
    if (playhead >= buffered.start(index) && playhead <= buffered.end(index)) {
      return Math.floor(1e3 * (buffered.end(index) - playhead));
    }
  }
};

// Watches how much of the player sits inside the viewport. Geometric overlap on
// its own would call a backgrounded tab viewable, so the page visibility state
// is folded in as well.
const observeViewability = function (media: HTMLVideoElement) {
  const inert = {
    readState: () => ({
      player_viewable_on: undefined as boolean | undefined,
      player_viewable_percentage: undefined as number | undefined,
    }),
    disconnect: () => {},
  };

  if (typeof IntersectionObserver === "undefined" || !media) {
    return inert;
  }

  let intersecting = false;
  let ratio = 0;

  const observer = new IntersectionObserver(
    (entries) => {
      const latest = entries[entries.length - 1];
      intersecting = latest.isIntersecting;
      ratio = latest.intersectionRatio;
    },
    { threshold: [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1] },
  );

  observer.observe(media);

  const isHidden = () => document?.visibilityState === "hidden";

  return {
    readState: () => ({
      player_viewable_on: intersecting && !isHidden(),
      player_viewable_percentage: isHidden() ? 0 : Math.round(100 * ratio),
    }),
    disconnect: () => observer.disconnect(),
  };
};

const fastpixMetrix = {
  tracker: function (videoTag: any, userData: EventMetaData) {
    const videoParams = analyzeVideo(videoTag);
    const videoContainer = videoParams[0];
    const videoString = videoParams[2];
    const hlstag = userData.hlsjs;
    const dashTag = userData.dashPlayer;
    const hlsPlayer: any = userData.Hls ?? (window as any).Hls;
    const dashPlayer: any = userData.dashjs ?? (window as any).dashjs;
    let playerType: "hls" | "dash" | "unknown" = "unknown";

    if (hlsPlayer) {
      playerType = "hls";
    } else if (dashPlayer) {
      playerType = "dash";
    }
    if (!videoContainer) {
      return console.error(
        "There are no elements found matching the query selector " +
          videoContainer +
          ".",
      );
    }

    if ("video" !== videoString && "audio" !== videoString) {
      return console.error(
        "The specified element with ID does not represent a media element.",
      );
    }

    if ((videoContainer as any)?.fp) {
      (videoContainer as any).fp.destroy();
    }
    const videoId: string | undefined = videoParams[1];
    const errorTracking = {
      automaticErrorTracking: userData.automaticErrorTracking ?? true,
      debug: userData.debug ?? false,
    };

    const playerConfigMap = {
      hls: {
        name: "hls.js Player",
        version: hlsPlayer?.version ?? "",
        sdk: "fastpix-hls-monitoring",
      },
      dash: {
        name: "dash.js Player",
        version: dashPlayer?.Version ?? "",
        sdk: "fastpix-dash-monitoring",
      },
      unknown: {
        name: "",
        version: "",
        sdk: "fastpix-data-monitoring",
      },
    };
    const playerConfig = playerConfigMap[playerType];
    userData = {
      ...userData,
      ...errorTracking,
    };
    userData.data = {
      player_software_name: playerConfig.name,
      player_software_version: playerConfig.version,
      player_fastpix_sdk_name: playerConfig.sdk,
      player_fastpix_sdk_version: SDK_VERSION,
      ...userData.data,
    };

    const viewability = observeViewability(videoContainer as HTMLVideoElement);

    // Picture in picture is usually entered and left between two beacons, so
    // sampling document.pictureInPictureElement when a beacon is built misses
    // it almost every time. Latching on the element's own events instead makes
    // the field mean "picture in picture was used during this view", which is
    // what a session level metric needs.
    let usedPip = false;
    const pipMedia = videoContainer as HTMLVideoElement;

    pipMedia.addEventListener("enterpictureinpicture", () => {
      usedPip = true;
    });

    // Safari has never shipped the standard API for video elements - it
    // signals picture in picture through presentation mode, so the standard
    // event never fires there and this is the only way to observe it.
    pipMedia.addEventListener("webkitpresentationmodechanged", () => {
      if ((pipMedia as any).webkitPresentationMode === "picture-in-picture") {
        usedPip = true;
      }
    });

    // A new source is a new view, and this closure cannot reach configureView
    // to reset alongside the other per view state
    pipMedia.addEventListener("loadstart", () => {
      usedPip = false;
    });

    // Read once, at setup. Chrome's native speed control writes
    // defaultPlaybackRate alongside playbackRate, so re-reading it on every
    // beacon would report the viewer's choice as the application's default and
    // the two fields could never disagree.
    const configuredPlaybackRate = (videoContainer as HTMLVideoElement)
      .defaultPlaybackRate;

    userData.fetchPlayheadTime = function () {
      // During an HLS interstitial the ad plays through this same element, so
      // currentTime is the ad's own position, not the content's, and for a
      // moment after the break it is zero while hls.js re-attaches the content.
      // The interstitials manager keeps the primary (content) timeline
      // separately and it is the content position at all times, so it is
      // preferred whenever hls.js exposes it.
      // Outside a break the element itself is the content, and its clock is
      // exact; the manager's primary time trails a seek until hls.js handles
      // it. QA's seek from 0:57 to 1:34 loaded in 0.1 s and its seeked and
      // playing went out at 0:57. So the element is read whenever no
      // interstitial is playing and it has the content loaded (readyState is
      // 0 while hls.js re-attaches the content after a break).
      const media = videoContainer as HTMLVideoElement;
      const manager = hlstag?.interstitialsManager;
      const interstitialPlaying = Boolean(manager?.playingItem?.event);
      if (manager && !interstitialPlaying && media.readyState >= 1) {
        return Math.floor(1e3 * media.currentTime);
      }
      const primaryTime = manager?.primary?.currentTime;
      if (typeof primaryTime === "number" && Number.isFinite(primaryTime)) {
        return Math.floor(1e3 * primaryTime);
      }
      return Math.floor(1e3 * media.currentTime);
    };

    // What the element itself is playing right now, ad or content. The stall
    // detector needs this one: during an interstitial the content position
    // above stands still by design, and reading it as "playback is stuck"
    // reported every ad as one long rebuffer.
    userData.fetchMediaTime = function () {
      return Math.floor(1e3 * (videoContainer as HTMLVideoElement).currentTime);
    };

    // Whether the element is mid-seek. Chrome moves currentTime to a clicked
    // position at once and raises pause and timeupdate before the seeking, so
    // those rows read the destination as the place the viewer paused at.
    userData.fetchSeeking = function (): boolean {
      return (videoContainer as HTMLVideoElement).seeking === true;
    };

    // Whether the engine itself still considers a break open. The idle
    // watchdog asks this before closing a break on its own: an ad stalled on a
    // slow network can go 30 s without a signal while hls.js is still inside
    // it, and closing then turns the rest of the ad into content rows.
    // undefined where the player has no such notion, and the watchdog is then
    // on its own as before.
    userData.fetchAdBreakOpen = function (): boolean | undefined {
      const manager = hlstag?.interstitialsManager;
      if (!manager) {
        return undefined;
      }
      // The schedule's items include the content itself, so a bare
      // playingItem means nothing; an interstitial item carries its event.
      // bufferingItem is not consulted: hls.js pre-buffers the next break
      // while content plays, which would read as "in a break" too early.
      return !!(manager.playingItem?.event || manager.playingAsset);
    };

    userData.fetchStateData = function () {
      let obj;
      let droppedFrameCount;
      const hlsurl = hlstag?.url;
      const dashUrl =
        dashTag &&
        "function" === typeof dashTag.getSource &&
        dashTag.getSource();
      const activeTextTrack = identifyActiveTextTrack(
        videoContainer as HTMLVideoElement,
      );

      const viewableState = viewability.readState();
      const activeAudioLanguage =
        hlstag?.audioTracks?.[hlstag.audioTrack]?.lang ??
        (dashTag && "function" === typeof dashTag.getCurrentTrackFor
          ? dashTag.getCurrentTrackFor("audio")?.lang
          : void 0);

      const statsData = {
        player_is_paused: (videoContainer as HTMLVideoElement).paused,
        player_width: videoContainer.offsetWidth,
        player_height: videoContainer.offsetHeight,
        player_autoplay_on: (videoContainer as HTMLVideoElement).autoplay,
        player_preload_on: determinePreloadType(
          (videoContainer as HTMLVideoElement).preload,
        ),
        player_is_fullscreen:
          document &&
          !!(
            document.fullscreenElement ??
            (document === null || document === void 0
              ? void 0
              : (document as any).webkitFullscreenElement) ??
            (document === null || document === void 0
              ? void 0
              : (document as any).mozFullScreenElement) ??
            (document === null || document === void 0
              ? void 0
              : (document as any).msFullscreenElement)
          ),
        player_is_pip:
          usedPip || document?.pictureInPictureElement === videoContainer,
        player_muted: (videoContainer as HTMLVideoElement).muted,
        player_default_muted_on: (videoContainer as HTMLVideoElement)
          .defaultMuted,
        player_volume_level: (videoContainer as HTMLVideoElement).volume,
        player_playback_rate: (videoContainer as HTMLVideoElement).playbackRate,
        player_default_playback_rate: configuredPlaybackRate,
        player_loop_on: (videoContainer as HTMLVideoElement).loop,
        player_controls_on: (videoContainer as HTMLVideoElement).controls,
        player_subtitles_on: !!activeTextTrack,
        player_subtitles_language_code: activeTextTrack?.language,
        player_audio_language_code: activeAudioLanguage,
        video_source_height: (videoContainer as HTMLVideoElement).videoHeight,
        video_source_width: (videoContainer as HTMLVideoElement).videoWidth,
        video_source_url:
          hlsurl ?? dashUrl ?? (videoContainer as HTMLVideoElement).currentSrc,
        video_source_stream_protocol: identifyStreamingProtocol(
          hlsurl ?? dashUrl ?? (videoContainer as HTMLVideoElement).currentSrc,
        ),
        video_source_domain: getDomainName(
          hlsurl ?? dashUrl ?? (videoContainer as HTMLVideoElement).currentSrc,
        ),
        video_source_hostname: getHostName(
          hlsurl ?? dashUrl ?? (videoContainer as HTMLVideoElement).currentSrc,
        ),
        video_source_duration: measureContentDuration(
          videoContainer as HTMLVideoElement,
          hlstag,
        ),
        video_source_buffer_length: measureBufferLength(
          videoContainer as HTMLVideoElement,
        ),
        player_program_date_time: measureProgramDateTime(hlstag, dashTag),
        video_poster_url: (videoContainer as HTMLVideoElement).poster,
        player_language_code: videoContainer.lang,
        player_viewable_on: viewableState.player_viewable_on,
        player_viewable_percentage: viewableState.player_viewable_percentage,
        view_dropped_frame_count:
          null === (obj = videoContainer as HTMLVideoElement) ||
          void 0 === obj ||
          null === (droppedFrameCount = obj.getVideoPlaybackQuality) ||
          void 0 === droppedFrameCount
            ? void 0
            : droppedFrameCount.call(obj).droppedVideoFrames,
      };

      return statsData;
    };

    (videoContainer as any).fp = (videoContainer as any).fp ?? {};
    (videoContainer as any).fp.dispatch = (name: string, eventName: any) => {
      this.dispatch(videoId, name, eventName);
    };
    (videoContainer as any).fp.listeners = {};
    (videoContainer as any).fp.deleted = false;
    (videoContainer as any).fp.destroy = function () {
      Object.keys((videoContainer as any).fp.listeners).forEach(
        function (name) {
          (videoContainer as any).removeEventListener(
            name,
            (videoContainer as any).fp.listeners[name],
            false,
          );
        },
      );
      delete (videoContainer as any).fp.listeners;
      viewability.disconnect();

      if (playerType === "hls" && videoContainer.fp?.destroyHlsMonitoring) {
        (videoContainer as any).fp?.destroyHlsMonitoring();
      } else if (
        playerType === "dash" &&
        videoContainer.fp?.destroyDashMonitoring
      ) {
        (videoContainer as any).fp?.destroyDashMonitoring();
      }

      (videoContainer as any).fp.deleted = true;
      (videoContainer as any).fp.dispatch("destroy");
      delete (videoContainer as any)?.fp;
    };

    this.configure(videoId, userData);
    this.dispatch(videoId, "playerReady");

    if (!(videoContainer as HTMLVideoElement).paused) {
      this.dispatch(videoId, "play");

      if ((videoContainer as HTMLVideoElement).readyState > 2) {
        this.dispatch(videoId, "playing");
      }
    }

    html5VideoEvents.forEach((event) => {
      if ("error" !== event || userData.automaticErrorTracking) {
        (videoContainer as any).fp.listeners[event] = () => {
          let browserObj: any = {};

          if ("error" === event) {
            if (
              !(videoContainer as HTMLVideoElement).error ||
              1 === (videoContainer as HTMLVideoElement).error?.code
            ) {
              return;
            }
            browserObj.player_error_code = (videoContainer as HTMLVideoElement)
              .error?.code;
            browserObj.player_error_message =
              browserErrors[(videoContainer as any).error?.code] ??
              (videoContainer as HTMLVideoElement).error?.message;
            // MEDIA_ERR_ABORTED is filtered out above, so whatever reaches this
            // point ended playback
            browserObj.player_error_severity = "fatal";
          }
          if (
            (event === "pause" || event === "ended") &&
            postrollStillToPlay(videoContainer as HTMLVideoElement, hlstag)
          ) {
            return;
          }
          this.dispatch(videoId, event, browserObj);
        };
        videoContainer.addEventListener(
          event,
          (videoContainer as any).fp.listeners[event],
          false,
        );
      }
    });

    const dispatchEvent = (
      type: string,
      data: {
        request_event_type?: any;
        request_bytes_loaded?: any;
        request_start?: number;
        request_response_start?: number;
        request_response_end?: number;
        request_type?: string;
        request_hostname?: string;
        request_response_headers?: any;
        video_source_fps?: number;
        video_source_bitrate?: any;
        video_source_width?: any;
        video_source_height?: any;
        video_source_rendition_name?: any;
        video_source_codec?: any;
        request_url?: any;
        player_error_code?: string;
        player_error_message?: any;
        player_error_context?: string;
        player_error_severity?: string;
        request_error?: any;
        request_error_code?: number;
        request_error_text?: string;
      },
    ) => (videoContainer as any).fp.dispatch(type, data);

    if (hlstag) {
      setupHlsMonitoring(
        hlstag,
        hlsPlayer,
        videoContainer,
        errorTracking,
        dispatchEvent,
      );
    }

    if (dashTag?.on) {
      setupDashMonitoring(
        dashTag,
        videoContainer,
        errorTracking,
        dispatchEvent,
      );
    }
  },
  // An adapter that drives its own player - Shaka, video.js - never enters
  // tracker(), so it cannot reach the readers below the way hls.js and dash.js
  // do. Exposing them here lets such an adapter assemble its own state object
  // from the same parts, rather than reimplementing rules that would drift.
  utilityMethods: {
    ...utilityMethods,
    measureBufferLength,
    observeViewability,
    identifyStreamingProtocol,
    buildRenditionName,
  },
  configure: function (name: string | undefined, props: any) {
    if (checkDoNotTrack()) {
      if (props?.respectDoNotTrack && props?.debug) {
        console.warn(
          "The browser's Do Not Track flag is enabled - fastpix beaconing is disabled.",
        );
      }
    }

    if (name) {
      const dispatchKey: string | undefined = identifyElement(name);
      if (dispatchKey) {
        // @ts-ignore
        contextState[dispatchKey] = new nucleusState(this, dispatchKey, props);
      }
    }
  },
  dispatch: function (
    eventName: string | undefined,
    name: string,
    event?: EventMetaData,
  ) {
    if (eventName && name) {
      const dispatchKey: string | undefined = identifyElement(eventName);

      if (dispatchKey && contextState[dispatchKey]) {
        // @ts-ignore
        contextState[dispatchKey].dispatch(name, event);

        if ("destroy" === name) {
          delete contextState[dispatchKey];
        }
      } else {
        console.warn(
          "The initialization of the monitor for the dispatch key '" +
            dispatchKey +
            "' is pending.",
        );
      }
    }
  },
};

export type { EventMetaData } from "./DataType/index";

export default fastpixMetrix;

if (typeof window !== "undefined") {
  (window as any).fastpixMetrix = fastpixMetrix;
}
