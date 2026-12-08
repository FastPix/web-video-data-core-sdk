type Emitter = {
  on: (
    event: string,
    callback: (data: { viewer_timestamp: number }) => void,
  ) => void;
};

type TimerData = {
  view_max_playhead_position?: number;
  player_playhead_time?: number;
  video_source_duration?: number;
  viewer_timestamp?: number;
};

type Timer = {
  data: TimerData;
  fetchPlayheadTime?: () => number | undefined;
};

export class PlayheadPositionHandler {
  timer: Timer;
  emitter: Emitter;

  constructor(timer: Timer, emitter: Emitter) {
    this.timer = timer;
    this.emitter = emitter;
    this.initializeEventListeners();
  }

  initializeEventListeners() {
    this.emitter.on("timeupdate", (data: TimerData) =>
      this.handleCurrentPosition(data),
    );
    this.emitter.on("pulseStart", (data: TimerData) =>
      this.handleCurrentPosition(data),
    );
    this.emitter.on("pulseEnd", (data: TimerData) =>
      this.handleCurrentPosition(data),
    );
  }

  handleMaxPosition() {
    let position = this.timer.data.player_playhead_time!;
    // The last segment's media can run a few frames past the duration the
    // playlist declares, and the element's clock follows the media: QA view
    // 78a74429 reported 100,192 against a 100,083 duration. The furthest point
    // reached cannot be past the end of the video.
    const duration = Number(this.timer.data.video_source_duration);
    if (Number.isFinite(duration) && duration > 0 && position > duration) {
      position = duration;
    }
    this.timer.data.view_max_playhead_position =
      this.timer.data.view_max_playhead_position === undefined
        ? position
        : Math.max(this.timer.data.view_max_playhead_position, position);
  }

  handleCurrentPosition(playheadTimer: { player_playhead_time?: number }) {
    if (playheadTimer?.player_playhead_time !== undefined) {
      this.timer.data.player_playhead_time = playheadTimer.player_playhead_time;
      this.handleMaxPosition();
    } else if (this.timer.fetchPlayheadTime) {
      const playerPlayheadTime = this.timer.fetchPlayheadTime();

      if (playerPlayheadTime !== undefined) {
        this.timer.data.player_playhead_time = playerPlayheadTime;
        this.handleMaxPosition();
      }
    }
  }
}
