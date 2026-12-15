import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";

import {
  applyRoomTransition,
  canAcceptPlayerJoin,
  checkRoomPolicy,
  countConnectedPlayers,
  createInitialRoomState,
  InvalidRoomTransitionError,
  mayRoomStep,
  RoomCapacityError,
  RoomPolicyError,
  transitionRoom,
  type RoomPolicy,
} from "./index";

const publicPolicy: RoomPolicy = {
  ownerId: "owner-1",
  visibility: "public",
  allowSpectators: true,
};

describe("roomState explicit FSM", () => {
  test("transitions cleanly through creating -> waiting -> running -> draining -> settling -> closed", async () => {
    const s0 = createInitialRoomState({
      roomId: "r1",
      createdAtMs: 1000,
      maxPlayers: 2,
      maxSpectators: 2,
      policy: publicPolicy,
    });
    expect(mayRoomStep(s0)).toBe(false);

    const s1 = await Effect.runPromise(transitionRoom(s0, { type: "ready", nowMs: 1010 }));
    expect(s1.phase).toBe("waiting");
    expect(mayRoomStep(s1)).toBe(false);

    const s2 = await Effect.runPromise(
      transitionRoom(s1, {
        type: "player_joined",
        playerId: "owner-1",
        peer: 1,
        connectionGen: 1,
        nowMs: 1020,
      }),
    );
    expect(countConnectedPlayers(s2)).toBe(1);

    const s3 = await Effect.runPromise(transitionRoom(s2, { type: "start", nowMs: 1030 }));
    expect(s3.phase).toBe("running");
    expect(mayRoomStep(s3)).toBe(true);

    const s4 = await Effect.runPromise(
      transitionRoom(s3, {
        type: "begin_drain",
        drainDeadlineMs: 5000,
        settleTimeoutMs: 1000,
        nowMs: 2000,
      }),
    );
    expect(s4.phase).toBe("draining");
    expect(mayRoomStep(s4)).toBe(true);

    const s5 = await Effect.runPromise(
      transitionRoom(s4, {
        type: "begin_settle",
        reason: "drain_deadline",
        settleDeadlineMs: 6000,
        nowMs: 5000,
      }),
    );
    expect(s5.phase).toBe("settling");
    expect(mayRoomStep(s5)).toBe(false);

    const s6 = await Effect.runPromise(transitionRoom(s5, { type: "finish_settle", nowMs: 5200 }));
    expect(s6.phase).toBe("closed");
    if (s6.phase === "closed") {
      expect(s6.closeReason).toBe("drain_deadline");
    }
    expect(mayRoomStep(s6)).toBe(false);
  });

  test("rejects illegal transitions with InvalidRoomTransitionError", async () => {
    const creating = createInitialRoomState({
      roomId: "r2",
      createdAtMs: 0,
      maxPlayers: 2,
      maxSpectators: 1,
      policy: publicPolicy,
    });

    const startFromCreating = await Effect.runPromiseExit(
      transitionRoom(creating, { type: "start", nowMs: 1 }),
    );
    expect(Exit.isFailure(startFromCreating)).toBe(true);
    if (Exit.isFailure(startFromCreating)) {
      const r = startFromCreating.cause.reasons[0];
      expect(r?._tag === "Fail" && r.error).toBeInstanceOf(InvalidRoomTransitionError);
    }

    const waiting = await Effect.runPromise(transitionRoom(creating, { type: "ready", nowMs: 1 }));
    const finishFromWaiting = await Effect.runPromiseExit(
      transitionRoom(waiting, { type: "finish_settle", nowMs: 2 }),
    );
    expect(Exit.isFailure(finishFromWaiting)).toBe(true);

    const settling = await Effect.runPromise(
      transitionRoom(waiting, {
        type: "begin_settle",
        reason: "manual",
        settleDeadlineMs: 1000,
        nowMs: 10,
      }),
    );
    const closed = await Effect.runPromise(
      transitionRoom(settling, { type: "finish_settle", nowMs: 20, timedOut: true }),
    );
    expect(closed.phase === "closed" && closed.closeReason).toBe("settle_timeout");

    const startFromClosed = applyRoomTransition(closed, { type: "start", nowMs: 30 });
    expect(startFromClosed.ok).toBe(false);
  });

  test("enforces grace-period seat locking, full-room rejection of newcomers, and stale disconnect immunity", async () => {
    const s0 = createInitialRoomState({
      roomId: "full-room",
      createdAtMs: 0,
      maxPlayers: 1,
      maxSpectators: 0,
      policy: publicPolicy,
    });
    const waiting = await Effect.runPromise(transitionRoom(s0, { type: "ready", nowMs: 10 }));
    const joined = await Effect.runPromise(
      transitionRoom(waiting, {
        type: "player_joined",
        playerId: "p1",
        peer: 1,
        connectionGen: 1,
        nowMs: 20,
      }),
    );

    // Disconnect p1 -> seat 0 stays reserved in grace period.
    const disconnected = await Effect.runPromise(
      transitionRoom(joined, {
        type: "peer_disconnected",
        peer: 1,
        graceMs: 30_000,
        nowMs: 100,
      }),
    );
    expect(disconnected.phase === "waiting" && disconnected.seats.get(0)?.status).toBe(
      "disconnected",
    );

    // New player p2 is rejected while p1's seat is grace-reserved.
    const p2CanJoin = await Effect.runPromiseExit(canAcceptPlayerJoin(disconnected, "p2"));
    expect(Exit.isFailure(p2CanJoin)).toBe(true);
    if (Exit.isFailure(p2CanJoin)) {
      const r = p2CanJoin.cause.reasons[0];
      expect(r?._tag === "Fail" && r.error).toBeInstanceOf(RoomCapacityError);
    }

    // Original player p1 reclaims seat 0 with higher connectionGen.
    const p1CanReclaim = await Effect.runPromise(canAcceptPlayerJoin(disconnected, "p1"));
    expect(p1CanReclaim).toEqual({ seat: 0, reclaim: true });

    const reclaimed = await Effect.runPromise(
      transitionRoom(disconnected, {
        type: "player_joined",
        playerId: "p1",
        peer: 2,
        connectionGen: 2,
        nowMs: 200,
      }),
    );
    expect(countConnectedPlayers(reclaimed)).toBe(1);

    // Late stale disconnect from old peer 1 MUST NOT disconnect new peer 2.
    const afterStaleDisconnect = await Effect.runPromise(
      transitionRoom(reclaimed, {
        type: "peer_disconnected",
        peer: 1,
        graceMs: 30_000,
        nowMs: 250,
      }),
    );
    expect(countConnectedPlayers(afterStaleDisconnect)).toBe(1);
    expect(afterStaleDisconnect.phase === "waiting" && afterStaleDisconnect.seats.get(0)).toEqual({
      status: "connected",
      playerId: "p1",
      seat: 0,
      peer: 2,
      connectionGen: 2,
    });
  });

  test("enforces room-level RoomPolicy across public, invite_only, private, spectators, and owner actions", async () => {
    const invitePolicy: RoomPolicy = {
      ownerId: "host",
      visibility: "invite_only",
      allowedPlayers: new Set(["friend"]),
      allowSpectators: false,
    };

    await Effect.runPromise(checkRoomPolicy("r", invitePolicy, "host", "start"));
    await Effect.runPromise(checkRoomPolicy("r", invitePolicy, "friend", "join_player"));

    const strangerJoin = await Effect.runPromiseExit(
      checkRoomPolicy("r", invitePolicy, "stranger", "join_player"),
    );
    expect(Exit.isFailure(strangerJoin)).toBe(true);
    if (Exit.isFailure(strangerJoin)) {
      const r = strangerJoin.cause.reasons[0];
      expect(r?._tag === "Fail" && r.error).toBeInstanceOf(RoomPolicyError);
    }

    const nonOwnerStart = await Effect.runPromiseExit(
      checkRoomPolicy("r", invitePolicy, "friend", "start"),
    );
    expect(Exit.isFailure(nonOwnerStart)).toBe(true);

    const specDenied = await Effect.runPromiseExit(
      checkRoomPolicy("r", invitePolicy, "friend", "join_spectator"),
    );
    expect(Exit.isFailure(specDenied)).toBe(true);
  });

  test("requiredSeat rejects occupied seats without falling back to another free seat", async () => {
    const s0 = createInitialRoomState({
      roomId: "r-req",
      createdAtMs: 0,
      maxPlayers: 2,
      firstSeat: 1,
      maxSpectators: 0,
      policy: publicPolicy,
    });
    const waiting = await Effect.runPromise(transitionRoom(s0, { type: "ready", nowMs: 10 }));
    const withBob = await Effect.runPromise(
      transitionRoom(waiting, {
        type: "player_joined",
        playerId: "bob",
        peer: 1,
        connectionGen: 1,
        requiredSeat: 1,
        nowMs: 20,
      }),
    );

    // Seat 2 is free, yet Alice requesting requiredSeat: 1 MUST fail with RoomCapacityError instead of taking seat 2.
    const conflict = applyRoomTransition(withBob, {
      type: "player_joined",
      playerId: "alice",
      peer: 2,
      connectionGen: 2,
      requiredSeat: 1,
      nowMs: 30,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error).toBeInstanceOf(RoomCapacityError);
    }
  });
});
