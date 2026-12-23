import type { ActionableDataTypes } from "../DataType/index";

import { timestamp } from "../CommonMethods/index";

type EventData = { [key: string]: any };

// How a send ended. "retry" is worth sending again (the network failed or the
// server was briefly unavailable); "drop" never will be (the server refused the
// batch itself - a 400 stays a 400 however often it is resent).
type SendOutcome = "ok" | "retry" | "drop";

const outcomeOf = (status: number): SendOutcome => {
  if (status >= 200 && status < 300) return "ok";
  if (status >= 500 || status === 408) return "retry";
  return "drop";
};

const makeApiCall = async (
  postcall: string | URL,
  logData: string,
  destroyer: boolean,
  done: (outcome: SendOutcome, error?: string) => void,
): Promise<void> => {
  try {
    // A queued beacon survives the page closing. Once the browser accepts it
    // the rows are on their way, and a fetch of the same body would only send
    // them twice.
    if (destroyer && navigator.sendBeacon?.(postcall, logData)) {
      return done("ok");
    }

    const response = await fetch(postcall, {
      method: "POST",
      body: logData,
      headers: {
        "Content-Type": "text/plain",
      },
    });
    const outcome = outcomeOf(response.status);

    return done(
      outcome,
      outcome === "ok" ? undefined : `HTTP ${response.status}`,
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Fetch error";

    return done("retry", errorMessage);
  }
};

export class ConnectionHandler {
  postApiUrl: string;
  eventStack: EventData[];
  checkPostData: boolean;
  callPostTimer: number | null;
  destroyed: boolean;
  chunkTimer?: number;
  actionableData: ActionableDataTypes;

  constructor(api: string, actionableData: any) {
    this.postApiUrl = api;
    this.actionableData = actionableData;
    this.eventStack = [];
    this.checkPostData = false;
    this.callPostTimer = null;
    this.destroyed = false;
  }

  scheduleEvent(data: EventData): void {
    const eventData = { ...data };
    this.eventStack.push(eventData);
    this.destroyed = false;

    if (!this.callPostTimer) {
      this.triggerBeaconDispatch();
    }
  }

  processEventQueue(): void {
    this.emitBeaconQueue();
    this.triggerBeaconDispatch();
  }

  destroy(ondestroy: boolean): void {
    this.destroyed = true;

    if (ondestroy) {
      this.purgeBeaconQueue();
    } else {
      this.processEventQueue();
    }

    if (this.callPostTimer) {
      clearTimeout(this.callPostTimer);
    }
  }

  // Removes and returns the rows at the front of the queue that belong to the
  // same view as the first one, up to max. The ingestion stores a batch under
  // its first row's view id and refuses one that mixes views, so after a
  // videoChange the old view's last rows and the new view's first rows must
  // leave in separate batches.
  takeBatch(max = 200): EventData[] {
    const viewId = this.eventStack[0]?.veid;
    let count = 0;

    while (
      count < this.eventStack.length &&
      count < max &&
      this.eventStack[count]?.veid === viewId
    ) {
      count++;
    }

    return this.eventStack.splice(0, count);
  }

  // The view is ending (viewCompleted, or the page is closing): send everything
  // now, one batch per view, and leave the queue empty. Rows left behind here
  // would lead the next view's first batch and get it refused.
  purgeBeaconQueue(): void {
    while (this.eventStack.length) {
      const batch = this.takeBatch();
      const postData = this.generatePayload(batch);

      // makeApiCall settles every outcome through its callback and never
      // rejects, so the returned promise is deliberately not awaited.
      if (!this.actionableData?.actionableData?.respectDoNotTrack) {
        void makeApiCall(this.postApiUrl, postData, true, () => {});
      }
    }
  }

  emitBeaconQueue(): void {
    if (!this.checkPostData) {
      const stackedEvents = this.takeBatch();
      const payload = this.generatePayload(stackedEvents);
      const preApiCallTime = timestamp.now();
      this.checkPostData = true;

      if (!this.actionableData?.actionableData?.respectDoNotTrack) {
        void makeApiCall(this.postApiUrl, payload, false, (outcome, error) => {
          if (outcome === "retry") {
            this.eventStack = stackedEvents.concat(this.eventStack);
          }

          if (error) {
            const action = outcome === "retry" ? "will retry" : "dropped";
            console.warn(`Error sending beacon (${action}):`, error);
          }
          this.chunkTimer = timestamp.now() - preApiCallTime;
          this.checkPostData = false;
        });
      }
    }
  }

  triggerBeaconDispatch(): void {
    if (this.callPostTimer) {
      clearTimeout(this.callPostTimer);
    }

    if (!this.destroyed) {
      this.callPostTimer = setTimeout(() => {
        if (this.eventStack.length) {
          this.emitBeaconQueue();
        }
        this.triggerBeaconDispatch();
      }, 1e4);
    }
  }

  generatePayload(events: EventData[]): string {
    const chunkDetails: { transmission_timestamp: number; rtt_ms?: number } = {
      transmission_timestamp: Math.round(timestamp.now()),
    };

    if (this.chunkTimer) {
      chunkDetails.rtt_ms = Math.round(this.chunkTimer);
    }

    const stringifyData = (eventsChunk: EventData[]): { payload: string } => {
      const payload = JSON.stringify({
        metadata: chunkDetails,
        events: eventsChunk,
      });

      return { payload };
    };

    const { payload } = stringifyData(events);

    return payload;
  }
}
