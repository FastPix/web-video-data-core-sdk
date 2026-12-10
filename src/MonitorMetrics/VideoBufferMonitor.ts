// Define types for data and parameters used in the classes
interface BufferData {
  view_rebuffer_count?: number;
  view_rebuffer_duration?: number;
  view_ad_rebuffer_count?: number;
  view_ad_rebuffer_duration?: number;
  view_watch_time?: number;
  view_rebuffer_frequency?: number | null;
  view_rebuffer_percentage?: number;
  // Timestamp of the most recent rebuffer. Sent rather than an elapsed value so
  // 'time since' can be measured against any beacon's viewer_timestamp
  view_last_rebuffer_start_time?: number;
  player_playhead_time: number;
}

interface Params {
  disablePlayheadRebufferTracking: boolean;
  allowRebufferTracking?: boolean;
  adBreakActive?: boolean;
  adBreakClosing?: boolean;
  // The ad on screen has rendered a frame, and is paused. Together they say
  // whether a stuck playhead inside a break is a stall or just an ad that has
  // not started (or resumed) yet.
  adAssetRendered?: boolean;
  adAssetPaused?: boolean;
  fetchMediaTime?: () => number | undefined;
  fetchSeeking?: () => boolean;
  data: BufferData;
  userConfigData?: {
    actionableData?: {
      debug?: boolean;
    };
  };
  dispatch: (event: string, data?: Record<string, any>) => void;
  filterData: (event: string) => void;
  gripper?: {
    videoDragged: boolean;
    engineSeekOpen?: boolean;
  };
  playheadProgressing: boolean;
}

interface Emitter {
  on: (
    event: string,
    callback: (data: { viewer_timestamp: number }) => void,
  ) => void;
}

interface ViewerData {
  viewer_timestamp: number;
}

class BufferProcessor {
  [x: string]: any;
  startTimer: number | undefined;
  // Parallel to startTimer, but only running when adBreakActive was true at
  // the buffering event. Kept separate so a stall that straddles an ad-to-
  // content transition can't credit its tail to the wrong bucket.
  startTimerAd: number | undefined;
  params: Params;
  emitter: Emitter;

  constructor(params: Params, emitter: Emitter) {
    this.params = params;
    this.emitter = emitter;

    if (!params.allowRebufferTracking) {
      this.initEventListeners();
    }
  }

  initEventListeners() {
    this.emitter.on("pulseStart", (data: ViewerData) =>
      this.processBufferMetrics(data),
    );
    this.emitter.on("buffering", (data: ViewerData) =>
      this.handleBufferingStart(data, false),
    );
    this.emitter.on("buffered", (data: ViewerData) =>
      this.handleBufferingEnd(data),
    );
    // The same detector, named by nucleusState for the ad when the stall began
    // inside a break. Its end arrives as adbuffered even after the break closed.
    this.emitter.on("adbuffering", (data: ViewerData) =>
      this.handleBufferingStart(data, true),
    );
    this.emitter.on("adbuffered", (data: ViewerData) =>
      this.handleBufferingEnd(data),
    );
    this.emitter.on("configureView", () => this.resetTimer());
  }

  handleBufferingStart(data: ViewerData, isAd: boolean) {
    // An ad stalling is not the content stalling. hls.js plays interstitials
    // through the same media element, so a stall raised during a break
    // describes the ad; nucleusState names it adbuffering. It is credited to
    // the ad rebuffer bucket instead, so ad delivery quality shows up on its
    // own field and content rebuffer frequency and percentage stay clean.
    if (isAd) {
      if (!this.startTimerAd) {
        this.params.data.view_ad_rebuffer_count =
          (this.params.data.view_ad_rebuffer_count ?? 0) + 1;
        this.startTimerAd = data.viewer_timestamp;
      }
      return;
    }

    if (!this.startTimer) {
      this.params.data.view_last_rebuffer_start_time = data.viewer_timestamp;
      this.params.data.view_rebuffer_count =
        (this.params.data.view_rebuffer_count ?? 0) + 1;
      this.startTimer = data.viewer_timestamp;
    }
  }

  handleBufferingEnd(data: ViewerData) {
    if (this.startTimerAd) {
      this.params.data.view_ad_rebuffer_duration =
        (this.params.data.view_ad_rebuffer_duration ?? 0) +
        (data.viewer_timestamp - this.startTimerAd);
      this.startTimerAd = undefined;
      return;
    }
    this.processBufferMetrics(data);
    this.startTimer = undefined;
  }

  processBufferMetrics(timer: ViewerData) {
    if (this.startTimer) {
      const timeDiff = timer.viewer_timestamp - this.startTimer;
      this.params.data.view_rebuffer_duration =
        (this.params.data.view_rebuffer_duration ?? 0) + timeDiff;
      this.startTimer = timer.viewer_timestamp;

      if (this.params.data.view_rebuffer_duration > 300000) {
        this.delayBufferDestroyer();
      }
    }

    if (
      this.params.data.view_watch_time &&
      this.params.data.view_watch_time >= 0
    ) {
      if (
        this.params.data.view_rebuffer_count &&
        this.params.data.view_rebuffer_count > 0
      ) {
        this.params.data.view_rebuffer_frequency =
          this.params.data.view_rebuffer_count /
          this.params.data.view_watch_time;

        if (this.params.data.view_rebuffer_duration) {
          this.params.data.view_rebuffer_percentage =
            this.params.data.view_rebuffer_duration /
            this.params.data.view_watch_time;
        }
      }
    }
  }

  delayBufferDestroyer() {
    this.params.dispatch("viewCompleted");
    this.params.filterData("viewCompleted");

    if (this.params?.userConfigData?.actionableData?.debug) {
      console.warn(
        "Buffering lasted for more than five minutes, any subsequent events will be ignored unless there's a programChange or videoChange event.",
      );
    }
  }

  resetTimer() {
    this.startTimer = undefined;
    this.startTimerAd = undefined;
  }
}

class BufferMonitor {
  isWaiting: boolean;
  lastCheckedTime: number | null;
  lastPlayheadTime: number | null;
  lastUpdatedTime: number | null;
  waiter: Params;
  emitter: Emitter;

  constructor(waiter: Params, emitter: Emitter) {
    this.waiter = waiter;
    this.emitter = emitter;
    this.isWaiting = false;
    this.lastCheckedTime = null;
    this.lastPlayheadTime = null;
    this.lastUpdatedTime = null;

    if (
      !waiter.allowRebufferTracking &&
      !waiter.disablePlayheadRebufferTracking
    ) {
      this.setupEventListeners();
    }
  }

  setupEventListeners() {
    this.emitter.on("pulseStart", (data: ViewerData) =>
      this.checkForBuffering(data),
    );
    this.emitter.on("pulseEnd", (data: ViewerData) =>
      this.handleBufferingEnd(data),
    );
    this.emitter.on("seeking", (data: ViewerData) => {
      // The player putting the content back after a break, while the content
      // is already stalled: the same wait goes on. The seek tracker has run
      // first and flagged it. A viewer's seek ends the stall as before.
      if (this.isWaiting && this.waiter.gripper?.engineSeekOpen === true) {
        return;
      }
      if (this.isWaiting) {
        // A seek of the viewer's ends the stall where the stall was. The
        // element already reads the seek's destination by now.
        const stallPosition = this.lastPlayheadTime ?? undefined;
        this.endBuffering(data, stallPosition);
        this.clearBufferingState();
        return;
      }
      // Not stalled: start measuring again from the new position. Comparing
      // the playhead across a seek with the wall clock made the jump look
      // like slow playback and reported a stall that never happened.
      this.clearBufferingState();
    });
    this.emitter.on("viewCompleted", (data: ViewerData) =>
      this.handleBufferingEnd(data),
    );
  }

  checkForBuffering(data: ViewerData) {
    if (this.shouldResetBuffering()) {
      this.handleBufferingEnd(data);
      return;
    }

    if (this.lastCheckedTime === null) {
      this.startBuffering(data.viewer_timestamp);
      return;
    }

    // Mid-seek the clock jumps to the destination without playing anything.
    // During a stall that is not the stall ending: follow the new position.
    if (this.isWaiting && this.waiter.fetchSeeking?.() === true) {
      this.lastPlayheadTime = this.progressPosition();
      this.lastCheckedTime = data.viewer_timestamp;
      return;
    }

    // A jump playback cannot explain - backwards, or further than the time
    // since the last check allows - is the content being moved, not played:
    // the player putting it back after a break (QA: 0:20 to 0:21, 0:40 to
    // 0:43), with a seek that finished between two checks. A stall carries on
    // through it; it was reported as one stall ending and another starting.
    // Not stalled, measuring simply starts again from the new position.
    const position = this.progressPosition();
    const moved = position - (this.lastPlayheadTime ?? position);
    const sinceCheck = data.viewer_timestamp - this.lastCheckedTime;
    if (moved !== 0 && (moved < 0 || moved > 2 * sinceCheck + 250)) {
      if (this.isWaiting) {
        this.lastPlayheadTime = position;
        this.lastCheckedTime = data.viewer_timestamp;
      } else {
        this.startBuffering(data.viewer_timestamp);
      }
      return;
    }

    if (this.isPlayheadStuck()) {
      const elapsed = data.viewer_timestamp - (this.lastUpdatedTime ?? 0);
      if (elapsed >= 1000 && !this.isWaiting) {
        this.triggerBuffering(data);
      }
      this.lastCheckedTime = data.viewer_timestamp;
    } else {
      this.handleBufferingEnd(data, true);
    }
  }

  shouldResetBuffering(): boolean {
    return (
      !!this.waiter.gripper?.videoDragged ||
      !this.waiter.playheadProgressing ||
      this.adNotYetMoving()
    );
  }

  // Inside a break, the wait before the ad's first frame is the ad starting,
  // not stalling - the same line the content side draws by not arming until
  // the first playing. hls.js swaps the element to the ad without a pause, so
  // the content's playing state carries over and the detector would otherwise
  // call that wait a stall, backdated to the swap. A paused ad, or one whose
  // resume has not produced a frame yet, is held off for the same reason.
  adNotYetMoving(): boolean {
    return (
      this.waiter.adBreakActive === true &&
      this.waiter.adBreakClosing !== true &&
      (!this.waiter.adAssetRendered || this.waiter.adAssetPaused === true)
    );
  }

  // The position stall detection watches. The element's own clock when the
  // integration provides one, because during an HLS interstitial the content
  // playhead stands still while the ad plays and would read as a stall for
  // the whole ad. Falls back to the content playhead otherwise.
  progressPosition(): number {
    const mediaTime = this.waiter.fetchMediaTime?.();

    if (typeof mediaTime === "number" && Number.isFinite(mediaTime)) {
      return mediaTime;
    }

    return this.waiter.data.player_playhead_time;
  }

  isPlayheadStuck(): boolean {
    return this.lastPlayheadTime === this.progressPosition();
  }

  startBuffering(currentTime: number) {
    this.lastCheckedTime = currentTime;
    this.lastPlayheadTime = this.progressPosition();
    this.lastUpdatedTime = currentTime;
  }

  triggerBuffering(data: ViewerData) {
    this.isWaiting = true;
    this.waiter.dispatch("buffering", {
      viewer_timestamp: this.lastUpdatedTime,
    });
  }

  handleBufferingEnd(data: ViewerData | undefined, reset: boolean = false) {
    if (this.isWaiting) {
      this.endBuffering(data);
    } else {
      if (this.lastCheckedTime === null) {
        return;
      }

      if (this.hasSignificantProgress(data)) {
        this.recalibrateBuffering(data);
      }
    }

    if (reset) {
      this.startBuffering(data?.viewer_timestamp ?? 0);
    } else {
      this.clearBufferingState();
    }
  }

  endBuffering(data: ViewerData | undefined, stallPosition?: number) {
    this.isWaiting = false;
    this.waiter.dispatch("buffered", {
      viewer_timestamp: data?.viewer_timestamp,
      ...(typeof stallPosition === "number"
        ? { stall_position: stallPosition }
        : {}),
    });
  }

  hasSignificantProgress(data: ViewerData | undefined): boolean {
    const playheadDifference =
      this.progressPosition() - (this.lastPlayheadTime ?? 0);
    const viewerTimeDifference =
      (data?.viewer_timestamp ?? 0) - (this.lastUpdatedTime ?? 0);
    return (
      playheadDifference > 0 && viewerTimeDifference - playheadDifference > 250
    );
  }

  recalibrateBuffering(data: ViewerData | undefined) {
    const playheadDifference =
      this.progressPosition() - (this.lastPlayheadTime ?? 0);
    const viewerTimeDifference =
      (data?.viewer_timestamp ?? 0) - (this.lastUpdatedTime ?? 0);
    const startedAt = this.lastUpdatedTime ?? 0;
    // Cleared before dispatching: the buffering below restarts the pulse, whose
    // first tick re-enters handleBufferingEnd, which must find nothing to
    // recalibrate or it reports the same stretch again, without end.
    this.lastCheckedTime = null;
    this.waiter.dispatch("buffering", {
      viewer_timestamp: startedAt,
    });
    this.waiter.dispatch("buffered", {
      viewer_timestamp: startedAt + viewerTimeDifference - playheadDifference,
    });
  }

  clearBufferingState() {
    this.lastCheckedTime = null;
    this.lastPlayheadTime = null;
    this.lastUpdatedTime = null;
  }
}

export { BufferMonitor, BufferProcessor };
