import { describe, expect, it } from "vitest";
import {
  canManageRoom,
  closeRoom,
  createRoom,
  editChannel,
  expireRoom,
  fillOrTakeSpot,
  joinQueue,
  leaveRoom,
  passLeader,
  removeUser
} from "../src/state.ts";
import { resolvePreset } from "../src/presets.ts";
import { MAX_QUEUE, type RoomState, type UserRef } from "../src/types.ts";

const u = (id: string, name: string): UserRef => ({ id, name, avatar: null });

function mustOk<T extends { ok: boolean; state?: RoomState }>(res: T): RoomState {
  expect(res.ok).toBe(true);
  if (!res.ok || !res.state) throw new Error("Expected ok outcome");
  return res.state;
}

function makeRoom(now = 1_000_000) {
  const preset = resolvePreset("pd3")!;
  return createRoom({
    roomId: "room1",
    guildId: "g1",
    channelId: "c1",
    mapSlug: preset.slug,
    mapName: preset.name,
    shortName: preset.shortName,
    ch: 7,
    world: "Windia",
    spots: preset.spots,
    creator: u("1", "BabyMilo"),
    now
  });
}

describe("room state machine", () => {
  it("seats creator on spot 1, auto-fills vacant spots when queue is empty, then queues FIFO without cutting line", () => {
    let room = makeRoom(1000);
    expect(room.spots[0]?.occupant?.id).toBe("1");
    expect(room.leaderId).toBe("1");

    for (const [id, name] of [
      ["2", "Aimie"],
      ["3", "Cipro"],
      ["4", "Phynn"]
    ] as const) {
      const r = joinQueue(room, u(id, name), 2000);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.visualChanged).toBe(true);
      room = mustOk(r);
    }

    expect(joinQueue(room, u("2", "Aimie"), 2500).ok).toBe(false);

    const q1 = joinQueue(room, u("5", "Aelle"), 3000);
    expect(q1.ok).toBe(true);
    // Top-5 waitlist entry updates the visual Waitlist Avatar Rail
    if (q1.ok) expect(q1.visualChanged).toBe(true);
    room = mustOk(q1);

    // Queue positions #1..#5 update the visual rail, #6 flips the 5+ overflow indicator, and #7+ skips re-render
    for (let i = 6; i <= 9; i++) {
      room = mustOk(joinQueue(room, u(String(i), `Q${i}`), 3000 + i));
    }
    const q6 = joinQueue(room, u("10", "SixthWaiter"), 3050);
    expect(q6.ok).toBe(true);
    if (q6.ok) expect(q6.visualChanged).toBe(true); // 5 -> 5+ boundary
    room = mustOk(q6);

    const q7 = joinQueue(room, u("11", "DeepWaiter"), 3060);
    expect(q7.ok).toBe(true);
    if (q7.ok) expect(q7.visualChanged).toBe(false); // #7+ skips render
    room = mustOk(q7);

    // Vacate spot 4 while queue is non-empty -> new joiner MUST go to FIFO tail, not cut in front of #1
    room = mustOk(leaveRoom(room, "4", 3100));
    room = mustOk(joinQueue(room, u("12", "Tora"), 3200));
    expect(room.spots[3]?.occupant).toBeNull();
    expect(room.queue[0]?.user.id).toBe("5");
    expect(room.queue[room.queue.length - 1]?.user.id).toBe("12");
  });

  it("enforces waitlist cap of 25", () => {
    let room = makeRoom(1000);
    for (let i = 2; i <= 4; i++) {
      room = mustOk(joinQueue(room, u(String(i), `P${i}`), 1000 + i));
    }
    for (let i = 0; i < MAX_QUEUE; i++) {
      room = mustOk(joinQueue(room, u(`q${i}`, `Q${i}`), 2000 + i));
    }
    expect(joinQueue(room, u("overflow", "Overflow"), 5000).ok).toBe(false);
  });

  it("passes leadership to longest-seated member, then queue #1, then clears leader when room empties", () => {
    let room = makeRoom(1000);
    room = mustOk(fillOrTakeSpot(room, 2, u("3", "Earlier"), false, 2000, "take"));
    room = mustOk(fillOrTakeSpot(room, 1, u("2", "Later"), false, 3000, "take"));

    // Leader leaves -> longest-seated (Earlier) becomes Leader
    room = mustOk(leaveRoom(room, "1", 4000));
    expect(room.leaderId).toBe("3");
    expect(room.queue).toHaveLength(0);

    // Mod removes all remaining seated players -> departed leaders lose management privileges
    room = mustOk(removeUser(room, "3", "mod1", true, 4100));
    expect(room.leaderId).toBe("2");
    room = mustOk(removeUser(room, "2", "mod1", true, 4200));
    expect(room.leaderId).toBeNull();
    expect(canManageRoom(room, "2", false)).toBe(false);
    expect(editChannel(room, 9, "2", false, 4300).ok).toBe(false);
    expect(closeRoom(room, "2", false, 4300).ok).toBe(false);
    expect(canManageRoom(room, "mod1", true)).toBe(true);

    // Next person taking a spot becomes Leader automatically
    room = mustOk(joinQueue(room, u("9", "NewLead"), 4400));
    expect(room.leaderId).toBe("9");
  });

  it("enforces explicit fill vs take intent and allows any waitlisted user to unblock an empty party", () => {
    let room = makeRoom(1000);
    // Stale "fill" click when queue is empty MUST NOT accidentally seat the clicker
    expect(fillOrTakeSpot(room, 1, u("mod1", "Mod"), true, 1100, "fill").ok).toBe(false);
    expect(room.spots[1]?.occupant).toBeNull();

    for (const [id, name] of [
      ["2", "Aimie"],
      ["3", "Cipro"],
      ["4", "Phynn"],
      ["5", "Aelle"],
      ["6", "Tora"]
    ] as const) {
      room = mustOk(joinQueue(room, u(id, name), 1200));
    }
    room = mustOk(leaveRoom(room, "4", 1300));

    // Stale "take" click when queue is non-empty is rejected
    expect(fillOrTakeSpot(room, 3, u("99", "Cutter"), false, 1350, "take").ok).toBe(false);

    // Outsider #2 in queue cannot trigger Fill while others are seated
    expect(fillOrTakeSpot(room, 3, u("6", "Tora"), false, 1400, "fill").ok).toBe(false);

    // Vacate everyone else so party is completely empty -> #1 becomes leader AND #2 can unblock Fill
    room = mustOk(leaveRoom(room, "1", 1500));
    room = mustOk(leaveRoom(room, "2", 1510));
    room = mustOk(leaveRoom(room, "3", 1520));
    expect(room.leaderId).toBe("5");

    const unblocked = fillOrTakeSpot(room, 0, u("6", "Tora"), false, 1600, "fill");
    expect(unblocked.ok).toBe(true);
    if (unblocked.ok) {
      expect(unblocked.promoted?.user.id).toBe("5");
      expect(unblocked.state.spots[0]?.occupant?.id).toBe("5");
      // Stale waitlist removal (scope: "queue") MUST NOT kick newly seated player #5
      expect(removeUser(unblocked.state, "5", "mod1", true, 1650, "queue").ok).toBe(false);
      // Seated removal (scope: "seat") succeeds
      expect(removeUser(unblocked.state, "5", "mod1", true, 1660, "seat").ok).toBe(true);
    }
  });

  it("enforces permissions on remove, passLeader, editChannel, closeRoom, and blocks closed mutations", () => {
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));

    expect(editChannel(room, 9, "2", false, 1200).ok).toBe(false);
    expect(removeUser(room, "1", "2", false, 1200).ok).toBe(false);
    expect(passLeader(room, "2", "2", false, 1200).ok).toBe(false);
    expect(closeRoom(room, "2", false, 1200).ok).toBe(false);

    const chRes = editChannel(room, 12, "999", true, 1300);
    expect(chRes.ok).toBe(true);
    if (chRes.ok) expect(chRes.visualChanged).toBe(false);
    room = mustOk(chRes);
    expect(room.ch).toBe(12);

    room = mustOk(passLeader(room, "2", "1", false, 1400));
    expect(room.leaderId).toBe("2");

    const closed = mustOk(closeRoom(room, "2", false, 1500));
    expect(closed.status).toBe("closed");
    expect(joinQueue(closed, u("3", "Late"), 1600).ok).toBe(false);

    const expired = expireRoom(room, 99_999_999);
    expect(expired.status).toBe("closed");
  });
});
