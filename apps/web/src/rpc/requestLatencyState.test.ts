import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeRpcRequest,
  subscribeSlowRpcAckRequests,
  trackRpcRequestSent,
  type SlowRpcAckRequest,
} from "./requestLatencyState";

describe("requestLatencyState", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not report orchestration.startFresh as a slow RPC after 15s", () => {
    let slowRequests: ReadonlyArray<SlowRpcAckRequest> = [];
    const unsubscribe = subscribeSlowRpcAckRequests((requests) => {
      slowRequests = requests;
    });
    try {
      trackRpcRequestSent("req-start-fresh", ORCHESTRATION_V2_WS_METHODS.startFresh);
      vi.advanceTimersByTime(20_000);

      expect(slowRequests).toEqual([]);
    } finally {
      acknowledgeRpcRequest("req-start-fresh");
      unsubscribe();
    }
  });

  it("reports tracked orchestration RPCs after 15s and clears them on ack", () => {
    let slowRequests: ReadonlyArray<SlowRpcAckRequest> = [];
    const unsubscribe = subscribeSlowRpcAckRequests((requests) => {
      slowRequests = requests;
    });
    try {
      trackRpcRequestSent("req-dispatch", ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
      vi.advanceTimersByTime(14_999);
      expect(slowRequests).toEqual([]);

      vi.advanceTimersByTime(1);
      expect(slowRequests.map((request) => request.tag)).toEqual([
        ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      ]);

      acknowledgeRpcRequest("req-dispatch");
      expect(slowRequests).toEqual([]);
    } finally {
      acknowledgeRpcRequest("req-dispatch");
      unsubscribe();
    }
  });
});
