import {
  getHostName,
  getRequestTimingDetails,
  fetchHeaders,
  parseCmcdPayload,
  buildRenditionName,
} from "../CommonMethods/index";

export const setupHlsMonitoring = (
  hlstag: any,
  hlsPlayer: any,
  videoContainer: any,
  errorTracking: any,
  dispatchEvent: (type: string, data: any) => void,
) => {
  // hls.js does not wrap listener dispatch when its own debug config is on, so
  // an exception thrown here lands inside whatever the player was doing and can
  // break playback. With debug off it is caught, but the throw still aborts the
  // remaining listeners on that event - including the integrator's own. Nothing
  // this monitor does is worth either outcome, so every listener body is sealed
  // and a failure costs at most the one measurement.
  const guard =
    (_label: string, handler: (...args: any[]) => void) =>
    (...args: any[]) => {
      try {
        handler(...args);
      } catch {}
    };

  const calculateRequestData = (stats: any) => getRequestTimingDetails(stats);

  const buildRequestEvent = (
    eventType: string,
    stats: string,
    url: string,
    headers: any,
    details = {},
  ) => {
    const timerData = calculateRequestData(stats);
    return {
      request_event_type: eventType,
      request_bytes_loaded: timerData.bytesLoaded,
      request_start: timerData.requestStart,
      request_response_start: timerData.responseStart,
      request_response_end: timerData.responseEnd,
      request_type: "manifest",
      request_hostname: getHostName(url),
      request_url: url ?? "",
      request_response_headers: headers,
      ...parseCmcdPayload(url),
      ...details,
    };
  };

  const handleManifestLoaded = (
    position: any,
    data: {
      levels: any[];
      audioTracks: any[];
      stats: any;
      url: any;
      networkDetails: any;
    },
  ) => {
    // A new manifest is a new view, and its preroll deserves its own request
    // signal even though the previous view already sent one.
    prerollDispatched = false;

    const sourceLevels = data.levels.map(
      (level: { width: any; height: any; bitrate: any; attrs: any }) => ({
        width: level.width,
        height: level.height,
        bitrate: level.bitrate,
        attrs: level.attrs,
      }),
    );

    const audioTracks = data.audioTracks.map(
      (track: { name: any; lang: any; bitrate: any }) => ({
        name: track.name,
        language: track.lang,
        bitrate: track.bitrate,
      }),
    );

    const manifestData = buildRequestEvent(
      position,
      data.stats,
      data.url,
      fetchHeaders(data.networkDetails),
      {
        request_rendition_lists: {
          media: sourceLevels,
          audio: audioTracks,
          video: {},
        },
      },
    );

    dispatchEvent("requestCompleted", manifestData);
  };

  const handleLevelLoaded = (
    levelLoadString: any,
    levelLoadEvent: { details: any; stats: any; networkDetails: any },
  ) => {
    const levelData = levelLoadEvent.details;
    const levelEventData = buildRequestEvent(
      levelLoadString,
      levelLoadEvent.stats,
      levelData.url,
      fetchHeaders(levelLoadEvent.networkDetails),
      {
        video_source_is_live: levelData.live,
      },
    );

    dispatchEvent("requestCompleted", levelEventData);
  };

  const handleTrackLoaded = (
    total: any,
    data: { stats: any; details: { url: any }; networkDetails: any },
  ) => {
    const trackEvent = buildRequestEvent(
      total,
      data.stats,
      data.details.url,
      fetchHeaders(data.networkDetails),
    );
    dispatchEvent("requestCompleted", trackEvent);
  };

  // HLS has no way to declare audio bitrate - EXT-X-MEDIA carries no bandwidth
  // attribute - so it is measured from the audio fragments themselves. A rolling
  // mean over the last few smooths out the variation between segments, and the
  // result is snapped to a 16 kbps step so one encode reads as one rendition
  // rather than a scatter of near identical values.
  const audioSampleWindow: number[] = [];
  let measuredAudioBitrate: number | undefined;

  const measureAudioBitrate = (frag: any, stats: any) => {
    const bytes = stats?.total ?? frag?.stats?.total;
    const seconds = frag?.duration;
    // Named rather than inlined as negated comparisons. Both are optional and
    // arrive undefined on a fragment that carries no stats, and `bytes <= 0`
    // would read that as measurable where `!(bytes > 0)` correctly rejects it -
    // the division would then push NaN into the rolling average.
    const hasBytes = bytes > 0;
    const hasDuration = seconds > 0;

    if (!hasBytes || !hasDuration) {
      return;
    }

    audioSampleWindow.push((bytes * 8) / seconds);

    if (audioSampleWindow.length > 5) {
      audioSampleWindow.shift();
    }

    const mean =
      audioSampleWindow.reduce((sum, rate) => sum + rate, 0) /
      audioSampleWindow.length;

    measuredAudioBitrate = Math.round(mean / 16000) * 16000;
  };

  const handleFragmentLoaded = (
    fragEvent: any,
    data: { frag: any; stats: any; networkDetails: { responseURL: any } },
  ) => {
    const fragDetails = data.frag;

    if (fragDetails?.type === "audio") {
      measureAudioBitrate(fragDetails, data.stats ?? fragDetails.stats);
    }

    const fragData = buildRequestEvent(
      fragEvent,
      data.stats ?? fragDetails.stats,
      data.networkDetails?.responseURL,
      fetchHeaders(data.networkDetails),
      {
        request_type: fragDetails.type === "main" ? "media" : fragDetails.type,
        request_video_width: hlstag.levels[fragDetails.level]?.width,
        request_video_height: hlstag.levels[fragDetails.level]?.height,
        // Carried on the fragment event because the rendition switch that
        // normally reports it happens before any audio has been fetched
        video_source_audio_bitrate: measuredAudioBitrate,
      },
    );

    dispatchEvent("requestCompleted", fragData);
  };

  const handleLevelSwitched = (
    _token: any,
    lvl: { level: string | number },
  ) => {
    const switchLevel = hlstag.levels[lvl.level];
    if (!switchLevel?.attrs?.BANDWIDTH) {
      return;
    }

    // The declared figure is preferred when a manifest carries one, but hls.js
    // reports 0 for the usual case where it does not, so the measured value
    // stands in
    const declaredAudioBitrate =
      hlstag.audioTracks?.[hlstag.audioTrack]?.bitrate;

    const levelSwitchEvent = {
      video_source_audio_bitrate:
        declaredAudioBitrate > 0 ? declaredAudioBitrate : measuredAudioBitrate,
      video_source_fps:
        Number.parseFloat(switchLevel.attrs["FRAME-RATE"]) || undefined,
      video_source_bitrate: switchLevel.attrs.BANDWIDTH,
      video_source_width: switchLevel.width,
      video_source_height: switchLevel.height,
      video_source_rendition_name: buildRenditionName(
        switchLevel.width,
        switchLevel.height,
        switchLevel.attrs["VIDEO-RANGE"],
      ),
      video_source_codec: switchLevel.videoCodec,
      video_source_audio_codec: switchLevel.audioCodec,
      video_source_dynamic_range_type: switchLevel.attrs["VIDEO-RANGE"],
    };
    dispatchEvent("variantChanged", levelSwitchEvent);
  };

  // hls.js reports interstitial durations and offsets on the media timeline, in
  // seconds. Every other duration the SDK sends is milliseconds, and the DASH ad
  // path converts, so without this the same five second ad reports 5 on HLS and
  // 5000 on DASH.
  // Where the break sits relative to the content. Read from the CUE attribute
  // rather than the marker's timestamp, so a preroll a packager dated later
  // still reads as a preroll.
  const breakPositionOf = (cue: any): "preroll" | "postroll" | "midroll" => {
    if (cue?.pre) {
      return "preroll";
    }

    if (cue?.post) {
      return "postroll";
    }

    return "midroll";
  };

  // Where a break sits on the content timeline, in seconds. A postroll's
  // marker is the playlist's end, but the content stops where its last frame
  // is - QA's 1:40.083 against a playlist end of 100.171 - and that is where
  // the break opens and every row inside it reads. Once the content has
  // reached it, the postroll is placed there; a request sent earlier for it
  // keeps the marker.
  const breakOffsetOf = (event: any): number | undefined => {
    const marker = Number(event?.startOffset);
    if (!Number.isFinite(marker)) {
      return undefined;
    }
    if (event?.cue?.post !== true) {
      return marker;
    }
    const reached = Number(hlstag?.interstitialsManager?.primary?.currentTime);
    return Number.isFinite(reached) && reached > 0 && reached >= marker - 1
      ? Math.min(reached, marker)
      : marker;
  };

  const toMilliseconds = (seconds: any): number | undefined =>
    typeof seconds === "number" && Number.isFinite(seconds)
      ? Math.round(1e3 * seconds)
      : undefined;

  // The preroll request is signalled from two places - the break opening, and
  // the asset list loading - because neither fires for every break shape. Only
  // the first counts: view_preroll_request_time is the moment the viewer began
  // waiting, and view_preroll_request_count would otherwise double for a pod.
  let prerollDispatched = false;

  const signalPrerollRequested = (breakId: any, tagUrl: any) => {
    if (prerollDispatched) {
      return;
    }

    prerollDispatched = true;
    dispatchEvent("prerollRequested", {
      view_ad_break_id: breakId,
      view_ad_tag_url: tagUrl,
    });
  };

  // hls.js opens a preroll break and attaches its first ad as soon as it has
  // parsed the manifest, which is before the viewer presses play - seconds
  // before under autoplay, any length of time under click-to-play. Sent then,
  // adbreakstart and adplay land ahead of viewBegin, and a viewer who waits on
  // the poster longer than the break's idle watchdog has the break closed
  // under them, so the ad that then plays is counted as content. Until the
  // element has played once, those two opening events are held here and sent
  // right after the first play. Any other ad event arriving first (the ad
  // failed, the break ended) releases them ahead of itself, so order is kept.
  const mediaElement = videoContainer as HTMLVideoElement;
  let viewerHasPlayed =
    mediaElement?.paused === false || (mediaElement?.played?.length ?? 0) > 0;
  const heldAdEvents: Array<[string, any]> = [];

  const releaseHeldAdEvents = () => {
    while (heldAdEvents.length > 0) {
      const [name, payload] = heldAdEvents.shift() as [string, any];
      dispatchEvent(name, payload);
    }
  };

  // The opening events of a preroll break, in the order hls.js raises them.
  // adrequest/adresponse are held with adbreakstart so no row precedes
  // viewBegin; the preroll latency fields are measured separately and keep
  // their real timestamps.
  const HELD_UNTIL_PLAY = new Set([
    "adbreakstart",
    "adrequest",
    "adresponse",
    "adplay",
  ]);

  // The postroll has closed and the content's ended is out. hls.js still
  // reloads the postroll's asset list after that, which sent an adrequest and
  // adresponse after ended for a break nobody would see. Nothing ad-related
  // is reported again until the viewer plays.
  let contentFinished = false;

  const dispatchAdEvent = (name: string, payload: any) => {
    if (contentFinished) {
      return;
    }
    if (!viewerHasPlayed && HELD_UNTIL_PLAY.has(name)) {
      heldAdEvents.push([name, payload]);
      return;
    }

    releaseHeldAdEvents();
    dispatchEvent(name, payload);
  };

  // Registered after the tracker's own play listener, so the play row and
  // viewBegin are already out when the held events follow.
  const handleFirstPlay = () => {
    viewerHasPlayed = true;
    contentFinished = false;
    releaseHeldAdEvents();
  };

  // HLS Interstitials (hls.js 1.5+). Feature-gated on the event constants
  // existing, so older hls.js builds skip registration and legacy CUE-OUT
  // handling is unaffected.
  const handleInterstitialStarted = guard(
    "interstitialStarted",
    (_event: any, data: any) => {
      const event = data?.event ?? data;
      const breakId = event?.identifier ?? event?.dateRange?.id;
      const position = breakPositionOf(event?.cue);

      // hls.js resolves duration through a fallback chain ending in
      // plannedDuration || 0, and an X-ASSET-LIST break has no real figure until
      // the list loads. Zero means "not known yet" rather than a zero length
      // break, so it is left out and re-read when the break ends.
      const declaredDuration = event?.duration;
      const duration =
        declaredDuration > 0 ? toMilliseconds(declaredDuration) : undefined;

      // Where the break interrupts the primary content timeline. startOffset,
      // not startTime, because a preroll interrupts nothing and must read 0
      // however the packager dated its marker - Apple's own sample stamps a
      // CUE="PRE" break at ten seconds, and startTime would report that. For
      // every other break the two are identical.
      const timeOffset = toMilliseconds(breakOffsetOf(event));

      // A single asset gives its own URI; a pod names the list instead. Either
      // way this is the host actually serving ad media, which is what separates
      // an ad CDN problem from a content CDN problem.
      const assetUrl = event?.assetUrl ?? event?.assetListUrl;

      // A seek past an ad the viewer may not jump (X-RESTRICT="JUMP"): hls.js
      // opens the break from inside its own handler for the element's seeking,
      // before that seeking reaches the SDK. The element is still seeking now,
      // so the viewer's seek is reported here, ahead of the break it caused;
      // the element's own seeking that follows is the same seek.
      if (
        viewerHasPlayed &&
        mediaElement?.seeking === true &&
        position !== "preroll"
      ) {
        dispatchEvent("seeking", {});
      }

      // A break that was waiting on its asset list is started by hls.js from
      // inside its own ASSET_LIST_LOADED handler, before this monitor's
      // listener for that event runs. hls.js stores the response on the break
      // first, so the answer goes out here, ahead of the row that opens the
      // break, and the late ASSET_LIST_LOADED finds the request already closed.
      if (event?.assetListResponse !== undefined) {
        answerListRequest(event, event.assetListResponse?.ASSETS);
      }

      openBreakId = breakId ?? "break";
      dispatchAdEvent("adbreakstart", {
        view_ad_break_id: breakId,
        view_ad_break_position: position,
        view_ad_duration: duration,
        view_ad_time_offset: timeOffset,
        // The break's own position. Read live, a break opened by a jump to its
        // start could read a hair under it (29,98 s for a 0:30 break) and show
        // as 0:29. A postroll keeps the live read: it opens where content ended.
        ...(position !== "postroll" && typeof timeOffset === "number"
          ? { player_playhead_time: timeOffset }
          : {}),
        view_ad_asset_hostname: assetUrl ? getHostName(assetUrl) : undefined,
        // Not a standard interstitial attribute. Present only when the SSAI
        // vendor writes it onto the EXT-X-DATERANGE.
        view_ad_system: event?.dateRange?.attr?.["X-AD-SYSTEM"],
      });

      // A single asset break (X-ASSET-URI) never triggers ASSET_LIST_LOADING, so
      // the request signal has to come from here. This used to be gated on
      // assetListUrl being absent as the test for "single asset", but hls.js
      // populates that property for those breaks too, so the condition never
      // held and no preroll ever reported a request time. Both paths now fire
      // and prerollDispatched keeps it to one per view.
      // A single X-ASSET-URI is the ad's own stream, not an ad tag: no tag
      // URL is reported for it, so a stream-URL preroll has no tag hostname.
      if (event?.cue?.pre) {
        signalPrerollRequested(breakId, undefined);
      }
    },
  );

  // An X-ASSET-LIST break has no declared duration when it opens - hls.js only
  // learns the real length once it has fetched the list - so INTERSTITIAL_ENDED
  // stashes the settled figure for PRIMARY_RESUMED to send. The two fire back
  // to back, so nothing is lost by carrying it across.
  let settledBreakDuration: number | undefined;

  // The break hls.js has opened and not yet resumed from. PRIMARY_RESUMED also
  // fires when hls.js skips a break whose asset list failed to load ahead of
  // time; with nothing open there is no adbreakend to send.
  let openBreakId: string | undefined;

  // One adbreakend per open break, whichever hls.js event says the break is
  // over. The duration stashed by INTERSTITIAL_ENDED goes out on the row.
  // A non-fatal ad error waiting to be judged. hls.js reports every failed
  // or aborted segment request of an ad, retries it, and the ad usually plays
  // on; reported at once, each retry was an adError row for an ad that then
  // completed. Held here instead: dropped when the ad's own player loads a
  // segment again (a retry succeeded) or the ad plays to its end; sent once
  // when the next ad starts, the break closes, the monitor is torn down, or
  // the ad has not recovered within the limit below. Playback alone is not
  // recovery - the ad keeps playing from what it had buffered after the
  // network is gone. Fatal errors go out at once.
  let pendingAdError:
    | {
        payload: any;
        timer: ReturnType<typeof setTimeout>;
        stopWatching: () => void;
      }
    | undefined;
  // How long the ad may go without a new load attempt before the error
  // stands. Each attempt the ad's player starts restarts the wait, so a retry
  // still crawling in on a slow network is not judged a failure; an ad whose
  // player has stopped trying is not recovering, and nothing else may ever
  // close it (the break stays open until the viewer gives up). 10 s was too
  // short on 3G: one retry took 13.5 s, the error went out, and the ad then
  // played to its end (QA views eec156da, 78a74429).
  const AD_ERROR_RECOVERY_MS = 20000;
  // Ads in the open break already reported as errored: retries of the same
  // failure collapse into the one row.
  const reportedErrorAssets = new Set<string>();

  const sendAdError = (payload: any) => {
    const key =
      payload?.view_ad_asset_id ?? payload?.view_ad_break_id ?? "break";
    if (reportedErrorAssets.has(key)) {
      return;
    }
    reportedErrorAssets.add(key);
    dispatchAdEvent("aderror", payload);
  };

  const dropPendingAdError = () => {
    if (pendingAdError !== undefined) {
      clearTimeout(pendingAdError.timer);
      pendingAdError.stopWatching();
      pendingAdError = undefined;
    }
  };

  const flushPendingAdError = () => {
    const pending = pendingAdError;
    dropPendingAdError();
    if (pending !== undefined) {
      sendAdError(pending.payload);
    }
  };

  const closeOpenBreak = () => {
    flushPendingAdError();
    reportedErrorAssets.clear();
    activeAssetPlayer = undefined;

    if (openBreakId === undefined) {
      settledBreakDuration = undefined;
      return;
    }

    openBreakId = undefined;
    dispatchAdEvent("adbreakend", {
      view_ad_duration: settledBreakDuration,
    });
    settledBreakDuration = undefined;
  };

  const handleInterstitialEnded = guard(
    "interstitialEnded",
    (_event: any, data: any) => {
      const duration = data?.event?.duration;
      settledBreakDuration =
        duration > 0 ? toMilliseconds(duration) : undefined;

      // After the last item in the schedule hls.js has no primary content to
      // go back to, so PRIMARY_RESUMED never fires and the break would stay
      // open until the watchdog or the end of the view closed it with the
      // wrong reason. Close it here; a PRIMARY_RESUMED that does follow finds
      // nothing open. A postroll also ends the content: hls.js moves to it a
      // frame before the element reaches its end and leaves the element paused
      // afterwards, so the element never raises ended on its own.
      const items = data?.schedule;
      const isLastItem =
        Array.isArray(items) && data?.scheduleIndex === items.length - 1;
      const isPostroll = data?.event?.cue?.post === true;
      if (openBreakId !== undefined && (isPostroll || isLastItem)) {
        closeOpenBreak();
        if (isPostroll) {
          dispatchEvent("ended", {});
          contentFinished = true;
        }
      }
    },
  );

  // The asset player hls.js attached for the ad in progress. The ad plays
  // through the primary media element, whose timeupdate keeps firing, but its
  // own position and duration live on this object; that is what the quartile
  // check needs. Held from asset start to asset end or break end - not cleared
  // on an asset error, because hls.js may retry and the same player carries on.
  let activeAssetPlayer: any;

  // The first candidate that is a positive number, or undefined when none is.
  const firstPositive = (...candidates: any[]): number | undefined =>
    candidates.find((candidate) => candidate > 0);

  const handleAdProgressTick = () => {
    const player = activeAssetPlayer;
    if (!player) {
      return;
    }

    const position = player.currentTime;
    // The ad's own length. player.duration is already capped by the break's
    // playout limit, which would make a cut ad look complete and move the
    // quartiles onto the cut length; the asset item carries the real figure.
    const duration = firstPositive(player.assetItem?.duration, player.duration);

    if (duration === undefined || typeof position !== "number") {
      return;
    }

    dispatchEvent("adprogress", { position, duration });
  };

  const handleInterstitialsPrimaryResumed = guard("primaryResumed", () => {
    closeOpenBreak();
  });

  // The break's X-PLAYOUT-LIMIT will cut this ad short. hls.js ends a cut ad
  // with the same asset-ended event as a natural end, and consumes its own
  // PLAYOUT_LIMIT_REACHED before any later listener runs, so the cut has to
  // be read from the schedule. Checked when the ad starts and again when it
  // ends: a single-asset break learns the ad's length only once its playlist
  // has loaded. Keyed by asset, so a repeat and a held adplay are harmless.
  const signalPlayoutCut = (breakEvent: any, asset: any) => {
    const playoutLimit = breakEvent?.playoutLimit;
    if (typeof playoutLimit !== "number" || !Number.isFinite(playoutLimit)) {
      return;
    }
    // The ad's own length. breakEvent.duration is already capped by the
    // limit, so it cannot be the comparison.
    const assetDuration = firstPositive(
      asset?.duration,
      breakEvent?.dateRange?.duration,
    );
    const assetPlayout = playoutLimit - (asset?.startOffset ?? 0);
    if (assetDuration !== undefined && assetPlayout < assetDuration) {
      dispatchEvent("adplayoutlimit", { view_ad_asset_id: asset?.identifier });
    }
  };

  // One break may contain multiple ad assets. INTERSTITIAL_ASSET_STARTED
  // fires per asset; view_ad_asset_id carries hls.js's internal identifier
  // (generateAssetIdentifier output) rather than any VAST Ad ID.
  // Ms into the break before the viewer may skip, from the HLS skip control:
  // the asset list's SKIP-CONTROL.OFFSET, or X-SKIP-CONTROL-OFFSET on the
  // EXT-X-DATERANGE. hls.js parses neither but keeps both on the break. A break
  // marked X-RESTRICT="SKIP" is not skippable at all, so it has no offset.
  // Absent, not 0, when the stream says nothing: 0 would mean "skippable at
  // once".
  const skipOffsetOf = (breakEvent: any): number | undefined => {
    if (breakEvent?.restrictions?.skip === true) {
      return undefined;
    }
    const raw =
      breakEvent?.assetListResponse?.["SKIP-CONTROL"]?.OFFSET ??
      breakEvent?.dateRange?.attr?.["X-SKIP-CONTROL-OFFSET"];
    const seconds =
      raw === undefined || raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(seconds) && seconds >= 0
      ? toMilliseconds(seconds)
      : undefined;
  };

  const handleInterstitialAssetStarted = guard(
    "assetStarted",
    (_event: any, data: any) => {
      const asset = data?.asset ?? data?.assetItem;
      const breakEvent = data?.event;
      const assetId = asset?.identifier;
      const assetIndex = data?.assetListIndex;
      const breakId = breakEvent?.identifier ?? breakEvent?.dateRange?.id;

      flushPendingAdError();
      activeAssetPlayer = data?.player;

      // adplay, not adplaying. hls.js raises this when it selects and attaches
      // the asset player - bufferAssetPlayer runs after the trigger - so no
      // frame has rendered and none may ever. An ad sitting paused on its first
      // frame reaches here exactly the same. The impression is derived in
      // nucleusState, from the media element actually reporting playback.
      dispatchAdEvent("adplay", {
        view_ad_break_id: breakId,
        view_ad_asset_id: assetId,
        view_ad_asset_index: assetIndex,
        view_ad_asset_url: asset?.uri,
        // The host serving this ad's media. The break opened with the list's
        // host, which is an ad server, not the CDN the creative comes from.
        view_ad_asset_hostname: asset?.uri ? getHostName(asset.uri) : undefined,
        // Length of this one ad, as against view_ad_duration which covers the
        // whole break. Nullable on the asset item, so guarded.
        view_ad_asset_duration:
          asset?.duration > 0 ? toMilliseconds(asset.duration) : undefined,
        view_ad_skip_time_offset: skipOffsetOf(breakEvent),
      });

      signalPlayoutCut(breakEvent, asset);
    },
  );

  // Closes an individual ad. Paired with its adplaying this is what makes ad
  // completion measurable - whether the viewer saw the whole thing or it was
  // cut short.
  const handleInterstitialAssetEnded = guard(
    "assetEnded",
    (_event: any, data: any) => {
      const asset = data?.asset ?? data?.assetItem;
      const breakEvent = data?.event;

      // Played to its end: whatever it raised on the way, it did not fail
      dropPendingAdError();
      activeAssetPlayer = undefined;

      signalPlayoutCut(breakEvent, asset);
      dispatchAdEvent("adended", {
        view_ad_break_id: breakEvent?.identifier ?? breakEvent?.dateRange?.id,
        view_ad_asset_id: asset?.identifier,
        view_ad_asset_index: data?.assetListIndex,
        // The ad's real length. At adplay hls.js only had the length the
        // playlist declared; once the ad's media loads it replaces that with
        // the measured one, and sums those into the break's duration. Sent
        // again here so view_ad_asset_duration and view_ad_duration agree.
        view_ad_asset_duration:
          asset?.duration > 0 ? toMilliseconds(asset.duration) : undefined,
      });
    },
  );

  // The schedule is known from the manifest before playback reaches any of it,
  // so a preroll can be reported as requested even if it never plays. Paired
  // with view_preroll_played that gives a preroll fill rate.
  //
  // Fires on every playlist refresh for a live stream. Re-dispatching is
  // deliberate rather than latched here, so the flag is set again for the next
  // video after a view change.
  const handleInterstitialsUpdated = guard(
    "interstitialsUpdated",
    (_event: any, data: any) => {
      const scheduled: any[] = data?.events ?? [];
      const hasPreroll = scheduled.some((item: any) => item?.cue?.pre);

      if (!hasPreroll) {
        return;
      }

      dispatchEvent("prerollScheduled", {});
    },
  );

  // The ad request itself leaving, as distinct from the break opening. Only
  // stamped for a preroll, since that is the one whose latency the viewer
  // experiences as the video failing to start.
  // Breaks whose asset list request has gone out and not yet been answered
  // with an adresponse row. Keyed by break id, like the request itself.
  const openListRequests = new Set<string>();

  const handleAssetListLoading = guard(
    "assetListLoading",
    (_event: any, data: any) => {
      const event = data?.event;
      // hls.js 1.7.4 re-fetches a played preroll's list once the last midroll
      // is behind the playhead: its buffer preloader still sees the preroll on
      // the timeline. Nothing will play from it, and reporting it added an
      // adRequest/adResponse at 0:00 and inflated view_ad_request_count. The
      // matching response is dropped too, as no request is left open for it.
      if (event?.hasPlayed === true) {
        return;
      }
      const breakId = event?.identifier ?? event?.dateRange?.id;

      openListRequests.add(breakId ?? "break");
      // Correlates this request with the response that answers it. Timestamp
      // order is not enough: a pod fetch and a waterfall both put several
      // requests in flight at once, and the replies can come back interleaved.
      dispatchAdEvent("adrequest", {
        view_ad_break_id: breakId,
        view_ad_request_id: breakId,
        view_ad_tag_url: event?.assetListUrl,
        player_playhead_time: requestPlayheadOf(event),
        ...breakFieldsOf(event),
      });

      // Preroll latency is the one a viewer reads as the video failing to
      // start, so it keeps its own timestamp rather than being derived. Shares
      // the once-per-view guard with the break-opening path.
      if (event?.cue?.pre) {
        signalPrerollRequested(breakId, event?.assetListUrl);
      }
    },
  );

  // The break a list request belongs to, for the rows that precede its
  // adbreakstart. hls.js fetches the list ahead of the break, so without these
  // the request rows would carry the previous break's position and offset.
  const breakFieldsOf = (event: any) => ({
    view_ad_break_position: breakPositionOf(event?.cue),
    view_ad_time_offset: toMilliseconds(breakOffsetOf(event)),
    view_ad_duration:
      event?.duration > 0 ? toMilliseconds(event.duration) : undefined,
    view_ad_asset_hostname: event?.assetListUrl
      ? getHostName(event.assetListUrl)
      : undefined,
  });

  // The playhead for a list request and its response. When the break is
  // opening now - playback reached it, or a seek went past it - that is the
  // break's own position, like its adbreakstart: QA saw the request of a seek
  // past the 0:40 break at 0:52 (the seek target, read from the element) and
  // its response a millisecond later at 0:40 (hls.js had switched). A list
  // hls.js fetches ahead of a break still to come keeps the live position.
  const requestPlayheadOf = (event: any): number | undefined => {
    const breakStart = Number(breakOffsetOf(event));
    if (!Number.isFinite(breakStart)) {
      return undefined;
    }
    const contentTime = Number(
      (videoContainer as HTMLVideoElement)?.currentTime,
    );
    const opening =
      openBreakId !== undefined ||
      event?.cue?.pre === true ||
      (Number.isFinite(contentTime) && contentTime >= breakStart - 0.5);
    return opening ? toMilliseconds(breakStart) : undefined;
  };

  // Closes the request. The pair gives ad server latency at the backend
  // without the SDK computing a duration of its own. Once per request: the
  // break-start path below may have answered it already.
  const answerListRequest = (event: any, assets: any) => {
    const breakId = event?.identifier ?? event?.dateRange?.id;
    if (!openListRequests.delete(breakId ?? "break")) {
      return;
    }

    dispatchAdEvent("adresponse", {
      view_ad_break_id: breakId,
      view_ad_request_id: breakId,
      player_playhead_time: requestPlayheadOf(event),
      ...breakFieldsOf(event),
      // Zero is a no-fill, which is a different thing from an error and
      // needs to be visible as one.
      view_ad_response_count: Array.isArray(assets) ? assets.length : undefined,
    });
  };

  const handleAssetListLoaded = guard(
    "assetListLoaded",
    (_event: any, data: any) => {
      answerListRequest(data?.event, data?.assetListResponse?.ASSETS);
    },
  );

  const handleInterstitialAssetError = guard(
    "assetError",
    (_event: any, data: any) => {
      const asset = data?.asset ?? data?.assetItem;
      const breakEvent = data?.event;
      const assetId = asset?.identifier;
      const breakId = breakEvent?.identifier ?? breakEvent?.dateRange?.id;
      const errorDetails = data?.error?.message ?? data?.details;

      const payload = {
        view_ad_break_id: breakId,
        view_ad_asset_id: assetId,
        view_ad_asset_index: data?.assetListIndex,
        view_ad_asset_url: asset?.uri,
        // Names the player that raised it. A player error and a VAST error
        // share no numbering, so the code is uninterpretable without this.
        view_ad_error_source: "hlsjs",
        view_ad_error_code: data?.details,
        view_ad_error_message: errorDetails,
        // hls.js forces fatal false on the interstitial payload itself, so the
        // underlying error is what says whether the break survived.
        view_ad_error_fatal: data?.error?.fatal ?? data?.fatal,
      };

      if (payload.view_ad_error_fatal === true) {
        dropPendingAdError();
        sendAdError(payload);
        return;
      }

      // Keep the first error of a run of retries. A segment the ad's own
      // player then loads is the retry succeeding.
      if (pendingAdError === undefined) {
        const assetHls = activeAssetPlayer?.hls;
        const onRecovered = () => dropPendingAdError();
        // A new attempt: the ad is still trying, so the wait starts over
        const onRetry = () => {
          if (pendingAdError !== undefined) {
            clearTimeout(pendingAdError.timer);
            pendingAdError.timer = setTimeout(
              flushPendingAdError,
              AD_ERROR_RECOVERY_MS,
            );
          }
        };
        assetHls?.on?.(hlsPlayer.Events.FRAG_LOADED, onRecovered);
        assetHls?.on?.(hlsPlayer.Events.FRAG_LOADING, onRetry);
        pendingAdError = {
          payload,
          timer: setTimeout(flushPendingAdError, AD_ERROR_RECOVERY_MS),
          stopWatching: () => {
            assetHls?.off?.(hlsPlayer.Events.FRAG_LOADED, onRecovered);
            assetHls?.off?.(hlsPlayer.Events.FRAG_LOADING, onRetry);
          },
        };
      }
    },
  );

  // The break's asset list itself failed: the URL 404ed, timed out, did not
  // parse, or one of its entries was unusable. hls.js reports these through
  // ERROR with these details, not through a dedicated event, and it fetches
  // lists ahead of the break - so when the list fails the break is often
  // skipped and never opens. Without this a break whose list never loaded
  // showed as nothing at all. If no break is open the failure is wrapped in
  // its own adbreakstart and adbreakend, so the engine settles it as a break
  // that failed rather than losing it.
  const assetListErrorDetails = new Set(
    [
      hlsPlayer.ErrorDetails?.ASSET_LIST_LOAD_ERROR,
      hlsPlayer.ErrorDetails?.ASSET_LIST_LOAD_TIMEOUT,
      hlsPlayer.ErrorDetails?.ASSET_LIST_PARSING_ERROR,
      hlsPlayer.ErrorDetails?.INTERSTITIAL_ASSET_ITEM_ERROR,
    ].filter((name) => typeof name === "string"),
  );

  const handleAssetListError = (data: any) => {
    const interstitial = data?.interstitial;
    const breakId =
      interstitial?.identifier ?? interstitial?.dateRange?.id ?? "break";
    const wrapInBreak = openBreakId !== breakId;

    if (wrapInBreak) {
      openBreakId = breakId;
      dispatchAdEvent("adbreakstart", {
        view_ad_break_id: breakId,
        view_ad_break_position: breakPositionOf(interstitial?.cue),
        view_ad_time_offset: toMilliseconds(breakOffsetOf(interstitial)),
        view_ad_asset_hostname: data?.url ? getHostName(data.url) : undefined,
      });
    }

    dispatchAdEvent("aderror", {
      view_ad_break_id: breakId,
      view_ad_tag_url: data?.url ?? interstitial?.assetListUrl,
      view_ad_error_source: "hlsjs",
      view_ad_error_code: data?.details,
      view_ad_error_message:
        data?.error?.message ??
        (data?.response?.code
          ? `Asset list request failed (status ${data.response.code})`
          : undefined) ??
        data?.reason ??
        String(data?.details),
      view_ad_error_fatal: data?.error?.fatal ?? data?.fatal,
    });

    if (wrapInBreak) {
      openBreakId = undefined;
      dispatchAdEvent("adbreakend", {});
    }
  };

  const handleFragmentAborted = (
    canceledEvent: any,
    canceledState: { frag: { _url: string } },
  ) => {
    const fragUrl = canceledState.frag?._url || "";
    dispatchEvent("requestCanceled", {
      request_event_type: canceledEvent,
      request_url: fragUrl,
      request_type: "media",
      request_hostname: getHostName(fragUrl),
    });
  };

  const handleError = (
    _accessor: any,
    data: {
      type: string;
      details: any;
      frag?: { url: string };
      url?: any;
      response?: { code: number; text: string };
      fatal: boolean;
      reason?: string;
      level?: string;
      error?: string;
      event?: string;
      err?: { message: string };
    },
  ) => {
    const {
      type: errorType,
      details: errorDetails,
      frag,
      url,
      response,
      fatal,
      reason,
      level,
      error,
      event,
      err,
    } = data;

    // An ad failure, not a content one: reported through the ad path and kept
    // out of the view's player error and request failure fields.
    if (assetListErrorDetails.has(errorDetails)) {
      handleAssetListError(data);
      return;
    }

    const errorUrl = frag?.url ?? url ?? "";
    const errorContext = [
      errorUrl ? `url: ${errorUrl}` : "",
      response?.code || response?.text
        ? `response: ${response.code}, ${response.text}`
        : "",
      reason ? `failure reason: ${reason}` : "",
      level ? `level: ${level}` : "",
      error ? `error: ${error}` : "",
      event ? `event: ${event}` : "",
      err?.message ? `error message: ${err.message}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    // Only fatal errors are reported. Non fatal hls.js errors are frequent and
    // recoverable, and reporting them would latch the view into an error state.
    if (fatal && errorTracking?.automaticErrorTracking) {
      dispatchEvent("error", {
        player_error_code: errorType,
        player_error_message: errorDetails,
        player_error_context: errorContext,
        player_error_severity: "fatal",
      });
      return;
    }

    const loadErrors = new Set([
      hlsPlayer.ErrorDetails.MANIFEST_LOAD_ERROR,
      hlsPlayer.ErrorDetails.MANIFEST_LOAD_TIMEOUT,
      hlsPlayer.ErrorDetails.FRAG_LOAD_ERROR,
      hlsPlayer.ErrorDetails.FRAG_LOAD_TIMEOUT,
      hlsPlayer.ErrorDetails.LEVEL_LOAD_ERROR,
      hlsPlayer.ErrorDetails.LEVEL_LOAD_TIMEOUT,
      hlsPlayer.ErrorDetails.AUDIO_TRACK_LOAD_ERROR,
      hlsPlayer.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT,
      hlsPlayer.ErrorDetails.SUBTITLE_LOAD_ERROR,
      hlsPlayer.ErrorDetails.SUBTITLE_LOAD_TIMEOUT,
      hlsPlayer.ErrorDetails.KEY_LOAD_ERROR,
      hlsPlayer.ErrorDetails.KEY_LOAD_TIMEOUT,
    ]);

    if (loadErrors.has(errorDetails)) {
      const requestTypeMap: Record<string, string> = {
        [hlsPlayer.ErrorDetails.FRAG_LOAD_ERROR]: "media",
        [hlsPlayer.ErrorDetails.FRAG_LOAD_TIMEOUT]: "media",
        [hlsPlayer.ErrorDetails.AUDIO_TRACK_LOAD_ERROR]: "audio",
        [hlsPlayer.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT]: "audio",
        [hlsPlayer.ErrorDetails.SUBTITLE_LOAD_ERROR]: "subtitle",
        [hlsPlayer.ErrorDetails.SUBTITLE_LOAD_TIMEOUT]: "subtitle",
        [hlsPlayer.ErrorDetails.KEY_LOAD_ERROR]: "encryption",
        [hlsPlayer.ErrorDetails.KEY_LOAD_TIMEOUT]: "encryption",
      };

      const requestType = requestTypeMap[errorType] ?? "manifest";

      dispatchEvent("requestFailed", {
        request_error: errorDetails,
        request_url: errorUrl,
        request_hostname: getHostName(errorUrl),
        request_type: requestType,
        request_error_code: response?.code,
        request_error_text: response?.text,
      });
    }
  };

  if (videoContainer?.fp) {
    videoContainer.fp.destroyHlsMonitoring = () => {
      // Runs before the view ends: an ad that errored and never moved again
      // until the viewer left is still reported as the failure it was.
      flushPendingAdError();
      hlstag.off(hlsPlayer.Events.MANIFEST_LOADED, handleManifestLoaded);
      hlstag.off(hlsPlayer.Events.LEVEL_LOADED, handleLevelLoaded);
      hlstag.off(hlsPlayer.Events.AUDIO_TRACK_LOADED, handleTrackLoaded);
      hlstag.off(hlsPlayer.Events.FRAG_LOADED, handleFragmentLoaded);
      hlstag.off(hlsPlayer.Events.LEVEL_SWITCHED, handleLevelSwitched);
      hlstag.off(
        hlsPlayer.Events.FRAG_LOAD_EMERGENCY_ABORTED,
        handleFragmentAborted,
      );
      hlstag.off(hlsPlayer.Events.ERROR, handleError);
      if (hlsPlayer.Events.INTERSTITIAL_STARTED) {
        hlstag.off(
          hlsPlayer.Events.INTERSTITIAL_STARTED,
          handleInterstitialStarted,
        );
      }
      if (hlsPlayer.Events.INTERSTITIALS_PRIMARY_RESUMED) {
        hlstag.off(
          hlsPlayer.Events.INTERSTITIALS_PRIMARY_RESUMED,
          handleInterstitialsPrimaryResumed,
        );
      }
      if (hlsPlayer.Events.INTERSTITIALS_UPDATED) {
        hlstag.off(
          hlsPlayer.Events.INTERSTITIALS_UPDATED,
          handleInterstitialsUpdated,
        );
      }
      if (hlsPlayer.Events.ASSET_LIST_LOADING) {
        hlstag.off(hlsPlayer.Events.ASSET_LIST_LOADING, handleAssetListLoading);
      }
      if (hlsPlayer.Events.ASSET_LIST_LOADED) {
        hlstag.off(hlsPlayer.Events.ASSET_LIST_LOADED, handleAssetListLoaded);
      }
      if (hlsPlayer.Events.INTERSTITIAL_ASSET_ENDED) {
        hlstag.off(
          hlsPlayer.Events.INTERSTITIAL_ASSET_ENDED,
          handleInterstitialAssetEnded,
        );
      }
      if (hlsPlayer.Events.INTERSTITIAL_ENDED) {
        hlstag.off(
          hlsPlayer.Events.INTERSTITIAL_ENDED,
          handleInterstitialEnded,
        );
      }
      if (hlsPlayer.Events.INTERSTITIAL_ASSET_STARTED) {
        hlstag.off(
          hlsPlayer.Events.INTERSTITIAL_ASSET_STARTED,
          handleInterstitialAssetStarted,
        );
      }
      if (hlsPlayer.Events.INTERSTITIAL_ASSET_ERROR) {
        hlstag.off(
          hlsPlayer.Events.INTERSTITIAL_ASSET_ERROR,
          handleInterstitialAssetError,
        );
      }
      videoContainer.removeEventListener?.("timeupdate", handleAdProgressTick);
      videoContainer.removeEventListener?.("play", handleFirstPlay);
      heldAdEvents.length = 0;
      activeAssetPlayer = undefined;
      hlstag.off(
        hlsPlayer.Events.DESTROYING,
        videoContainer.fp?.destroyHlsMonitoring,
      );
      delete videoContainer.fp?.destroyHlsMonitoring;
    };
  }

  // The ad's progress rides the element's own timeupdate; nothing fires unless
  // an asset player is held, so this costs nothing outside a break.
  videoContainer?.addEventListener?.("timeupdate", handleAdProgressTick);
  videoContainer?.addEventListener?.("play", handleFirstPlay);

  // Attach event listeners
  hlstag.on(hlsPlayer.Events.MANIFEST_LOADED, handleManifestLoaded);
  hlstag.on(hlsPlayer.Events.LEVEL_LOADED, handleLevelLoaded);
  hlstag.on(hlsPlayer.Events.AUDIO_TRACK_LOADED, handleTrackLoaded);
  hlstag.on(hlsPlayer.Events.FRAG_LOADED, handleFragmentLoaded);
  hlstag.on(hlsPlayer.Events.LEVEL_SWITCHED, handleLevelSwitched);
  hlstag.on(
    hlsPlayer.Events.FRAG_LOAD_EMERGENCY_ABORTED,
    handleFragmentAborted,
  );
  hlstag.on(hlsPlayer.Events.ERROR, handleError);

  if (hlsPlayer.Events.INTERSTITIAL_STARTED) {
    hlstag.on(hlsPlayer.Events.INTERSTITIAL_STARTED, handleInterstitialStarted);
  }

  if (hlsPlayer.Events.INTERSTITIALS_PRIMARY_RESUMED) {
    hlstag.on(
      hlsPlayer.Events.INTERSTITIALS_PRIMARY_RESUMED,
      handleInterstitialsPrimaryResumed,
    );
  }

  if (hlsPlayer.Events.INTERSTITIALS_UPDATED) {
    hlstag.on(
      hlsPlayer.Events.INTERSTITIALS_UPDATED,
      handleInterstitialsUpdated,
    );
  }

  if (hlsPlayer.Events.ASSET_LIST_LOADING) {
    hlstag.on(hlsPlayer.Events.ASSET_LIST_LOADING, handleAssetListLoading);
  }

  if (hlsPlayer.Events.ASSET_LIST_LOADED) {
    hlstag.on(hlsPlayer.Events.ASSET_LIST_LOADED, handleAssetListLoaded);
  }

  if (hlsPlayer.Events.INTERSTITIAL_ASSET_ENDED) {
    hlstag.on(
      hlsPlayer.Events.INTERSTITIAL_ASSET_ENDED,
      handleInterstitialAssetEnded,
    );
  }

  if (hlsPlayer.Events.INTERSTITIAL_ENDED) {
    hlstag.on(hlsPlayer.Events.INTERSTITIAL_ENDED, handleInterstitialEnded);
  }

  if (hlsPlayer.Events.INTERSTITIAL_ASSET_STARTED) {
    hlstag.on(
      hlsPlayer.Events.INTERSTITIAL_ASSET_STARTED,
      handleInterstitialAssetStarted,
    );
  }

  if (hlsPlayer.Events.INTERSTITIAL_ASSET_ERROR) {
    hlstag.on(
      hlsPlayer.Events.INTERSTITIAL_ASSET_ERROR,
      handleInterstitialAssetError,
    );
  }

  hlstag.on(
    hlsPlayer.Events.DESTROYING,
    videoContainer.fp?.destroyHlsMonitoring,
  );
};
