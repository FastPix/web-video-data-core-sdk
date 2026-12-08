interface Pulse {
  worker?: {
    postMessage: (message: { command: string }) => void;
  };
  playheadProgressing: boolean;
  contentResumePending?: boolean;
  data?: {
    player_is_paused: boolean;
  };
  dispatch: (eventName: string) => void;
}

interface Emitter {
  on: (event: string, listener: () => void) => void;
}

export class PlaybackPulseHandler {
  playheadProgressing: boolean = false;
  pulse: Pulse;
  emitter: Emitter;
  pulseIntervalId: ReturnType<typeof setInterval> | null = null;

  constructor(pulse: Pulse, emitter: Emitter) {
    this.pulse = pulse;
    this.emitter = emitter;
    this.initialize();
  }

  callPulseInterval() {
    if (!this.pulseIntervalId) {
      // The interval is registered before the first synchronous pulseStart.
      // That first pulse can itself dispatch buffering, which lands back here;
      // with the id still unset it re-entered and recursed until the stack
      // overflowed (seen as hundreds of buffering rows after a seek while the
      // pulse was stopped).
      this.pulseIntervalId = setInterval(() => {
        this.pulse.dispatch("pulseStart");
      }, 25);
      this.pulse.dispatch("pulseStart");
    }
  }

  endPulseInterval() {
    this.pulse.playheadProgressing = false;

    if (this.pulseIntervalId) {
      clearInterval(this.pulseIntervalId);
      this.pulse.dispatch("pulseEnd");
      this.pulseIntervalId = null;
    }
  }

  handlePlay = () => {
    // The content resuming after a break. The viewer means it to play, so a
    // stuck playhead from here is a stall, as it is after the content's own
    // playing.
    if (this.pulse.contentResumePending === true) {
      this.pulse.playheadProgressing = true;
    }
    this.callPulseInterval();
  };

  handlePlaying = () => {
    this.pulse.playheadProgressing = true;
    this.callPulseInterval();
  };

  handleSeeked = () => {
    if (this.pulse.data?.player_is_paused) {
      this.endPulseInterval();
    } else {
      this.callPulseInterval();
    }
  };

  handleTimeUpdate = () => {
    if (this.pulseIntervalId) {
      this.pulse.dispatch("pulseStart");
    }
  };

  initialize() {
    this.emitter.on("play", this.handlePlay);
    this.emitter.on("playing", this.handlePlaying);
    this.emitter.on("viewBegin", this.callPulseInterval.bind(this));
    this.emitter.on("buffering", this.callPulseInterval.bind(this));
    this.emitter.on("ended", this.endPulseInterval.bind(this));
    this.emitter.on("pause", this.endPulseInterval.bind(this));
    this.emitter.on("viewCompleted", this.endPulseInterval.bind(this));
    this.emitter.on("error", this.endPulseInterval.bind(this));
    this.emitter.on("seeked", this.handleSeeked.bind(this));
    this.emitter.on("timeupdate", this.handleTimeUpdate.bind(this));
  }
}
