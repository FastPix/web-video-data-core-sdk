interface ScalerData {
  player_playhead_time: number;
  player_width: number;
  player_height: number;
  video_source_width: number;
  video_source_height: number;
  view_max_upscale_percentage?: number;
  view_max_downscale_percentage?: number;
  [key: string]: any;
}

interface Scaler {
  data: ScalerData;
  // Set by the ad engine while a break is open; the element is showing the
  // ad, so its dimensions and its playhead are not content samples.
  adBreakActive?: boolean;
  adBreakClosing?: boolean;
}

interface Emitter {
  on: (event: string, callback: Function) => void;
}

interface VideoResolutionState {
  previousPlayheadPosition: number;
  prevPlayerWidth: number;
  prevVideoWidth: number;
  prevPlayerHeight: number;
  prevVideoHeight: number;
  // Wall time the open stretch started at
  prevWallTime: number;
}

export class VideoResolutionHandler {
  state: VideoResolutionState = {
    previousPlayheadPosition: -1,
    prevPlayerWidth: -1,
    prevVideoWidth: -1,
    prevPlayerHeight: -1,
    prevVideoHeight: -1,
    prevWallTime: -1,
  };
  scaler: Scaler;
  emitter: Emitter;

  constructor(scaler: Scaler, emitter: Emitter) {
    this.scaler = scaler;
    this.emitter = emitter;
    this.initialize();
  }

  resetPlayheadPosition(): void {
    this.state.previousPlayheadPosition = -1;
  }

  // The element is in ad mode: an open break outside its trailing window.
  // adbreakstart itself is the one event that closes a content stretch from
  // inside that state, since the flag is already set when it arrives here.
  inAdBreak(): boolean {
    return (
      this.scaler.adBreakActive === true && this.scaler.adBreakClosing !== true
    );
  }

  handleEvent(event: string): void {
    this.emitter.on(event, () => {
      const { state, scaler } = this;
      if (event !== "adbreakstart" && this.inAdBreak()) {
        return this.resetPlayheadPosition();
      }
      if (
        state.previousPlayheadPosition >= 0 &&
        scaler.data.player_playhead_time >= 0 &&
        state.prevPlayerWidth >= 0 &&
        state.prevVideoWidth > 0 &&
        state.prevPlayerHeight >= 0 &&
        state.prevVideoHeight > 0
      ) {
        // Never more content than wall time allows. Chrome moves the clock to
        // a scrub's destination before it raises the scrub's pause, so the
        // pause that closes the stretch already reads the far end of the jump
        // and the whole skipped span would be counted as watched.
        const rate =
          Number(scaler.data.player_playback_rate) > 0
            ? Number(scaler.data.player_playback_rate)
            : 1;
        const wallLimit =
          state.prevWallTime >= 0
            ? (Date.now() - state.prevWallTime) * rate + 250
            : Infinity;
        const scalingDiff = Math.min(
          scaler.data.player_playhead_time - state.previousPlayheadPosition,
          wallLimit,
        );

        if (scalingDiff < 0) {
          return this.resetPlayheadPosition();
        }

        const minValue = Math.min(
          state.prevPlayerWidth / state.prevVideoWidth,
          state.prevPlayerHeight / state.prevVideoHeight,
        );
        const maxScale = Math.max(0, minValue - 1);
        const minScale = Math.max(0, 1 - minValue);

        // A stretch in which no content played is not a sample: a playing
        // followed at once by a seek, or the element's size read mid-layout,
        // used to set a maximum that no watched second ever had.
        if (scalingDiff > 0) {
          scaler.data.view_max_upscale_percentage = Math.max(
            scaler.data.view_max_upscale_percentage ?? 0,
            maxScale,
          );
          scaler.data.view_max_downscale_percentage = Math.max(
            scaler.data.view_max_downscale_percentage ?? 0,
            minScale,
          );
        }
        scaler.data["view_total_content_playback_time"] =
          (scaler.data["view_total_content_playback_time"] ?? 0) + scalingDiff;
        scaler.data["view_total_upscaling"] =
          (scaler.data["view_total_upscaling"] ?? 0) + maxScale * scalingDiff;
        scaler.data["view_total_downscaling"] =
          (scaler.data["view_total_downscaling"] ?? 0) + minScale * scalingDiff;
      }
      this.resetPlayheadPosition();
    });
  }

  setPlayheadPosition(event: string): void {
    this.emitter.on(event, () => {
      const { state, scaler } = this;
      // An ad's playing or a pulse during an ad would open a stretch with the
      // ad's dimensions and a frozen content playhead; its scaling would then
      // be reported as the content's.
      if (this.inAdBreak()) {
        return this.resetPlayheadPosition();
      }
      state.previousPlayheadPosition = scaler.data.player_playhead_time;
      state.prevWallTime = Date.now();
      state.prevPlayerWidth = scaler.data.player_width;
      state.prevPlayerHeight = scaler.data.player_height;
      state.prevVideoWidth = scaler.data.video_source_width;
      state.prevVideoHeight = scaler.data.video_source_height;
    });
  }

  initialize(): void {
    this.emitter.on("configureView", () => this.resetPlayheadPosition());

    // Everything that interrupts content playback closes the open stretch.
    // Without adbreakstart the stretch cut by a midroll was dropped when the
    // content's playing after the break reopened it; without ended and
    // viewCompleted the last stretch of every view was never counted, and a
    // view shorter than the first pulse reported no playback time at all.
    const eventsToHandle = [
      "pause",
      "buffering",
      "seeking",
      "error",
      "pulse",
      "adbreakstart",
      "ended",
      "viewCompleted",
      // A rendition change closes the stretch at the old dimensions and opens
      // one at the new. Without it the dimensions read at playing held until
      // the next pulse, and the pulse only fires after ten quiet seconds, so a
      // view that switched to 1080p four seconds in reported all of its time
      // at the startup rendition's scaling.
      "variantChanged",
      // A stall. Chrome raises waiting and then playing, and the stall
      // detector's own buffering row only follows that playing, so without
      // these the stretch before the stall was overwritten by the reopen.
      "waiting",
      "playing",
    ];
    eventsToHandle.forEach((event) => this.handleEvent(event));

    // buffered reopens: playback moving again after a stall. Without it a stall
    // closed the stretch and nothing counted until the next playing or pulse,
    // which lost up to ten seconds of content after every short stall.
    const eventsToSetPosition = [
      "playing",
      "pulse",
      "variantChanged",
      "buffered",
    ];
    eventsToSetPosition.forEach((event) => this.setPlayheadPosition(event));
  }
}
