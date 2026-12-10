import { metricUpdation, timestamp } from "../CommonMethods/index";

interface SeekData {
  viewer_timestamp: number;
}

interface Dragger {
  data: Record<string, any>;
  adBreakActive?: boolean;
  adBreakClosing?: boolean;
  fetchPlayheadTime?: () => number | undefined;
  fetchSeeking?: () => boolean;
  fetchMediaTime?: () => number | undefined;
  filterData: (event: string) => void;
}

interface Emitter {
  on: (event: string, callback: Function) => void;
}

export class VideoSeekTracker {
  videoDragged: boolean = false;
  // When the open seek started: its first seeking. The viewer has been waiting
  // since then, however many more seekings follow before the seeked.
  seekerElapsedTime: number = -1;
  // The latest seeking of the open seek. Only the merge window moves with it.
  lastSeekingTime: number = -1;
  // Set by ended, cleared by play. hls.js repositions the content after a
  // postroll, which raises a seeking and seeked nobody asked for.
  afterEnded: boolean = false;
  // An ad has put a frame on screen in the open break. Before that nothing is
  // playing in it yet, and a seek is still the viewer's.
  adSeenInBreak: boolean = false;
  // Content playhead as of the last timeupdate outside a break. A seek that
  // opens a break is seen only after hls.js has moved the content to the
  // break, so the playhead at that point is the break's, not the viewer's.
  lastContentPlayhead: number | undefined = undefined;
  // The open break's start closed a seek. The element's seeking that arrives
  // after, before any ad frame, is that same seek reaching the SDK late.
  seekClosedAtBreakStart: boolean = false;
  // A break has closed and the content has not played since. hls.js puts the
  // content back at the resume point in that gap; on a slow network the
  // reload takes longer than the break's trailing window and its seek was
  // counted as the viewer's.
  resumePending: boolean = false;
  // That seek was dropped; its seeked is dropped too.
  engineSeekOpen: boolean = false;
  // Where the open seek is going: the element's position at its latest
  // seeking, read while the element still holds the content.
  seekTarget: number | undefined = undefined;
  // A break cut a seek short: it opened on the way to this position. The
  // player takes the content there after the break, and that is the same seek
  // finishing, not a new one. Held until the content plays past it.
  targetAfterBreak: number | undefined = undefined;
  // The last finished seek's destination and when it finished. A seek can
  // complete a moment before the break it crossed opens.
  lastSeekEnd: { target: number; at: number } | undefined = undefined;
  dragger: Dragger;
  emitter: Emitter;

  constructor(dragger: Dragger, emitter: Emitter) {
    this.dragger = dragger;
    this.emitter = emitter;
    this.initialize();
  }

  // The position the viewer left, while the element has started a seek that
  // has not been reported yet. undefined otherwise, and the live playhead
  // stands.
  positionBeforeSeek(): number | undefined {
    // The player's own seek - putting the content back after a break - is no
    // seek of the viewer's, and the position before it is stale: it is the
    // one the viewer left before the seek the break cut short (QA: rows at
    // 0:23 while the content waited at 0:47).
    // Likewise for anything between a break's end and the content playing
    // again: any seek then is the player's, whether or not its seeking has
    // reached this tracker yet (QA view e54ffa54, 2G: buffering at 0:31 while
    // the content waited at 0:41 after the 0:40 break).
    if (
      this.engineSeekOpen ||
      this.resumePending ||
      this.targetAfterBreak !== undefined ||
      this.videoDragged ||
      this.dragger.adBreakActive === true ||
      this.dragger.fetchSeeking?.() !== true
    ) {
      return undefined;
    }
    return this.lastContentPlayhead;
  }

  initialize(): void {
    this.emitter.on("seeking", (seekdata: SeekData) => {
      this.handleSeeking(seekdata);
    });

    this.emitter.on("seeked", () => {
      this.handleSeeked();
    });

    this.emitter.on("viewCompleted", () => {
      this.handleViewCompleted();
    });

    // A seek that lands on a break never gets its seeked: hls.js moves the
    // element to the ad first. Left open, the next seeking closed it with the
    // whole break counted as seek time. It ends where the break begins, with
    // its seeked row ahead of the adbreakstart row.
    // The seeked carries where the viewer was going, not the break's cue:
    // one seek, one seeking and one seeked, the way Android reports it. The
    // cue is on the ad rows already.
    this.emitter.on("adbreakstart", () => {
      this.adSeenInBreak = false;
      this.engineSeekOpen = false;
      this.seekClosedAtBreakStart = this.videoDragged;
      if (this.videoDragged && this.seekTarget !== undefined) {
        const breakPlayhead = this.dragger.data.player_playhead_time;
        this.targetAfterBreak = this.seekTarget;
        this.dragger.data.player_playhead_time = this.seekTarget;
        this.closeOpenSeekWithRow();
        this.dragger.data.player_playhead_time = breakPlayhead;
        return;
      }
      if (
        !this.videoDragged &&
        this.lastSeekEnd !== undefined &&
        timestamp.now() - this.lastSeekEnd.at <= 2000
      ) {
        this.targetAfterBreak = this.lastSeekEnd.target;
      }
      this.closeOpenSeekWithRow();
    });

    // A seek that opened the break - one past an ad the viewer may not jump -
    // has its seeked hidden with the break's other element events, or never
    // gets one. It ends when the ad reaches the screen at the latest. hls.js
    // selects the ad in the same instant it opens the break, before the
    // seeking arrives here, so adplay cannot be the boundary.
    this.emitter.on("adplaying", () => {
      this.adSeenInBreak = true;
      this.seekClosedAtBreakStart = false;
      this.closeOpenSeekWithRow();
    });

    // Read live from the player on every tick. A seek raises its seeking
    // before the next timeupdate, so this is the position the viewer left.
    // Not while the element is mid-seek: a click moves the clock first, and a
    // timeupdate before the seeking already reads the destination.
    this.emitter.on("timeupdate", () => {
      if (
        this.dragger.adBreakActive !== true &&
        this.dragger.fetchSeeking?.() !== true
      ) {
        this.lastContentPlayhead =
          this.dragger.fetchPlayheadTime?.() ??
          this.dragger.data.player_playhead_time;
        if (
          this.targetAfterBreak !== undefined &&
          this.lastContentPlayhead !== undefined &&
          this.lastContentPlayhead > this.targetAfterBreak + 2000
        ) {
          this.targetAfterBreak = undefined;
        }
      }
    });

    this.emitter.on("adbreakend", () => {
      this.resumePending = true;
    });
    // The content's playing, including the one in the break's trailing window.
    this.emitter.on("playing", () => {
      if (
        this.dragger.adBreakActive !== true ||
        this.dragger.adBreakClosing === true
      ) {
        this.resumePending = false;
      }
    });

    this.emitter.on("ended", () => {
      this.afterEnded = true;
    });
    this.emitter.on("play", () => {
      this.afterEnded = false;
    });
    this.emitter.on("configureView", () => {
      this.videoDragged = false;
      this.seekerElapsedTime = -1;
      this.lastSeekingTime = -1;
      this.afterEnded = false;
      this.adSeenInBreak = false;
      this.seekClosedAtBreakStart = false;
      this.lastContentPlayhead = undefined;
      this.resumePending = false;
      this.engineSeekOpen = false;
      this.seekTarget = undefined;
      this.targetAfterBreak = undefined;
      this.lastSeekEnd = undefined;
    });
  }

  // The content put back where the break left it: after a break, before the
  // content plays, and less than a second from the position before the break.
  // QA's: 39.96 s to 40.00 s, 6.5 s after a break at 40 s closed.
  isResumeSeek(): boolean {
    const target = this.dragger.fetchPlayheadTime?.();
    if (typeof target !== "number") {
      return false;
    }
    // The content taken to where the viewer was seeking when a break cut in.
    if (
      this.targetAfterBreak !== undefined &&
      Math.abs(target - this.targetAfterBreak) < 1000
    ) {
      return true;
    }
    if (!this.resumePending || this.lastContentPlayhead === undefined) {
      return false;
    }
    return Math.abs(target - this.lastContentPlayhead) < 1000;
  }

  // The open seek's destination, for the rows raised while it loads. The
  // player's own clock can still read the old position then.
  positionDuringSeek(): number | undefined {
    if (!this.videoDragged || this.dragger.adBreakActive === true) {
      return undefined;
    }
    return this.seekTarget;
  }

  // Where the content is headed after a break that cut a seek short, until
  // it gets there. The player resumes at the break's cue first; Android
  // reports the rows after the break at the viewer's target, and so does this.
  // undefined while the ad holds the element, and once the content arrived.
  positionAfterBreak(): number | undefined {
    if (
      this.targetAfterBreak === undefined ||
      (this.dragger.adBreakActive === true &&
        this.dragger.adBreakClosing !== true)
    ) {
      return undefined;
    }
    const position = this.dragger.fetchPlayheadTime?.();
    if (
      typeof position !== "number" ||
      position >= this.targetAfterBreak - 1000
    ) {
      return undefined;
    }
    return this.targetAfterBreak;
  }

  // The element's own position while it holds the content: a seek's
  // destination. undefined inside a break, where the element is the ad's.
  readSeekTarget(): number | undefined {
    if (this.dragger.adBreakActive === true) {
      return undefined;
    }
    const position =
      this.dragger.fetchMediaTime?.() ?? this.dragger.fetchPlayheadTime?.();
    return typeof position === "number" ? position : undefined;
  }

  // Whether a seeked ends a seek the player made itself. Read once per seeked.
  takeEngineSeeked(): boolean {
    const open = this.engineSeekOpen;
    this.engineSeekOpen = false;
    return open;
  }

  closeOpenSeekWithRow(): void {
    if (this.videoDragged) {
      this.seeker();
      this.dragger.filterData("seeked");
    }
  }

  // Seeks the player makes itself inside a break: scrubbing an ad's own bar,
  // and putting the content back at the resume point as the break closes.
  // Before the break's first ad frame there is neither. hls.js opens a
  // break the moment a seek crosses an ad the viewer may not jump, before the
  // seeking reaches this tracker, and that seek is the viewer's.
  isPlayerSeekInBreak(): boolean {
    return (
      this.dragger.adBreakActive === true &&
      (this.dragger.adBreakClosing === true || this.adSeenInBreak)
    );
  }

  handleSeeking(seekdata: SeekData): void {
    // When a break ends hls.js seeks the element back to the resume point.
    // That is the player repositioning itself, not the viewer scrubbing, so it
    // must not land in view_seek_count or fire a seeking beacon.
    // The same for the player putting the content back in place after the
    // last break: playback is over, the viewer did not seek.
    if (this.isPlayerSeekInBreak() || this.afterEnded) {
      // The player moving the content as a break closes. Its seeked can land
      // after the break's trailing window when the new position is slow to
      // load, and then went out as a second seeked with no seeking.
      if (this.dragger.adBreakClosing === true) {
        this.engineSeekOpen = true;
      }
      return;
    }
    if (!this.videoDragged && this.isResumeSeek()) {
      this.engineSeekOpen = true;
      return;
    }
    if (this.dragger.adBreakActive === true && this.seekClosedAtBreakStart) {
      this.seekClosedAtBreakStart = false;
      return;
    }

    if (
      this.videoDragged &&
      seekdata.viewer_timestamp - this.lastSeekingTime <= 2000
    ) {
      // Still the same seek: Chrome raises a seeking for every position a
      // drag passes through, and only one seeked for the last. The start
      // stays where the viewer first moved the playhead.
      Object.assign(this.dragger.data, seekdata);
      this.lastSeekingTime = seekdata.viewer_timestamp;
      this.seekTarget = this.readSeekTarget() ?? this.seekTarget;
      return;
    }

    // A seek whose seeked never came ends at its last seeking, not at this
    // one; the quiet time in between was playback, not seeking.
    if (this.videoDragged) {
      this.seeker(this.lastSeekingTime);
    }

    Object.assign(this.dragger.data, seekdata);
    this.engineSeekOpen = false;
    this.targetAfterBreak = undefined;
    this.seekTarget = this.readSeekTarget();
    this.videoDragged = true;
    this.seekerElapsedTime = seekdata.viewer_timestamp;
    this.lastSeekingTime = seekdata.viewer_timestamp;
    metricUpdation(this.dragger.data, "view_seek_count", 1);

    // The row reports where the viewer left from: the live position at the
    // last tick before the seek. The stored playhead can be older than that,
    // and once a break has opened it is the break's position.
    const currentPlayhead = this.dragger.data.player_playhead_time;
    if (this.lastContentPlayhead !== undefined) {
      this.dragger.data.player_playhead_time = this.lastContentPlayhead;
    }
    this.dragger.filterData("seeking");

    if (this.dragger.adBreakActive !== true) {
      return;
    }

    // Seen only after hls.js opened the break for it, which is the case when
    // the element's own seeking is the first the SDK hears of the seek. It is
    // over as it is seen; what follows is ad loading, not seek time.
    this.dragger.data.player_playhead_time = currentPlayhead;
    this.closeOpenSeekWithRow();
  }

  handleSeeked(): void {
    // Inside a break the element's seeked raises no row of its own, so a seek
    // the viewer made there writes its seeked here
    if (
      this.videoDragged &&
      this.dragger.adBreakActive === true &&
      this.dragger.adBreakClosing !== true
    ) {
      this.closeOpenSeekWithRow();
      return;
    }
    this.seeker();
  }

  handleViewCompleted(): void {
    if (this.videoDragged) {
      this.seeker();
      this.dragger.filterData("seeked");
    }
    this.videoDragged = false;
    this.seekerElapsedTime = -1;
  }

  seeker(endTime?: number): void {
    // seekerElapsedTime is -1 until handleSeeking starts a seek. A seeked with
    // no matching seeking - which every ad break resume produces, since
    // handleSeeking ignores those - would otherwise subtract -1 from a clock
    // reading and add a whole epoch timestamp to the duration.
    if (this.seekerElapsedTime < 0) {
      return;
    }

    const seekerTime: number = timestamp.now();
    const last: number = Math.max(
      0,
      (endTime ?? this.dragger.data.viewer_timestamp ?? seekerTime) -
        this.seekerElapsedTime,
    );

    metricUpdation(this.dragger.data, "view_seek_duration", last);
    this.dragger.data.view_max_seek_time = Math.max(
      this.dragger.data.view_max_seek_time ?? 0,
      last,
    );
    if (this.seekTarget !== undefined) {
      this.lastSeekEnd = { target: this.seekTarget, at: seekerTime };
      // Where the viewer is now. Until the content plays again no timeupdate
      // updates it, and the next seek's seeking row showed the position
      // before this seek (QA: 0:21 after a seek to 0:43 that stalled).
      this.lastContentPlayhead = this.seekTarget;
    }
    this.videoDragged = false;
    this.seekerElapsedTime = -1;
    this.lastSeekingTime = -1;
  }
}
