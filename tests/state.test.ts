import { describe, expect, it } from "vitest";
import {
  addGuestPlayer,
  adoptGuestSeat,
  cancelLeaderClaim,
  canManageRoom,
  claimLeader,
  claimSpot,
  closeRoom,
  createRoom,
  editChannel,
  editSpots,
  expirePendingLeaderClaim,
  expirePendingOffers,
  expireRoom,
  formatTrainDuration,
  isLeaderPlayer,
  isRoomLeader,
  moveToQueue,
  refreshUserInRoom,
  reorderQueue,
  stepDownLeader,
  joinQueue,
  leaveRoom,
  offerSpot,
  passLeader,
  removeUser,
  reopenRoom,
  requestCover,
  seatOrMoveUser,
  serializeRoomForWeb,
  setSpotEta,
  updateQueuePreference
} from "../src/state.ts";
import { resolvePreset } from "../src/presets.ts";
import {
  COVER_REQUEST_COOLDOWN_MS,
  LEADER_CLAIM_COOLDOWN_MS,
  LEADER_CLAIM_TTL_MS,
  MAX_QUEUE,
  MAX_RECENT_PLAYERS,
  MAX_SPOT_HISTORY,
  OFFER_TTL_MS,
  type PresetSpot,   type RoomState,
  type UserRef
} from "../src/types.ts";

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

function seatCreator(room: RoomState, now = room.createdAt): RoomState {
  if (!room.leader) throw new Error("Expected creator leader");
  const queued = mustOk(joinQueue(room, room.leader, now));
  return mustOk(seatOrMoveUser(queued, room.leader.id, 0, room.leader.id, false, now));
}

describe("room state machine (leader-only + 5m soft claim)", () => {
  it("starts creator as Party Leader with all spots open, always queues regular players FIFO, and respects #6/#7 visual boundary", () => {
    let room = makeRoom(1000);
    expect(room.spots).toHaveLength(5); // PD3 has 5 spots (Top, Mid-Right, Lower, Bot-Left, Bot-Right)
    expect(room.spots.every((s) => s.occupant === null && s.seatedAt === null && s.spotSeatedAt === null)).toBe(true);
    expect(room.leaderId).toBe("1");
    expect(room.leader?.id).toBe("1");
    expect(room.leaderName).toBe("BabyMilo");
    expect(room.recentPlayers?.map((p) => p.id)).toEqual(["1"]);

    // Regular players ALWAYS enter waitlist even when spots 2..5 are open
    for (let i = 2; i <= 6; i++) {
      const r = joinQueue(room, u(String(i), `Waiter${i}`), 2000 + i);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.visualChanged).toBe(true); // #1..#5 visible in waitlist rail
      room = mustOk(r);
    }
    expect(room.spots[1]?.occupant).toBeNull();
    expect(room.queue).toHaveLength(5);

    // Duplicate join blocked
    expect(joinQueue(room, u("2", "Waiter2"), 2500).ok).toBe(false);

    // The dock shows an exact "+N" overflow count, so #6 and beyond re-render
    const q6 = joinQueue(room, u("7", "SixthWaiter"), 3050);
    expect(q6.ok).toBe(true);
    if (q6.ok) expect(q6.visualChanged).toBe(true);
    room = mustOk(q6);

    const q7 = joinQueue(room, u("8", "DeepWaiter"), 3060);
    expect(q7.ok).toBe(true);
    if (q7.ok) expect(q7.visualChanged).toBe(true);
    room = mustOk(q7);
  });

  it("enforces waitlist cap of 25", () => {
    let room = makeRoom(1000);
    for (let i = 0; i < MAX_QUEUE; i++) {
      room = mustOk(joinQueue(room, u(`q${i}`, `Q${i}`), 2000 + i));
    }
    expect(joinQueue(room, u("overflow", "Overflow"), 5000).ok).toBe(false);
  });

  it("enforces Leader-only offers, 5-min soft claim, outsider rejection, pass via leave, and auto-expiry", () => {
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    room = mustOk(joinQueue(room, u("3", "Cipro"), 1200));

    // Non-leader cannot offer spots
    expect(offerSpot(room, 1, "2", false, 1300).ok).toBe(false);
    expect(offerSpot(room, 1, "3", false, 1300).ok).toBe(false);

    // Leader offers Spot 2 to Waitlist #1 (Aimie) -> enters 5m pendingOffer
    const offerRes = offerSpot(room, 1, "1", false, 2000);
    expect(offerRes.ok).toBe(true);
    if (!offerRes.ok) throw new Error("expected offer");
    expect(offerRes.promoted?.user.id).toBe("2");
    expect(offerRes.promoted?.offerExpiresAt).toBe(2000 + OFFER_TTL_MS);
    room = offerRes.state;
    expect(room.spots[1]?.occupant).toBeNull();
    expect(room.spots[1]?.pendingOffer?.user.id).toBe("2");
    expect(room.queue.map((q) => q.user.id)).toEqual(["3"]);

    // Outsider cannot claim Aimie's offer
    expect(claimSpot(room, 1, u("3", "Cipro"), false, 2100).ok).toBe(false);
    // Aimie cannot re-join queue while holding an active offer
    expect(joinQueue(room, u("2", "Aimie"), 2150).ok).toBe(false);

    // Aimie claims Spot 2 within 5 minutes -> seated!
    room = mustOk(claimSpot(room, 1, u("2", "Aimie"), false, 2200));
    expect(room.spots[1]?.pendingOffer).toBeNull();
    expect(room.spots[1]?.occupant?.id).toBe("2");

    // Leader offers Spot 3 to Cipro, then Cipro does not claim before 5m -> expires automatically
    room = mustOk(offerSpot(room, 2, "1", false, 3000));
    expect(room.spots[2]?.pendingOffer?.user.id).toBe("3");
    expect(expirePendingOffers(room, 3000 + OFFER_TTL_MS - 1)).toBeNull();
    const expired = expirePendingOffers(room, 3000 + OFFER_TTL_MS);
    expect(expired).not.toBeNull();
    expect(expired!.spots[2]?.pendingOffer).toBeNull();
    expect(expired!.spots[2]?.occupant).toBeNull();

    // Leader offers Spot 3 to a new waiter -> waiter passes via leaveRoom
    room = mustOk(joinQueue(expired!, u("4", "Phynn"), 4000));
    room = mustOk(offerSpot(room, 2, "1", false, 4100));
    room = mustOk(leaveRoom(room, "4", 4200));
    expect(room.spots[2]?.pendingOffer).toBeNull();
  });

  it("supports Leader direct move/swap/force-seat and passes leadership cleanly on departure", () => {
    let room = seatCreator(makeRoom(1000), 1000);
    room = mustOk(joinQueue(room, u("2", "Earlier"), 1100));
    room = mustOk(joinQueue(room, u("3", "Later"), 1200));

    // Non-leader cannot move/assign
    expect(seatOrMoveUser(room, "2", 2, "2", false, 1300).ok).toBe(false);

    // Leader force-seats Earlier on Spot 3 (t=2000) and Later on Spot 2 (t=3000)
    room = mustOk(seatOrMoveUser(room, "2", 2, "1", false, 2000));
    room = mustOk(seatOrMoveUser(room, "3", 1, "1", false, 3000));
    expect(room.spots[2]?.occupant?.id).toBe("2");
    expect(room.spots[1]?.occupant?.id).toBe("3");

    // Leader swaps Spot 3 (Earlier) and Spot 2 (Later) — seatedAt timestamps preserved!
    room = mustOk(seatOrMoveUser(room, "2", 1, "1", false, 3500));
    expect(room.spots[1]?.occupant?.id).toBe("2");
    expect(room.spots[1]?.seatedAt).toBe(2000);
    expect(room.spots[2]?.occupant?.id).toBe("3");
    expect(room.spots[2]?.seatedAt).toBe(3000);

    // Leader moves Earlier to empty Spot 4
    room = mustOk(seatOrMoveUser(room, "2", 3, "1", false, 3600));
    expect(room.spots[1]?.occupant).toBeNull();
    expect(room.spots[3]?.occupant?.id).toBe("2");

    // Leadership is independent of seats and the queue
    room = mustOk(leaveRoom(room, "1", 4000));
    expect(room.leaderId).toBe("1");
    room = mustOk(removeUser(room, "2", "1", false, 4100));
    expect(room.leaderId).toBe("1");
    expect(canManageRoom(room, "3", false)).toBe(false);
  });

  it("enforces permissions on remove, passLeader, editChannel, closeRoom, and blocks closed mutations", () => {
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    room = mustOk(seatOrMoveUser(room, "2", 1, "1", false, 1150));

    expect(editChannel(room, 9, "2", false, 1200).ok).toBe(false);
    expect(removeUser(room, "1", "2", false, 1200).ok).toBe(false);
    expect(passLeader(room, "2", "2", false, 1200).ok).toBe(false);
    expect(closeRoom(room, "2", false, 1200).ok).toBe(false);

    // Stale waitlist removal (scope: "queue") MUST NOT kick newly seated player
    expect(removeUser(room, "2", "1", false, 1250, "queue").ok).toBe(false);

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

  it("edits spot labels and pin coordinates live without losing occupants and blocks unsafe shrinking", () => {
    let room = seatCreator(makeRoom(1000), 1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    room = mustOk(seatOrMoveUser(room, "2", 4, "1", false, 1200)); // Spot 5 occupied!

    // Non-leader rejected
    expect(
      editSpots(room, [{ label: "Top", x: 0.5, y: 0.2 }], "2", false, 1300).ok
    ).toBe(false);

    // Shrinking to 4 spots while Spot 5 is occupied MUST be rejected
    expect(
      editSpots(
        room,
        [
          { label: "Top", x: 0.4, y: 0.2 },
          { label: "Mid", x: 0.7, y: 0.45 },
          { label: "Low", x: 0.5, y: 0.7 },
          { label: "Bot", x: 0.5, y: 0.9 }
        ],
        "1",
        false,
        1350
      ).ok
    ).toBe(false);

    // Editing all 5 spots updates labels/coords while preserving both occupants
    const edited = editSpots(
      room,
      [
        { label: "Top-L", x: 0.3, y: 0.2 },
        { label: "Mid-R", x: 0.78, y: 0.4 },
        { label: "Lower", x: 0.55, y: 0.68 },
        { label: "Bot-L", x: 0.25, y: 0.9 },
        { label: "Bot-R", x: 0.75, y: 0.9 }
      ],
      "1",
      false,
      1400
    );
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.visualChanged).toBe(true);
      expect(edited.state.spots[0]?.occupant?.id).toBe("1");
      expect(edited.state.spots[4]?.occupant?.id).toBe("2");
      expect(edited.state.spots[4]?.label).toBe("Bot-R");
      expect(edited.state.spots[4]?.x).toBe(0.75);
      expect(edited.state.spots[4]?.y).toBe(0.9);
    }
  });

  it("supports in-game guest players (direct seat, waitlist, instant bump, never Discord leader)", () => {
    let room = seatCreator(makeRoom(1000), 1000);
    const guest1: UserRef = {
      id: "guest_asianeu",
      name: "Asianeu",
      avatar: null,
      ign: "Asianeu",
      maplePhotoUrl: "https://classicrank.com/photos/10171.png"
    };
    const guest2: UserRef = {
      id: "guest_randy",
      name: "Randy",
      avatar: null,
      ign: "Randy"
    };

    // Non-leader cannot add guest
    expect(addGuestPlayer(room, guest1, 1, "999", false, 1100).ok).toBe(false);

    // Leader seats guest1 directly on Spot 2 and queues guest2 in Waitlist
    room = mustOk(addGuestPlayer(room, guest1, 1, "1", false, 1200));
    expect(room.spots[1]?.occupant?.id).toBe("guest_asianeu");
    room = mustOk(addGuestPlayer(room, guest2, null, "1", false, 1300));
    expect(room.queue[0]?.user.id).toBe("guest_randy");

    // Duplicate IGN blocked (case-insensitive)
    expect(addGuestPlayer(room, { ...guest1, id: "guest_asianeu" }, 2, "1", false, 1350).ok).toBe(false);

    // Offering Spot 3 to waitlisted guest2 seats immediately (no 5m Discord claim or ping)
    const offeredGuest = offerSpot(room, 2, "1", false, 1400);
    expect(offeredGuest.ok).toBe(true);
    if (offeredGuest.ok) {
      expect(offeredGuest.promoted).toBeUndefined();
      expect(offeredGuest.state.spots[2]?.occupant?.id).toBe("guest_randy");
      expect(offeredGuest.state.spots[2]?.pendingOffer).toBeNull();
      room = offeredGuest.state;
    }

    // A guest's Leadership is held under their IGN, never the guest ID
    expect(mustOk(passLeader(room, "guest_asianeu", "1", false, 1500)).leaderId).toBe("ign_asianeu");
    // Also add a guest to the front of the waitlist before Leader leaves
    room = mustOk(
      addGuestPlayer(
        room,
        { id: "guest_queued", name: "QueuedGuest", avatar: null, ign: "QueuedGuest" },
        null,
        "1",
        false,
        1550
      )
    );
    room = mustOk(leaveRoom(room, "1", 1600));
    expect(room.leaderId).toBe("1");
    room = mustOk(stepDownLeader(room, "1", false, 1650));
    // Joining a leaderless room that only has guests (seated AND first in queue) restores leadership & full manage/close permissions
    room = mustOk(joinQueue(room, u("1", "Lead"), 1700));
    expect(room.leaderId).toBe("1");
    expect(canManageRoom(room, "1", false)).toBe(true);
    const closed = closeRoom(room, "1", false, 1800);
    expect(closed.ok).toBe(true);
  });

  it("allows Discord Admins/Mods to claim Party Leader immediately and starts a timed request for non-admins", () => {
    let room = makeRoom(1000);
    const nonMod = claimLeader(room, { id: "2", name: "Player2", ign: "Zemii", avatar: null }, false, 1100);
    expect(nonMod.ok).toBe(true);
    if (nonMod.ok) {
      expect(nonMod.state.leaderId).toBe("1");
      expect(nonMod.state.pendingLeaderClaim?.requester.id).toBe("2");
    }

    const claimed = claimLeader(room, { id: "99", name: "AdminNick", ign: "AdminIGN", avatar: null }, true, 1200);
    expect(claimed.ok).toBe(true);
    if (claimed.ok) {
      expect(claimed.state.leaderId).toBe("99");
      expect(claimed.state.leaderName).toBe("AdminIGN");
      expect(claimed.visualChanged).toBe(true);
      // Claiming again as the same leader is a clean no-op error
      expect(
        claimLeader(claimed.state, { id: "99", name: "AdminNick", ign: "AdminIGN", avatar: null }, true, 1300).ok
      ).toBe(false);
    }
  });

  it("supports per-spot queue preferences, updates without losing FIFO rank, and matches Offer #1 by spot", () => {
    let room = makeRoom(1000);
    // Spot 0 occupied by BabyMilo (Leader); Spots 1..4 open.
    // u2 wants ONLY Spot 3 (Bot-Left); u3 wants Spots 1 or 2; u4 wants Any.
    room = mustOk(joinQueue(room, u("2", "BotOnly"), 1100, [3]));
    room = mustOk(joinQueue(room, u("3", "MidOrLow"), 1200, [1, 2]));
    room = mustOk(joinQueue(room, u("4", "Flex"), 1300));

    expect(room.queue[0]?.preferredSpots).toEqual([3]);
    expect(room.queue[1]?.preferredSpots).toEqual([1, 2]);
    expect(room.queue[2]?.preferredSpots).toBeUndefined();

    // Offering Spot 1 skips BotOnly (#1) and offers MidOrLow (#2)!
    const offerSpot1 = offerSpot(room, 1, "1", false, 1400);
    expect(offerSpot1.ok).toBe(true);
    if (offerSpot1.ok) {
      expect(offerSpot1.promoted?.user.id).toBe("3");
      room = offerSpot1.state;
    }

    // Now queue is [BotOnly (wants [3]), Flex (Any)].
    // Update BotOnly's preference to [2, 3] without losing #1 rank!
    room = mustOk(updateQueuePreference(room, "2", [2, 3], 1500));
    expect(room.queue[0]?.user.id).toBe("2");
    expect(room.queue[0]?.preferredSpots).toEqual([2, 3]);

    // Offering Spot 2 now matches BotOnly (#1) first!
    const offerSpot2 = offerSpot(room, 2, "1", false, 1600);
    expect(offerSpot2.ok).toBe(true);
    if (offerSpot2.ok) {
      expect(offerSpot2.promoted?.user.id).toBe("2");
      room = offerSpot2.state;
    }

    // If ONLY a waiter wanting Spot 3 remains, offering Spot 4 gives a clear mismatch error
    room = mustOk(leaveRoom(room, "4", 1650));
    room = mustOk(joinQueue(room, u("5", "OnlyBotL"), 1700, [3]));
    const mismatch = offerSpot(room, 4, "1", false, 1800);
    expect(mismatch.ok).toBe(false);
    // Leader can still manually override by specifying targetUserId
    const override = offerSpot(room, 4, "1", false, 1850, "5");
    expect(override.ok).toBe(true);
  });

  it("lets a verified player adopt their matching in-game guest seat so leadership can be passed to them", () => {
    const preset = resolvePreset("rotting2")!;
    let room = createRoom({
      roomId: "adopt1",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 7,
      world: "Windia",
      spots: preset.spots,
      creator: { id: "web_lead", name: "RaskinRobbi", ign: "RaskinRobbi", avatar: null, verified: true },
      now: 1000
    });

    // Leader adds BoboPotato as an in-game guest in Spot 1
    room = mustOk(
      addGuestPlayer(
        room,
        { id: "guest_bobopotato", name: "BoboPotato", ign: "BoboPotato", avatar: null },
        1,
        "web_lead",
        false,
        1100
      )
    );
    expect(room.spots[1]?.occupant?.id).toBe("guest_bobopotato");
    expect(mustOk(passLeader(room, "guest_bobopotato", "web_lead", false, 1150)).leaderId).toBe("ign_bobopotato");

    // Unverified user CANNOT adopt the guest seat
    const unverifiedTry = adoptGuestSeat(
      room,
      { id: "web_impostor", name: "BoboPotato", ign: "BoboPotato", avatar: null, verified: false },
      1200
    );
    expect(unverifiedTry).toBeNull();

    // Verified BoboPotato adopts their guest seat in place, preserving seatedAt!
    const adopted = adoptGuestSeat(
      room,
      { id: "web_bobo", name: "BoboPotato", ign: "BoboPotato", avatar: null, verified: true, verifiedWorld: "Windia" },
      1300
    );
    expect(adopted?.ok).toBe(true);
    room = adopted!.state;
    expect(room.spots[1]?.occupant?.id).toBe("web_bobo");
    expect(room.spots[1]?.occupant?.verified).toBe(true);
    expect(room.spots[1]?.seatedAt).toBe(1100);

    // Passing now targets BoboPotato's real ID
    const passed = passLeader(room, "web_bobo", "web_lead", false, 1400);
    expect(passed.ok).toBe(true);
    if (passed.ok) {
      expect(passed.state.leaderId).toBe("web_bobo");
      expect(canManageRoom(passed.state, "web_bobo", false)).toBe(true);
    }
  });
});

describe("spot notes", () => {
  const edit = (room: RoomState, spots: PresetSpot[]) => editSpots(room, spots, "1", false, 2000);
  const pins = (room: RoomState): PresetSpot[] =>
    room.spots.map((s) => ({ label: s.label, x: s.x, y: s.y }));

  it("sanitizes notes on create to a single line of at most 60 chars or null", () => {
    const base = makeRoom();
    const room = createRoom({
      roomId: "r",
      guildId: "g",
      channelId: "c",
      mapSlug: "custom",
      mapName: "Custom",
      shortName: "C",
      ch: 1,
      world: "Windia",
      spots: [
        { ...pins(base)[0]!, note: "  Rec.\n\tLv\u0007 55+  " },
        { ...pins(base)[1]!, note: "x".repeat(80) },
        { ...pins(base)[2]!, note: "   " },
        pins(base)[3]!
      ],
      creator: u("1", "Lead"),
      now: 1000
    });
    expect(room.spots.map((s) => s.note)).toEqual(["Rec. Lv 55+", "x".repeat(60), null, null]);
  });

  it("edits, preserves when omitted, and clears notes without a re-render", () => {
    const room = makeRoom();
    const set = edit(room, pins(room).map((s, i) => (i === 0 ? { ...s, note: "Cleric\r\npreferred" } : s)));
    expect(set.ok && set.visualChanged).toBe(false);
    const noted = mustOk(set);
    expect(noted.spots[0]?.note).toBe("Cleric preferred");
    expect(noted.revision).toBe(room.revision + 1);
    expect(noted.visualRevision).toBe(room.visualRevision);
    expect(serializeRoomForWeb(noted).spots.map((s) => s.note)).toEqual(["Cleric preferred", null, null, null, null]);

    const moved = edit(noted, pins(noted).map((s, i) => (i === 0 ? { ...s, x: 0.5 } : s)));
    expect(moved.ok && moved.visualChanged).toBe(true);
    expect(mustOk(moved).spots[0]?.note).toBe("Cleric preferred");

    for (const blank of ["", null]) {
      const cleared = mustOk(edit(noted, pins(noted).map((s) => ({ ...s, note: blank }))));
      expect(cleared.spots[0]?.note).toBeNull();
    }
  });
});

describe("independent Leader role", () => {
  it("keeps the Leader off platforms and queue until they step down", () => {
    let room = seatCreator(makeRoom(1000), 1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    const left = leaveRoom(room, "1", 1200);
    room = mustOk(left);
    if (left.ok) expect(left.reply).toContain("still Party Leader");
    expect(room.leaderId).toBe("1");
    expect(room.leader).toMatchObject({ id: "1", name: "BabyMilo" });
    expect(canManageRoom(room, "1", false)).toBe(true);
    expect(mustOk(editChannel(room, 9, "1", false, 1300)).ch).toBe(9);
    expect(closeRoom(room, "1", false, 1300).ok).toBe(true);
    // Seating someone else does not take the role
    expect(mustOk(seatOrMoveUser(room, "2", 1, "1", false, 1350)).leaderId).toBe("1");
    expect(mustOk(joinQueue(room, u("1", "BabyMilo"), 1360)).leaderId).toBe("1");

    expect(stepDownLeader(room, "2", false, 1400).ok).toBe(false);
    // No one is seated, so a queued player may only request it
    expect(mustOk(claimLeader(room, u("2", "Aimie"), false, 1400)).leaderId).toBe("1");
    room = mustOk(stepDownLeader(room, "1", false, 1500));
    expect(room.leaderId).toBeNull();
    expect(room.leader).toBeNull();
    expect(canManageRoom(room, "1", false)).toBe(false);
    // Anyone with a linked IGN (even without queueing first) can claim vacant leadership
    const outsiderClaim = mustOk(claimLeader(room, u("77", "Outsider"), false, 1600));
    expect(outsiderClaim.leader?.id).toBe("77");
    room = mustOk(claimLeader(room, u("2", "Aimie"), false, 1700));
    expect(room.leader?.id).toBe("2");
  });

  it("matches a verified IGN across devices only when both sides are proven in this world", () => {
    const proven = { ign: "Alpha", verified: true, verifiedWorld: "Windia" as const };
    let room = makeRoom(1000);
    room = mustOk(passLeader(mustOk(joinQueue(room, { ...u("2", "A"), ...proven }, 1100)), "2", "1", false, 1200));
    room = mustOk(leaveRoom(room, "2", 1300));
    expect(isRoomLeader(room, { id: "x", ...proven, ign: "ALPHA" })).toBe(true);
    expect(isRoomLeader(room, { id: "x", ign: "Alpha" })).toBe(false);
    expect(isRoomLeader(room, { id: "x", ign: "Alpha", verified: true })).toBe(false);
    expect(isRoomLeader(room, { id: "x", ...proven, verifiedWorld: "Zenith" })).toBe(false);
    const web = serializeRoomForWeb(room);
    expect(web.leader?.id).toBe(web.leaderId);
    expect(web.leader?.id).not.toBe("2");
    expect(web.leader).not.toHaveProperty("verifiedWorld");
  });

  it("replaces an occupied spot from the waitlist and moves players back into it", () => {
    let room = seatCreator(makeRoom(1000), 1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    room = mustOk(joinQueue(room, u("3", "Zed"), 1150));
    room = mustOk(seatOrMoveUser(room, "3", 0, "1", false, 1200));
    expect(room.spots[0]?.occupant?.id).toBe("3");
    expect(room.queue.map((q) => q.user.id)).toEqual(["2"]);
    expect(room.leaderId).toBe("1");

    expect(moveToQueue(room, "3", [1], "2", false, 1300).ok).toBe(false);
    room = mustOk(moveToQueue(room, "3", [1], "1", false, 1300));
    expect(room.spots[0]?.occupant).toBeNull();
    expect(room.queue.at(-1)).toMatchObject({ user: { id: "3" }, preferredSpots: [1] });
    room = mustOk(moveToQueue(room, "2", [2], "1", false, 1400));
    expect(room.queue[0]).toMatchObject({ user: { id: "2" }, preferredSpots: [2] });
  });
});

describe("claimLeader verification", () => {
  it("keeps cross-device recognition through later mutations", () => {
    const proven = { ign: "Alpha", verified: true, verifiedWorld: "Windia" as const };
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, { ...u("2", "A"), ign: "Alpha" }, 1100));
    room = mustOk(claimLeader(room, { ...u("2", "A"), ...proven }, true, 1200));
    room = mustOk(editChannel(room, 9, "2", false, 1300));
    expect(canManageRoom(room, { id: "other", ...proven }, false)).toBe(true);
  });
});

describe("claimSpot verification", () => {
  it("seats an offered Leader unverified when their live check no longer holds", () => {
    const proven = { ign: "Alpha", verified: true, verifiedWorld: "Windia" as const };
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, { ...u("2", "A"), ...proven }, 1100));
    room = mustOk(offerSpot(room, 1, "1", false, 1200, "2"));
    room = mustOk(claimLeader(room, { ...u("2", "A"), ...proven }, true, 1300));
    room = mustOk(claimSpot(room, 1, { ...u("2", "A"), ign: "Alpha" }, false, 1400));
    expect(room.spots[1]?.occupant?.verified).toBeUndefined();
    expect(room.leader?.verified).toBeUndefined();
    expect(room.recentPlayers?.[0]?.verified).toBeUndefined();
    expect(canManageRoom(room, { id: "other", ...proven }, false)).toBe(false);
  });
});

describe("leaving ETA", () => {
  const T = 1_000_000;
  const eta = (room: RoomState, spot: number, minutes: number | null = 30, actor = "1") =>
    mustOk(setSpotEta(room, spot, minutes, actor, false, T));
  /** Leader "1" on spot 0, "2" on spot 1. */
  const duo = () => mustOk(seatOrMoveUser(mustOk(joinQueue(seatCreator(makeRoom(T), T), u("2", "Two"), T)), "2", 1, "1", false, T));
  const both = () => eta(eta(duo(), 0, 15), 1, 60);
  const etas = (room: RoomState) => room.spots.slice(0, 3).map((s) => s.leavingAt ?? null);

  it("allows the occupant for their own spot and the Leader or a Mod for any", () => {
    const room = duo();
    expect(eta(room, 1, 30, "2").spots[1]?.leavingAt).toBe(T + 30 * 60_000);
    expect(eta(room, 1, 30, "1").spots[1]?.leavingAt).toBe(T + 30 * 60_000);
    expect(mustOk(setSpotEta(room, 1, 30, "99", true, T)).spots[1]?.leavingAt).toBeTruthy();
    for (const actor of ["2", "99"]) {
      expect(setSpotEta(room, 0, 30, actor, false, T)).toEqual({
        ok: false,
        error: "Only the seated player, Leader, or a Mod can set a leave time."
      });
    }
  });

  it("validates the spot and minutes, and clears on 0 or null", () => {
    const room = duo();
    for (const bad of [-1, 721, 1.5, NaN]) {
      expect(setSpotEta(room, 0, bad, "1", false, T).ok).toBe(false);
    }
    for (const spot of [-1, 0.5, 99, 2]) expect(setSpotEta(room, spot, 30, "1", false, T).ok).toBe(false);
    expect(eta(room, 0, 1).spots[0]?.leavingAt).toBe(T + 60_000);
    expect(eta(room, 0, 720).spots[0]?.leavingAt).toBe(T + 720 * 60_000);
    for (const clear of [0, null]) expect(eta(eta(room, 0), 0, clear).spots[0]?.leavingAt).toBeNull();
    const closed = mustOk(closeRoom(room, "1", false, T));
    expect(setSpotEta(closed, 0, 30, "1", false, T)).toEqual({ ok: false, error: "This map queue has ended." });
  });

  it("bumps the revision but not the visual revision", () => {
    const room = duo();
    const next = eta(room, 0);
    expect(next.revision).toBe(room.revision + 1);
    expect(next.visualRevision).toBe(room.visualRevision);
    expect(serializeRoomForWeb(next).spots.map((s) => s.leavingAt)).toEqual([T + 1_800_000, null, null, null, null]);
  });

  it("travels with a moved or swapped player", () => {
    expect(etas(mustOk(seatOrMoveUser(both(), "2", 2, "1", false, T)))).toEqual([T + 900_000, null, T + 3_600_000]);
    const swapped = mustOk(seatOrMoveUser(both(), "2", 0, "1", false, T));
    expect(etas(swapped)).toEqual([T + 3_600_000, T + 900_000, null]);
    expect(swapped.spots[0]?.seatedAt).toBe(T);
  });

  it("is cleared when the occupant leaves, is removed, queued, replaced or the room closes", () => {
    expect(etas(mustOk(leaveRoom(both(), "2", T)))[1]).toBeNull();
    expect(etas(mustOk(removeUser(both(), "2", "1", false, T)))[1]).toBeNull();
    expect(etas(mustOk(moveToQueue(both(), "2", [], "1", false, T)))[1]).toBeNull();
    const waiting = mustOk(joinQueue(both(), u("3", "Three"), T));
    expect(etas(mustOk(seatOrMoveUser(waiting, "3", 1, "1", false, T)))[1]).toBeNull();
    expect(etas(mustOk(closeRoom(both(), "1", false, T)))).toEqual([null, null, null]);
    expect(etas(expireRoom(both(), T))).toEqual([null, null, null]);
  });

  it("survives a spot edit only while the occupant stays", () => {
    const room = both();
    room.spots[2]!.leavingAt = T; // stale value on an empty spot
    const spots = room.spots.map((s) => ({ label: s.label, x: s.x, y: s.y }));
    expect(etas(mustOk(editSpots(room, spots, "1", false, T)))).toEqual([T + 900_000, T + 3_600_000, null]);
  });
});

describe("AFK Leader takeover", () => {
  const T = 1_000_000;
  const player = (id: string, ign: string): UserRef => ({ id, name: ign, ign, avatar: null });
  /** Leader "1" on spot 0, "2" on spot 1, "3" waitlisted. */
  const trio = () => {
    let room = mustOk(joinQueue(seatCreator(makeRoom(T), T), player("2", "Two"), T));
    room = mustOk(seatOrMoveUser(room, "2", 1, "1", false, T));
    return mustOk(joinQueue(room, player("3", "Three"), T));
  };
  const requested = () => mustOk(claimLeader(trio(), player("2", "Two"), false, T));

  it("lets a seated player request, and transfers after 60s", () => {
    const start = claimLeader(trio(), player("2", "Two"), false, T);
    expect(start.ok && start.visualChanged).toBe(false);
    if (start.ok) expect(start.reply).toContain(`<t:${(T + LEADER_CLAIM_TTL_MS) / 1000}:R>`);
    const room = mustOk(start);
    expect(room.leaderId).toBe("1");
    expect(room.pendingLeaderClaim).toMatchObject({ requester: { id: "2" }, expiresAt: T + LEADER_CLAIM_TTL_MS });

    expect(expirePendingLeaderClaim(room, T + LEADER_CLAIM_TTL_MS - 1).changed).toBe(false);
    const done = expirePendingLeaderClaim(room, T + LEADER_CLAIM_TTL_MS);
    expect(done).toMatchObject({ changed: true, visualChanged: true });
    expect(done.state.leaderId).toBe("2");
    expect(done.state.pendingLeaderClaim).toBeNull();
    expect(done.state.recentPlayers?.[0]?.id).toBe("2");
  });

  it("lets queued and non-queued players request even while platforms are occupied and transfers after 3m, while blocking the current Leader", () => {
    const queuedReq = mustOk(claimLeader(trio(), player("3", "Three"), false, T));
    expect(queuedReq.pendingLeaderClaim?.requester.id).toBe("3");
    const transferred = expirePendingLeaderClaim(queuedReq, T + LEADER_CLAIM_TTL_MS);
    expect(transferred.changed).toBe(true);
    expect(transferred.state.leaderId).toBe("3");
    const outsiderReq = mustOk(claimLeader(trio(), player("9", "Outsider"), false, T));
    expect(outsiderReq.pendingLeaderClaim?.requester.id).toBe("9");
    const outsiderTransferred = expirePendingLeaderClaim(outsiderReq, T + LEADER_CLAIM_TTL_MS);
    expect(outsiderTransferred.changed).toBe(true);
    expect(outsiderTransferred.state.leaderId).toBe("9");
    let empty = mustOk(leaveRoom(mustOk(leaveRoom(trio(), "1", T)), "2", T));
    expect(mustOk(claimLeader(empty, player("9", "Outsider"), false, T)).pendingLeaderClaim?.requester.id).toBe("9");
    empty = mustOk(claimLeader(empty, player("3", "Three"), false, T));
    expect(empty.pendingLeaderClaim?.requester.id).toBe("3");
    expect(claimLeader(trio(), player("1", "BabyMilo"), false, T)).toEqual({
      ok: false,
      error: "You are already the Party Leader."
    });
  });

  it("starts a 3 minute cooldown when the Leader keeps the role, not when the requester withdraws", () => {
    let room = requested();
    expect(claimLeader(room, player("2", "Two"), false, T)).toMatchObject({ error: "Your Leadership request is already active." });
    room = mustOk(seatOrMoveUser(room, "3", 2, "1", false, T));
    expect(claimLeader(room, player("3", "Three"), false, T)).toMatchObject({ error: "A Leadership request is already in progress." });
    expect(cancelLeaderClaim(room, "3", false, T).ok).toBe(false);

    const withdrawn = mustOk(cancelLeaderClaim(room, "2", false, T));
    expect(withdrawn.leaderClaimCooldownUntil).toBeNull();
    expect(claimLeader(withdrawn, player("2", "Two"), false, T).ok).toBe(true);

    const kept = mustOk(cancelLeaderClaim(room, "1", false, T));
    expect(kept.pendingLeaderClaim).toBeNull();
    expect(kept.leaderClaimCooldownUntil).toBe(T + LEADER_CLAIM_COOLDOWN_MS);
    expect(claimLeader(kept, player("2", "Two"), false, T + LEADER_CLAIM_COOLDOWN_MS - 1)).toMatchObject({
      error: "Leader recently confirmed active — try again in a moment."
    });
    expect(claimLeader(kept, player("2", "Two"), false, T + LEADER_CLAIM_COOLDOWN_MS).ok).toBe(true);
  });

  it("clears the request when it no longer applies", () => {
    const later = T + LEADER_CLAIM_TTL_MS;
    for (const room of [
      mustOk(passLeader(requested(), "3", "1", false, T)),
      mustOk(stepDownLeader(requested(), "1", false, T)),
      mustOk(closeRoom(requested(), "1", false, T)),
      expireRoom(requested(), T),
      mustOk(leaveRoom(requested(), "2", T)),
      mustOk(removeUser(requested(), "2", "1", false, T)),
      mustOk(claimLeader(requested(), player("9", "Admin"), true, T))
    ]) {
      expect(room.pendingLeaderClaim).toBeNull();
    }
    // Still in the room after moving to the waitlist
    expect(mustOk(removeUser(mustOk(moveToQueue(requested(), "2", [], "1", false, T)), "3", "1", false, T)).pendingLeaderClaim).toBeTruthy();

    // A non-queued requester's pending leadership claim survives other players leaving or being removed
    const outsiderPending = mustOk(claimLeader(trio(), player("9", "Outsider"), false, T));
    expect(mustOk(leaveRoom(outsiderPending, "2", T)).pendingLeaderClaim?.requester.id).toBe("9");
    expect(mustOk(removeUser(outsiderPending, "3", "1", false, T)).pendingLeaderClaim?.requester.id).toBe("9");

    // Even if the requester is no longer seated or queued, expiry still transfers leadership to them
    const gone = requested();
    gone.spots[1]!.occupant = null;
    const done = expirePendingLeaderClaim(gone, later);
    expect(done).toMatchObject({ changed: true, visualChanged: true });
    expect(done.state.leaderId).toBe("2");
    expect(done.state.pendingLeaderClaim).toBeNull();
  });
});

describe("passing Leader by IGN", () => {
  const typed = (ign: string, extra: Partial<UserRef> = {}): UserRef => ({
    id: `ign_${ign.toLowerCase()}`,
    name: ign,
    ign,
    avatar: null,
    ...extra
  });

  it("never gives an unverified Web visitor control of an ign_* Leader", () => {
    const room = mustOk(passLeader(makeRoom(), typed("Stranger"), "1", false, 2000));
    expect(room.leaderId).toBe("ign_stranger");
    expect(isRoomLeader(room, { id: "web_x", ign: "Stranger" })).toBe(false);
    // A web session holding a Discord ID carries no guild-linked world
    expect(isRoomLeader(room, { id: "42", ign: "Stranger" })).toBe(false);
    expect(isRoomLeader(room, { id: "web_x", ign: "Stranger", world: "Windia" })).toBe(false);
    expect(isRoomLeader(room, { id: "42", ign: "stranger", world: "Windia" })).toBe(true);
    expect(isRoomLeader(room, { id: "42", ign: "Stranger", world: "Zenith" })).toBe(false);
    expect(isRoomLeader(room, { id: "web_x", ign: "Stranger", verified: true, verifiedWorld: "Windia" })).toBe(true);
    expect(isRoomLeader(room, { id: "web_x", ign: "Stranger", verified: true, verifiedWorld: "Zenith" })).toBe(false);
  });

  it("retires grants from an unproven typed leader when the owner proves the same IGN", () => {
    const room = mustOk(passLeader(makeRoom(), typed("Proven"), "1", false, 2000));
    room.managerVersion = "before-proof";
    room.managerDiscordIds = ["42"];
    const owner = typed("Proven", { verified: true, verifiedWorld: "Windia" });
    const locked = mustOk(passLeader(room, owner, owner, false, 3000));
    expect(locked.leaderId).toBe(room.leaderId);
    expect(locked.managerVersion).toBeUndefined();
    expect(locked.managerDiscordIds).toBeUndefined();
  });

  it("requires proof on Discord too once the ign_* Leader is verified", () => {
    const proven = { verified: true, verifiedWorld: "Windia" as const };
    const room = mustOk(passLeader(makeRoom(), typed("Proven", proven), "1", false, 2000));
    expect(isRoomLeader(room, { id: "42", ign: "Proven", world: "Windia" })).toBe(false);
    expect(isRoomLeader(room, { id: "web_x", ign: "proven", ...proven })).toBe(true);
  });
});

describe("recent players of the map", () => {
  const guest = (ign: string): UserRef => ({ id: `guest_${ign.toLowerCase()}`, name: ign, ign, avatar: null });

  it("keeps the last 8 distinct IGNs, most recent first, after they leave", () => {
    let room = seatCreator(makeRoom());
    for (let i = 0; i < 10; i++) {
      room = mustOk(addGuestPlayer(room, guest(`Guest${i}`), null, "1", false, 2000 + i));
    }
    room = mustOk(removeUser(room, "guest_guest9", "1", false, 3000));
    expect(room.recentPlayers).toHaveLength(MAX_RECENT_PLAYERS);
    expect(room.recentPlayers?.map((p) => p.ign)).toEqual(
      ["Guest9", "Guest8", "Guest7", "Guest6", "Guest5", "Guest4", "Guest3", "Guest2"]
    );
    const web = serializeRoomForWeb(mustOk(joinQueue(room, { id: "555", name: "Raw", ign: "Raw", avatar: null }, 3100)));
    expect(web.recentPlayers?.[0]?.id).toMatch(/^p_[0-9a-f]{16}$/);
    expect(JSON.stringify(web)).not.toContain('"555"');
  });

  it("dedupes by IGN case-insensitively without downgrading a real identity", () => {
    const real: UserRef = {
      id: "555",
      name: "Disc",
      ign: "Alpha",
      avatar: null,
      verified: true,
      verifiedWorld: "Windia",
      maplePhotoUrl: "https://classicrank.com/photos/1.png"
    };
    let room = mustOk(joinQueue(makeRoom(), real, 2000));
    room = mustOk(leaveRoom(room, "555", 2100));
    room = mustOk(addGuestPlayer(room, guest("ALPHA"), null, "1", false, 2200));
    const entries = room.recentPlayers!.filter((p) => p.ign?.toLowerCase() === "alpha");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: "555", verified: true, maplePhotoUrl: real.maplePhotoUrl });
    expect(room.recentPlayers?.[0]?.id).toBe("555");

    // A recent player who left can still be handed the role
    expect(mustOk(passLeader(room, "555", "1", false, 2300)).leader).toMatchObject({ id: "555", verified: true });
  });
});

describe("cross-world and cross-device verified identity", () => {
  const verified = (id: string, ign: string, world: "Windia" | "Zenith" = "Windia"): UserRef => ({
    id,
    name: ign,
    ign,
    avatar: null,
    verified: true,
    verifiedWorld: world
  });

  it("gives a Zenith proof no guest seat or badge in a Windia room", () => {
    const guest = { id: "guest_bobo", name: "Bobo", ign: "Bobo", avatar: null };
    const room = mustOk(addGuestPlayer(makeRoom(), guest, 1, "1", false, 2000));
    const zenith = verified("555", "Bobo", "Zenith");
    expect(adoptGuestSeat(room, zenith, 2100)).toBeNull();
    const joined = mustOk(joinQueue(room, zenith, 2200));
    expect(joined.spots[1]?.occupant?.id).toBe("guest_bobo");
    expect(joined.queue[0]?.user.verified).toBeUndefined();
    expect(joined.recentPlayers?.[0]?.verified).toBeUndefined();
    expect(mustOk(claimLeader(room, zenith, true, 2300)).leader?.verified).toBeUndefined();
  });

  it("holds one place per verified character and lets either device leave it", () => {
    const web = verified("web_alpha", "Alpha");
    const discord = verified("555", "ALPHA");
    const queued = mustOk(joinQueue(makeRoom(), web, 2000));
    expect(joinQueue(queued, discord, 2100)).toEqual({
      ok: false,
      error: "You are already #1 in the waitlist from another device."
    });
    const offered = mustOk(offerSpot(queued, 1, "1", false, 2200, "web_alpha"));
    const seated = mustOk(claimSpot(offered, 1, web, false, 2300));
    for (const room of [offered, seated]) {
      expect(joinQueue(room, discord, 2400)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/^You are already on \*\*2 · .+\*\* from another device\.$/)
      });
    }
    // Only a proof for this room's world reaches the other device's entry
    for (const actor of ["555", { id: "555", ign: "Alpha" }, verified("555", "Alpha", "Zenith")]) {
      expect(leaveRoom(seated, actor, 2500).ok).toBe(false);
    }
    expect(mustOk(leaveRoom(seated, discord, 2500)).spots[1]?.occupant).toBeNull();
    expect(mustOk(leaveRoom(queued, discord, 2500)).queue).toHaveLength(0);
  });
});

describe("revocation, departures and takeover eligibility", () => {
  const T = 1_000_000;
  const player = (id: string, ign: string): UserRef => ({ id, name: ign, ign, avatar: null });
  const proven = (id: string, ign: string): UserRef => ({
    ...player(id, ign),
    verified: true,
    verifiedWorld: "Windia"
  });
  const recent = (room: RoomState, id: string) => room.recentPlayers?.find((entry) => entry.id === id);

  it("treats proof without a world as no proof", () => {
    const room = mustOk(joinQueue(makeRoom(T), { ...player("2", "Two"), verified: true }, T));
    expect(room.queue[0]?.user.verified).toBeUndefined();
  });

  it("forgets an unlinked player and never resurrects revoked proof", () => {
    let room = mustOk(joinQueue(makeRoom(T), proven("2", "Two"), T));
    room = refreshUserInRoom(room, player("2", "Two"), T + 1)!.state!;
    expect(recent(room, "2")).toBeDefined();
    expect(recent(room, "2")?.verified).toBeUndefined();
    room = refreshUserInRoom(room, { id: "2", name: "Two", avatar: null }, T + 2)!.state!;
    expect(recent(room, "2")).toBeUndefined();
    expect(mustOk(leaveRoom(room, "2", T + 3)).recentPlayers?.some((entry) => entry.id === "2")).toBe(false);
  });

  it("does not refresh a second device into a duplicate verified entry", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("2", "Two"), T));
    room = mustOk(joinQueue(room, proven("web_two", "Two"), T));
    const refreshed = refreshUserInRoom(room, { ...proven("2", "Two"), name: "Renamed" }, T + 1)!.state!;
    expect(refreshed.queue.filter((q) => q.user.verified)).toHaveLength(1);
  });

  it("keeps an early leaver among the recents of a busy room", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("gone", "Gone"), T));
    room = mustOk(leaveRoom(room, "gone", T));
    for (let i = 0; i < 9; i++) room = mustOk(joinQueue(room, player(`p${i}`, `P${i}`), T + i));
    expect(room.recentPlayers).toHaveLength(MAX_RECENT_PLAYERS);
    expect(recent(room, "gone")).toBeDefined();
    room = mustOk(removeUser(room, "p0", "1", false, T + 20));
    expect(room.recentPlayers?.[0]?.id).toBe("p0");
    expect(recent(room, "gone")).toBeDefined();
  });

  it("keeps a departed Discord member over an unverified web session using their IGN", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("2", "Two"), T));
    room = mustOk(leaveRoom(room, "2", T));
    room = mustOk(joinQueue(room, player("web_fake", "Two"), T + 1));
    expect(recent(room, "2")).toBeDefined();
    expect(recent(room, "web_fake")).toBeUndefined();
  });

  it("drops a claim whose offer expired, while transferring a queued claim even if someone else sits down", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("2", "Two"), T));
    room.spots[0]!.occupant = null;
    const offered = structuredClone(room);
    offered.queue = [];
    offered.spots[1]!.pendingOffer = { user: player("2", "Two"), offeredAt: T, expiresAt: T + 10 };
    const claimed = mustOk(claimLeader(offered, player("2", "Two"), false, T));
    expect(expirePendingOffers(claimed, T + 10)?.pendingLeaderClaim).toBeNull();

    // Requested from the waitlist, then someone else sat down: still transfers cleanly
    const waiting = mustOk(claimLeader(room, player("2", "Two"), false, T));
    waiting.spots[0]!.occupant = player("3", "Three");
    const done = expirePendingLeaderClaim(waiting, T + LEADER_CLAIM_TTL_MS);
    expect(done.state.leaderId).toBe("2");
    expect(done.state.pendingLeaderClaim).toBeNull();
  });

  it("starts a new Leader without the previous cooldown", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("2", "Two"), T));
    room.leaderClaimCooldownUntil = T + LEADER_CLAIM_COOLDOWN_MS;
    expect(mustOk(passLeader(room, "2", "1", false, T)).leaderClaimCooldownUntil).toBeNull();
  });

  it("never adds a second verified entry when passing to the other device", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("2", "Two"), T));
    room = mustOk(joinQueue(room, proven("web_two", "Two"), T));
    room = mustOk(passLeader(room, proven("2", "Two"), "1", false, T));
    expect(room.leaderId).toBe("2");
    expect(room.queue.filter((q) => q.user.verified).map((q) => q.user.id)).toEqual(["web_two"]);
  });

  it("never seats a second verified entry from a claimed offer", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("2", "Two"), T));
    room = mustOk(joinQueue(room, proven("web_two", "Two"), T));
    room = mustOk(offerSpot(room, 1, "1", false, T, "2"));
    room = mustOk(claimSpot(room, 1, proven("2", "Two"), false, T + 1));
    expect(room.spots[1]?.occupant?.id).toBe("2");
    const entries = [...room.spots.map((s) => s.occupant), ...room.queue.map((q) => q.user)];
    expect(entries.filter((u) => u?.verified).map((u) => u!.id)).toEqual(["web_two"]);
  });

  it("never restores revoked proof when a claim expires or a session rejoins", () => {
    let room = mustOk(joinQueue(makeRoom(T), proven("2", "Two"), T));
    room.spots[0]!.occupant = null;
    const claimed = mustOk(claimLeader(room, proven("2", "Two"), false, T));

    const refreshed = refreshUserInRoom(claimed, player("2", "Two"), T + 1)!.state!;
    expect(refreshed.pendingLeaderClaim?.requester.verified).toBeUndefined();
    // Even a stale request snapshot gives nothing back
    const stale = structuredClone(refreshed);
    stale.pendingLeaderClaim!.requester = proven("2", "Two");
    const done = expirePendingLeaderClaim(stale, T + LEADER_CLAIM_TTL_MS).state;
    expect(done.leaderId).toBe("2");
    expect(done.leader?.verified).toBeUndefined();

    room = mustOk(leaveRoom(room, "2", T + 2));
    expect(recent(room, "2")?.verified).toBe(true);
    room = mustOk(joinQueue(room, player("2", "Two"), T + 3));
    expect(recent(room, "2")?.verified).toBeUndefined();
  });

  it("settles after one refresh when the Leader has a verified twin", () => {
    let room = mustOk(joinQueue(makeRoom(T), player("2", "Two"), T));
    room = mustOk(joinQueue(room, proven("web_two", "Two"), T));
    room = mustOk(passLeader(room, "2", "1", false, T));
    const actor = { ...proven("2", "Two"), name: "Renamed" };
    const once = refreshUserInRoom(room, actor, T + 1)!.state!;
    expect(once.leader).toMatchObject({ name: "Renamed" });
    expect(once.leader?.verified).toBeUndefined();
    expect(refreshUserInRoom(once, actor, T + 2)).toBeNull();
  });

  it("does not treat a portrait kept in the recents as a change on every refresh", () => {
    const photo = "https://classicrank.com/photos/1.png";
    let room = mustOk(joinQueue(makeRoom(T), { ...player("web_old", "Two"), maplePhotoUrl: photo }, T));
    room = mustOk(leaveRoom(room, "web_old", T));
    room = mustOk(joinQueue(room, player("2", "Two"), T));
    expect(refreshUserInRoom(room, player("2", "Two"), T + 1)).toBeNull();
  });

  it("crowns a placeholder Leader's guest, never an unproven web session", () => {
    const room = makeRoom(T);
    room.leaderId = "ign_two";
    room.leader = player("ign_two", "Two");
    expect(isLeaderPlayer(room, player("web_fake", "Two"))).toBe(false);
    expect(isLeaderPlayer(room, player("guest_two", "Two"))).toBe(true);
    expect(isLeaderPlayer(room, proven("web_two", "Two"))).toBe(true);
    expect(isLeaderPlayer(room, { ...player("2", "Two"), world: "Windia" })).toBe(true);
    expect(isLeaderPlayer(room, { ...player("2", "Two"), world: "Zenith" })).toBe(false);
  });
});

describe("replacing an occupied spot", () => {
  const T = 10_000;
  // Leader "1" sits on Spot 1 and player "2" on Spot 2
  const duo = () => mustOk(seatOrMoveUser(mustOk(joinQueue(seatCreator(makeRoom(T), T), u("2", "Two"), T)), "2", 1, "1", false, T));
  const inRoom = (state: RoomState, id: string) =>
    state.spots.some((s) => s.occupant?.id === id || s.pendingOffer?.user.id === id) ||
    state.queue.some((q) => q.user.id === id);

  it("removes the replaced occupant even when the waitlist is full", () => {
    let room = duo();
    for (let i = 0; i < MAX_QUEUE; i++) room = mustOk(joinQueue(room, u(`q${i}`, `Queued${i}`), T + i));
    room.spots[1]!.leavingAt = T + 60_000;
    room.recentPlayers = [];
    const res = seatOrMoveUser(room, "q0", 1, "1", false, T + 100);
    const next = mustOk(res);
    expect(res.ok && res.reply).toContain("left the party.");
    expect(inRoom(next, "2")).toBe(false);
    expect(next.queue).toHaveLength(MAX_QUEUE - 1);
    expect(next.spots[1]).toMatchObject({ occupant: { id: "q0" }, seatedAt: T + 100, leavingAt: null });
    expect(next.recentPlayers?.map((p) => p.id)).toContain("2");
  });

  it("withdraws the replaced occupant's Leadership request", () => {
    let room = mustOk(joinQueue(duo(), u("3", "Three"), T));
    room = mustOk(claimLeader(room, u("2", "Two"), false, T));
    expect(room.pendingLeaderClaim?.requester.id).toBe("2");
    const next = mustOk(seatOrMoveUser(room, "3", 1, "1", false, T + 100));
    expect(next.pendingLeaderClaim).toBeNull();
    expect(next.leaderId).toBe("1");
  });

  it("keeps a replaced Leader as Leader", () => {
    const room = mustOk(joinQueue(duo(), u("3", "Three"), T));
    const next = mustOk(seatOrMoveUser(room, "3", 0, "1", false, T + 100));
    expect(inRoom(next, "1")).toBe(false);
    expect(next.leaderId).toBe("1");
    expect(next.leader?.id).toBe("1");
  });

  it("removes the occupant when an offer holder replaces them", () => {
    let room = mustOk(joinQueue(duo(), u("3", "Three"), T));
    room = mustOk(offerSpot(room, 2, "1", false, T));
    expect(room.spots[2]?.pendingOffer?.user.id).toBe("3");
    const next = mustOk(seatOrMoveUser(room, "3", 1, "1", false, T + 100));
    expect(next.spots[1]?.occupant?.id).toBe("3");
    expect(next.spots[2]?.pendingOffer).toBeNull();
    expect(inRoom(next, "2")).toBe(false);
    expect(next.queue).toEqual([]);
  });

  it("still swaps seated players and still waitlists on an explicit move", () => {
    const room = duo();
    room.spots[0]!.seatedAt = T - 5;
    room.spots[0]!.leavingAt = T + 1;
    room.spots[1]!.leavingAt = T + 2;
    const swapped = mustOk(seatOrMoveUser(room, "2", 0, "1", false, T + 100));
    expect(swapped.spots[0]).toMatchObject({ occupant: { id: "2" }, seatedAt: T, leavingAt: T + 2 });
    expect(swapped.spots[1]).toMatchObject({ occupant: { id: "1" }, seatedAt: T - 5, leavingAt: T + 1 });
    const moved = mustOk(moveToQueue(room, "2", [], "1", false, T + 100));
    expect(moved.queue.map((q) => q.user.id)).toEqual(["2"]);
  });
});

describe("spot stint history", () => {
  const T = 1_000_000;
  /** Leader "1" on spot 0 at T, guest "2" on spot 1 at T + 10. */
  const duo = () => mustOk(addGuestPlayer(seatCreator(makeRoom(T), T), u("guest_2", "Two"), 1, "1", false, T + 10));
  const brief = (room: RoomState) =>
    (room.spotHistory ?? []).map((e) => [e.ign, e.spotIndex, e.startedAt, e.endedAt, e.reason]);

  it("records leaving, removal and vacating to the waitlist", () => {
    const room = duo();
    const left = mustOk(leaveRoom(room, "1", T + 100));
    expect(left.spotHistory).toEqual([
      {
        ign: "BabyMilo",
        maplePhotoUrl: null,
        spotIndex: 0,
        spotLabel: room.spots[0]!.label,
        startedAt: T,
        endedAt: T + 100,
        reason: "left"
      }
    ]);
    expect(left.spots[0]?.spotSeatedAt).toBeNull();
    expect(room.spotHistory).toBeUndefined();

    const removed = mustOk(removeUser(room, "guest_2", "1", false, T + 200));
    expect(brief(removed)).toEqual([["Two", 1, T + 10, T + 200, "removed"]]);
    const vacated = mustOk(moveToQueue(room, "guest_2", [], "1", false, T + 300));
    expect(brief(vacated)).toEqual([["Two", 1, T + 10, T + 300, "vacated"]]);
  });

  it("restarts the stint on a move but keeps the party seatedAt", () => {
    const moved = mustOk(seatOrMoveUser(duo(), "guest_2", 2, "1", false, T + 100));
    expect(brief(moved)).toEqual([["Two", 1, T + 10, T + 100, "moved"]]);
    expect(moved.spots[2]).toMatchObject({ seatedAt: T + 10, spotSeatedAt: T + 100 });
    expect(moved.spots[1]?.spotSeatedAt).toBeNull();
    expect(brief(mustOk(leaveRoom(moved, "guest_2", T + 150)))[1]).toEqual(["Two", 2, T + 100, T + 150, "left"]);
  });

  it("replaces a seated leader by IGN without handing over leadership, their wait or their timer", () => {
    const room = mustOk(moveToQueue(duo(), "1", [2], "1", false, T + 20, true));
    room.spots[0]!.leavingAt = T + 1000;
    const next = mustOk(addGuestPlayer(room, u("guest_fresh", "Fresh"), 0, "1", false, T + 50, undefined, undefined, "1"));
    expect(next.leaderId).toBe("1");
    expect(next.queue).toEqual(room.queue);
    expect(next.spots[0]).toMatchObject({ occupant: { id: "guest_fresh" }, seatedAt: T + 50, spotSeatedAt: T + 50, leavingAt: null });
    expect(brief(next)).toEqual([["BabyMilo", 0, T, T + 50, "replaced"]]);
  });

  it("records both stints on a swap and restarts both", () => {
    const swapped = mustOk(seatOrMoveUser(duo(), "guest_2", 0, "1", false, T + 100));
    expect(brief(swapped)).toEqual([
      ["Two", 1, T + 10, T + 100, "swapped"],
      ["BabyMilo", 0, T, T + 100, "swapped"]
    ]);
    expect(swapped.spots[0]).toMatchObject({ seatedAt: T + 10, spotSeatedAt: T + 100 });
    expect(swapped.spots[1]).toMatchObject({ seatedAt: T, spotSeatedAt: T + 100 });
  });

  it("moves a seated player over another in one revision, preserving the mover's timers", () => {
    const room = duo();
    room.spots[0]!.leavingAt = T + 400;
    room.spots[1]!.leavingAt = T + 500;
    const next = mustOk(seatOrMoveUser(room, "guest_2", 0, "1", false, T + 100, { fromSpot: 1, occupantId: "1" }));
    expect(brief(next)).toEqual([
      ["Two", 1, T + 10, T + 100, "moved"],
      ["BabyMilo", 0, T, T + 100, "replaced"]
    ]);
    expect(next.spots[0]).toMatchObject({ occupant: { id: "guest_2" }, seatedAt: T + 10, spotSeatedAt: T + 100, leavingAt: T + 500 });
    expect(next.spots[1]).toMatchObject({ occupant: null, seatedAt: null, spotSeatedAt: null, leavingAt: null });
    expect(next.revision).toBe(room.revision + 1);
    expect(next.leaderId).toBe("1");
    expect(next.queue).toEqual([]);
    expect(room.spots[0]?.occupant?.id).toBe("1");
  });

  it("refuses stale replacements even when the mover has since joined the waitlist", () => {
    const room = duo();
    const replace = (state: RoomState) => seatOrMoveUser(state, "1", 1, "1", false, T + 100,
      { fromSpot: 0, occupantId: "guest_2" });
    expect(replace(mustOk(moveToQueue(room, "1", [], "1", false, T + 30))).ok).toBe(false);
    expect(replace(mustOk(seatOrMoveUser(room, "guest_2", 2, "1", false, T + 30))).ok).toBe(false);
    expect(replace(mustOk(seatOrMoveUser(room, "1", 2, "1", false, T + 30))).ok).toBe(false);
  });

  it("records the player a waitlisted one replaces", () => {
    const room = mustOk(joinQueue(duo(), u("3", "Three"), T + 20));
    const next = mustOk(seatOrMoveUser(room, "3", 1, "1", false, T + 100));
    expect(brief(next)).toEqual([["Two", 1, T + 10, T + 100, "replaced"]]);
    expect(next.spots[1]).toMatchObject({ seatedAt: T + 100, spotSeatedAt: T + 100 });
  });

  it("times stints from a claimed offer and from a guest's automatic seat", () => {
    let room = mustOk(joinQueue(makeRoom(T), u("3", "Three"), T));
    room = mustOk(offerSpot(room, 1, "1", false, T));
    room = mustOk(claimSpot(room, 1, u("3", "Three"), false, T + 40));
    expect(room.spots[1]?.spotSeatedAt).toBe(T + 40);
    room = mustOk(addGuestPlayer(room, u("guest_4", "Four"), null, "1", false, T + 50));
    room = mustOk(offerSpot(room, 2, "1", false, T + 60));
    expect(room.spots[2]?.spotSeatedAt).toBe(T + 60);
  });

  it("keeps stint times through a platform edit", () => {
    const room = duo();
    const edited = mustOk(editSpots(room, room.spots, "1", false, T + 100));
    expect(edited.spots.map((s) => s.spotSeatedAt).slice(0, 2)).toEqual([T, T + 10]);
  });

  it("ends every stint once when the room closes or expires", () => {
    const expected = [
      ["BabyMilo", 0, T, T + 100, "closed"],
      ["Two", 1, T + 10, T + 100, "closed"]
    ];
    const closed = mustOk(closeRoom(duo(), "1", false, T + 100));
    expect(brief(closed)).toEqual(expected);
    expect(closed.spots[0]?.occupant?.id).toBe("1");
    expect(closeRoom(closed, "1", false, T + 200).ok).toBe(false);
    expect(brief(expireRoom(closed, T + 200))).toEqual(expected);

    const expired = expireRoom(duo(), T + 100);
    expect(brief(expired)).toEqual(expected);
    expect(brief(expireRoom(expired, T + 200))).toEqual(expected);
  });

  it("records nothing when an opening reservation expires", () => {
    const opening: RoomState = { ...makeRoom(T), status: "opening" };
    expect(brief(expireRoom(opening, T + 100))).toEqual([]);
  });

  it(`keeps only the latest ${MAX_SPOT_HISTORY} stints`, () => {
    let room = makeRoom(T);
    for (let i = 0; i < MAX_SPOT_HISTORY + 5; i++) {
      room = mustOk(addGuestPlayer(room, u(`guest_${i}`, `G${i}`), 1, "1", false, T + i));
      room = mustOk(removeUser(room, `guest_${i}`, "1", false, T + i));
    }
    expect(room.spotHistory).toHaveLength(MAX_SPOT_HISTORY);
    expect(room.spotHistory?.[0]?.ign).toBe("G5");
    expect(room.spotHistory?.at(-1)?.ign).toBe(`G${MAX_SPOT_HISTORY + 4}`);
  });

  it("loads a room stored before stint history existed", () => {
    const legacy = duo();
    for (const spot of legacy.spots) delete spot.spotSeatedAt;
    expect(serializeRoomForWeb(legacy).spotHistory).toEqual([]);
    const left = mustOk(leaveRoom(legacy, "guest_2", T + 100));
    expect(brief(left)).toEqual([["Two", 1, T + 10, T + 100, "left"]]);
  });
});

describe("pre-offers on occupied spots", () => {
  /** Leader "1" holds Spot 1, "2" sits on Spot 2 and "3" is offered that same spot. */
  function handoff(): RoomState {
    let room = seatCreator(makeRoom(1000), 1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    room = mustOk(seatOrMoveUser(room, "2", 1, "1", false, 1200));
    room = mustOk(joinQueue(room, u("3", "Cipro"), 1300));
    return mustOk(offerSpot(room, 1, "1", false, 2000, "3"));
  }

  it("keeps the occupant seated until the claim, which replaces them", () => {
    const offered = handoff();
    expect(offered.spots[1]!.occupant?.id).toBe("2");
    expect(offered.spots[1]!.pendingOffer?.user.id).toBe("3");
    expect(offerSpot(offered, 1, "1", false, 2100).ok).toBe(false);
    expect(claimSpot(offered, 1, u("2", "Aimie"), false, 2100).ok).toBe(false);

    const res = claimSpot(offered, 1, u("3", "Cipro"), false, 3000);
    const room = mustOk(res);
    expect(res.ok && res.reply).toContain("<@2> left the party");
    expect(room.spots[1]).toMatchObject({ pendingOffer: null, seatedAt: 3000, spotSeatedAt: 3000, leavingAt: null });
    expect(room.spots[1]!.occupant?.id).toBe("3");
    expect(room.queue).toEqual([]);
    expect(room.spotHistory?.at(-1)).toMatchObject({ ign: "Aimie", spotIndex: 1, endedAt: 3000, reason: "replaced" });
    expect(room.recentPlayers?.some((p) => p.id === "2")).toBe(true);
    expect(room.leaderId).toBe("1");
  });

  it("keeps the offer when the occupant leaves or is removed first", () => {
    for (const res of [
      leaveRoom(handoff(), "2", 2500),
      removeUser(handoff(), "2", "1", false, 2500)
    ]) {
      const room = mustOk(res);
      expect(room.spots[1]!.occupant).toBeNull();
      expect(room.spots[1]!.pendingOffer?.user.id).toBe("3");
      expect(mustOk(claimSpot(room, 1, u("3", "Cipro"), false, 3000)).spots[1]!.occupant?.id).toBe("3");
    }
  });

  it("keeps the occupant when the offered player passes or the offer is cancelled or expires", () => {
    for (const room of [
      mustOk(leaveRoom(handoff(), "3", 2500)),
      mustOk(removeUser(handoff(), "3", "1", false, 2500, "seat")),
      expirePendingOffers(handoff(), 2000 + OFFER_TTL_MS)!
    ]) {
      expect(room.spots[1]!.pendingOffer).toBeNull();
      expect(room.spots[1]!.occupant?.id).toBe("2");
    }
  });

  it("refuses to replace an occupant with a new IGN over a live offer", () => {
    const room = handoff();
    const result = addGuestPlayer(room, u("guest_new", "New"), 1, "1", false, 2200, undefined, undefined, "2");
    expect(result.ok).toBe(false);
    expect(room.spots[1]!.occupant?.id).toBe("2");
    expect(room.spots[1]!.pendingOffer?.user.id).toBe("3");
  });

  it("can vacate a reserved spot by replacing elsewhere without losing a separate wait or offer", () => {
    const room = mustOk(moveToQueue(handoff(), "1", [2], "1", false, 2200, true));
    const blocked = seatOrMoveUser(room, "1", 1, "1", false, 2300, { fromSpot: 0, occupantId: "2" });
    expect(blocked.ok).toBe(false);
    const next = mustOk(seatOrMoveUser(room, "2", 0, "1", false, 2400, { fromSpot: 1, occupantId: "1" }));
    expect(next.spots[0]!.occupant?.id).toBe("2");
    expect(next.spots[1]!.occupant).toBeNull();
    expect(next.spots[1]!.pendingOffer).toEqual(room.spots[1]!.pendingOffer);
    expect(next.queue).toEqual(room.queue);
    expect(next.queue[0]?.user.id).toBe("1");
    expect(mustOk(claimSpot(next, 1, u("3", "Cipro"), false, 2500)).spots[1]!.occupant?.id).toBe("3");
  });

  it("applies a leave time to the occupant only and refuses a swap onto the promised spot", () => {
    const room = handoff();
    expect(mustOk(setSpotEta(room, 1, 5, "2", false, 2500)).spots[1]!.leavingAt).toBeGreaterThan(2500);
    expect(setSpotEta(room, 1, 5, "3", false, 2500).ok).toBe(false);
    expect(seatOrMoveUser(room, "2", 0, "1", false, 2500).ok).toBe(false);
    const moved = mustOk(seatOrMoveUser(room, "2", 2, "1", false, 2500));
    expect(moved.spots[1]!.pendingOffer?.user.id).toBe("3");
    // Seating the offered player directly is the same handoff, without the claim
    const seated = mustOk(seatOrMoveUser(room, "3", 1, "1", false, 2500));
    expect(seated.spots[1]!.occupant?.id).toBe("3");
    expect(seated.spots[1]!.pendingOffer).toBeNull();
  });

  it("rejects a second untargeted Offer #1 click once the first has seated a guest", () => {
    let room = makeRoom(1000);
    room = mustOk(addGuestPlayer(room, { id: "guest_randy", name: "Randy", ign: "Randy", avatar: null }, null, "1", false, 1100));
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1200));
    room = mustOk(offerSpot(room, 2, "1", false, 1300));
    expect(room.spots[2]!.occupant?.id).toBe("guest_randy");
    expect(offerSpot(room, 2, "1", false, 1301).ok).toBe(false);
  });

  it("keeps a manual guest offer while the other player's offer expires, until claimed or cancelled", () => {
    let room = handoff();
    room = mustOk(addGuestPlayer(room, { id: "guest_randy", name: "Randy", ign: "Randy", avatar: null }, null, "1", false, 2100));
    const res = offerSpot(room, 0, "1", false, 2200, "guest_randy");
    const next = mustOk(res);
    expect(res.ok && res.promoted?.user.id).toBe("guest_randy");
    expect(next.spots[0]!.occupant?.id).toBe("1");
    expect(next.spots[0]!.pendingOffer?.expiresAt).toBeNull();
    expect(res.ok && res.reply).toContain("No expiry");
    const late = 2200 + 3 * OFFER_TTL_MS;
    const after = expirePendingOffers(next, late)!;
    expect(after.spots[1]!.pendingOffer).toBeNull();
    expect(after.spots[0]!.pendingOffer?.user.id).toBe("guest_randy");
    expect(expirePendingOffers(after, late + 1)).toBeNull();
    expect(offerSpot(after, 0, "1", false, late, "3")).toMatchObject({ ok: false, error: expect.stringContaining("already offered") });
    const cancelled = mustOk(removeUser(after, "guest_randy", "1", false, late, "offer"));
    expect(cancelled.spots[0]!.pendingOffer).toBeNull();
    expect(cancelled.spots[0]!.occupant?.id).toBe("1");
    const claimed = mustOk(claimSpot(after, 0, u("1", "Leader"), false, late));
    expect(claimed.spots[0]!.occupant?.id).toBe("guest_randy");
    expect(claimed.leaderId).toBe("1");
  });
});

describe("reopening a closed map", () => {
  const HOUR = 3_600_000;
  const leader = u("111111111111111111", "Leader");
  const closedRoom = (source: "web" | "discord") => {
    let room: RoomState = { ...seatCreator(makeRoom(1_000), 1_000), source, messageId: source === "web" ? null : "900000000000000001" };
    const creator = room.spots[0]!.occupant!;
    room = mustOk(joinQueue(room, u("222222222222222222", "Waiter"), 2_000));
    room.spots[0]!.note = "kill left";
    room.spots[1]!.pendingOffer = { user: u("3", "Stale"), offeredAt: 2_000, expiresAt: 3_000 };
    room.spots[2]!.pendingOffer = { user: u("4", "Fresh"), offeredAt: 2_000, expiresAt: 10 * HOUR };
    return { creator, closed: mustOk(closeRoom(room, creator, false, 5_000)) };
  };

  it.each(["web", "discord"] as const)("restores a closed %s room for the Leader or a Mod", (source) => {
    const { creator, closed } = closedRoom(source);
    const now = 2 * HOUR;
    for (const res of [reopenRoom(closed, creator, false, now), reopenRoom(closed, leader, true, now)]) {
      const next = mustOk(res);
      expect(res).toMatchObject({ visualChanged: true });
      expect(next).toMatchObject({ roomId: closed.roomId, status: "active", expiresAt: now + 7 * 24 * HOUR });
      expect(next.visualRevision).toBe(closed.visualRevision + 1);
      expect(next.queue).toEqual(closed.queue);
      expect(next.spotHistory).toEqual(closed.spotHistory);
      expect(next.spots[0]).toMatchObject({ note: "kill left", occupant: creator, seatedAt: 1_000, spotSeatedAt: now });
      expect(next.spots[1]!.pendingOffer).toBeNull();
      expect(next.spots[2]!.pendingOffer?.user.name).toBe("Fresh");

      // The next stint starts at the reopen, not before the close
      const left = mustOk(leaveRoom(next, creator, now + 60_000));
      expect(left.spotHistory?.at(-1)).toMatchObject({ startedAt: now, endedAt: now + 60_000 });
    }
  });

  it("rejects strangers, active rooms, unposted reservations and purged maps", () => {
    const { creator, closed } = closedRoom("discord");
    const stranger = u("999999999999999999", "Stranger");
    expect(reopenRoom(closed, stranger, false, 6_000)).toEqual({
      ok: false, error: "Only the Party Leader or a Mod can reopen this map."
    });
    expect(reopenRoom({ ...closed, status: "active" }, creator, true, 6_000)).toEqual({
      ok: false, error: "This map queue is already active."
    });
    expect(reopenRoom({ ...closed, status: "opening" }, creator, true, 6_000).ok).toBe(false);
    expect(reopenRoom({ ...closed, messageId: null }, creator, true, 6_000).ok).toBe(false);
    const failed = expireRoom({ ...makeRoom(1_000), status: "opening" }, 2_000);
    expect(reopenRoom(failed, creator, true, 3_000).ok).toBe(false);
    expect(reopenRoom(closed, creator, true, closed.updatedAt + 24 * HOUR).ok).toBe(false);
  });
});

describe("seated players queueing for other spots", () => {
  const prefsOf = (room: RoomState, id: string) => room.queue.find((q) => q.user.id === id)?.preferredSpots;
  const spotOf = (room: RoomState, id: string) => room.spots.findIndex((s) => s.occupant?.id === id);

  /** Leader on spot 1, "a" seated on spot 2 and waiting for any other spot. */
  function hopRoom() {
    let room = seatCreator(makeRoom(1000), 1000);
    room = mustOk(joinQueue(room, u("a", "A"), 1001));
    room = mustOk(seatOrMoveUser(room, "a", 1, "1", false, 2000));
    return mustOk(joinQueue(room, u("a", "A"), 3000));
  }

  it("never queues a seated player for their own spot", () => {
    let room = hopRoom();
    expect(prefsOf(room, "a")).toEqual([0, 2, 3, 4]);
    room = mustOk(updateQueuePreference(room, "a", [1, 3], 3100));
    expect(prefsOf(room, "a")).toEqual([3]);
    room = mustOk(updateQueuePreference(room, "a", [], 3200));
    expect(prefsOf(room, "a")).toEqual([0, 2, 3, 4]);
    room = mustOk(updateQueuePreference(room, "a", [0, 1, 2, 3, 4], 3300));
    expect(prefsOf(room, "a")).toEqual([0, 2, 3, 4]);
    expect(updateQueuePreference(room, "a", [1], 3400)).toMatchObject({ ok: false, error: expect.stringContaining("besides your current spot") });
    expect(joinQueue(room, u("1", "BabyMilo"), 3500, [0])).toMatchObject({ ok: false });
    expect(offerSpot(room, 1, "1", false, 3600, "a")).toMatchObject({ ok: false });
  });

  it("rejects a seated player on a one-spot map", () => {
    const room = seatCreator(makeRoom());
    room.spots = room.spots.slice(0, 1);
    expect(joinQueue(room, u("1", "BabyMilo"), 2)).toEqual({ ok: false, error: "There are no other platforms to queue for." });
  });

  it("moves a claimant off their old spot, carrying times and keeping the old spot's pre-offer", () => {
    let room = hopRoom();
    room = mustOk(setSpotEta(room, 1, 30, "a", false, 4000));
    const leavingAt = room.spots[1]!.leavingAt;
    room = mustOk(joinQueue(room, u("b", "B"), 4100));
    room = mustOk(joinQueue(room, u("c", "C"), 4200));
    room = mustOk(seatOrMoveUser(room, "c", 2, "1", false, 4300));
    room = mustOk(offerSpot(room, 2, "1", false, 5000, "a"));
    room = mustOk(offerSpot(room, 1, "1", false, 5001, "b"));
    expect(spotOf(room, "a")).toBe(1);
    expect(prefsOf(room, "a")).toBeUndefined();
    expect(room.queue.some((q) => q.user.id === "a")).toBe(false);

    room = mustOk(claimSpot(room, 2, u("a", "A"), false, 6000));
    expect(spotOf(room, "a")).toBe(2);
    expect(room.spots[2]).toMatchObject({ seatedAt: 2000, spotSeatedAt: 6000, leavingAt, pendingOffer: null });
    expect(room.spots[1]).toMatchObject({ occupant: null, seatedAt: null, leavingAt: null });
    expect(room.spots[1]!.pendingOffer?.user.id).toBe("b");
    expect(room.spotHistory!.map((e) => [e.ign, e.reason])).toEqual([["A", "moved"], ["C", "replaced"]]);
  });

  it("keeps a player seated when their offer is cancelled", () => {
    const room = mustOk(offerSpot(hopRoom(), 2, "1", false, 5000, "a"));
    for (const res of [removeUser(room, "a", "1", false, 6000, "offer"), leaveRoom(room, "a", 6000, "offer")]) {
      const after = mustOk(res);
      expect(spotOf(after, "a")).toBe(1);
      expect(after.spots[2]!.pendingOffer).toBeNull();
    }
    const vacated = mustOk(removeUser(room, "a", "1", false, 6000, "seat"));
    expect(spotOf(vacated, "a")).toBe(-1);
    expect(vacated.spots[2]!.pendingOffer?.user.id).toBe("a");
  });

  it("scopes leaving to the queue, seat, offer or everything", () => {
    const room = hopRoom();
    const queueOnly = mustOk(leaveRoom(room, "a", 5000, "queue"));
    expect([spotOf(queueOnly, "a"), queueOnly.queue.length]).toEqual([1, 0]);
    const seatOnly = mustOk(leaveRoom(room, "a", 5000, "seat"));
    expect([spotOf(seatOnly, "a"), seatOnly.queue.length]).toEqual([-1, 1]);
    expect(leaveRoom(room, "a", 5000, "offer")).toMatchObject({ ok: false });
    const all = mustOk(leaveRoom(room, "a", 5000));
    expect([spotOf(all, "a"), all.queue.length]).toEqual([-1, 0]);

    const preOffered = mustOk(joinQueue(room, u("b", "B"), 5100));
    const offered = mustOk(offerSpot(preOffered, 1, "1", false, 5200, "b"));
    expect(mustOk(leaveRoom(offered, "a", 5300, "seat")).spots[1]!.pendingOffer?.user.id).toBe("b");
  });

  it("updates the existing entry when the Leader moves a seated waiter to the waitlist", () => {
    let room = mustOk(joinQueue(hopRoom(), u("b", "B"), 3500));
    room = mustOk(moveToQueue(room, "a", [3], "1", false, 4000));
    expect(room.queue.map((q) => q.user.id)).toEqual(["a", "b"]);
    expect(room.queue[0]).toMatchObject({ joinedAt: 3000, preferredSpots: [3] });
  });

  it("drops the queue entry of anyone moved or swapped onto a spot they wanted", () => {
    const moved = mustOk(seatOrMoveUser(hopRoom(), "a", 3, "1", false, 4000));
    expect(moved.queue).toHaveLength(0);

    let room = mustOk(updateQueuePreference(hopRoom(), "a", [3], 3100));
    expect(prefsOf(mustOk(seatOrMoveUser(room, "a", 2, "1", false, 4000)), "a")).toEqual([3]);
    room = mustOk(joinQueue(room, u("1", "BabyMilo"), 3200, [1]));
    const swapped = mustOk(seatOrMoveUser(room, "a", 0, "1", false, 4000));
    expect(spotOf(swapped, "1")).toBe(1);
    expect(swapped.queue.map((q) => q.user.id)).toEqual(["a"]);
  });

  it("turns \"Any other\" into \"Any\" when the waiter loses their seat", () => {
    const room = hopRoom();
    const replaced = mustOk(joinQueue(room, u("b", "B"), 3500));
    for (const res of [
      leaveRoom(room, "a", 5000, "seat"),
      removeUser(room, "a", "1", false, 5000, "seat"),
      seatOrMoveUser(replaced, "b", 1, "1", false, 5000)
    ]) {
      const entry = mustOk(res).queue.find((q) => q.user.id === "a")!;
      expect(entry.preferredSpots).toBeUndefined();
      expect(entry.anyOtherSpot).toBeUndefined();
    }
  });

  it("widens only \"Any other\" when a two-spot map grows", () => {
    const room = seatCreator(makeRoom());
    const all = room.spots;
    room.spots = all.slice(0, 2);
    const grow = (from: RoomState) => mustOk(editSpots(from, all, "1", false, 4000));
    const picked = mustOk(joinQueue(room, u("1", "BabyMilo"), 2, [1]));
    expect(prefsOf(grow(picked), "1")).toEqual([1]);
    const any = mustOk(updateQueuePreference(picked, "1", [], 3));
    expect(any.queue[0]!.anyOtherSpot).toBe(true);
    expect(prefsOf(grow(any), "1")).toEqual([1, 2, 3, 4]);
  });

  it("prunes seated waiters' choices when spots are edited", () => {
    const resize = (room: RoomState, count: number) =>
      mustOk(editSpots(room, room.spots.slice(0, count), "1", false, 4000));
    expect(prefsOf(resize(hopRoom(), 3), "a")).toEqual([0, 2]);
    const picky = mustOk(updateQueuePreference(hopRoom(), "a", [4], 3100));
    expect(resize(picky, 3).queue).toHaveLength(0);
  });
});

describe("optional queue training duration", () => {
  const T = 50_000;

  it("preserves rank while skipping a later start for automatic offers only", () => {
    const start = T + 60_000;
    const first = mustOk(joinQueue(makeRoom(T), u("2", "Two"), T, [0], 90, start));
    expect(offerSpot(first, 0, "1", false, start - 1).ok).toBe(false);
    const both = mustOk(joinQueue(first, u("3", "Three"), T + 1));
    const early = mustOk(offerSpot(both, 0, "1", false, start - 1));
    expect(early.spots[0]?.pendingOffer?.user.id).toBe("3");
    expect(early.queue).toEqual(first.queue);
    const ready = mustOk(offerSpot(both, 0, "1", false, start));
    expect(ready.spots[0]?.pendingOffer).toMatchObject({ user: { id: "2" }, trainMinutes: 90 });
    const manual = mustOk(offerSpot(both, 0, "1", false, start - 1, "2"));
    expect(manual.spots[0]?.pendingOffer?.user.id).toBe("2");
    const returned = mustOk(moveToQueue(manual, "2", [0], "1", false, start - 1));
    expect(returned.queue[1]).toMatchObject({ availableAt: start, trainMinutes: 90 });
  });

  it("a verified join replaces guest availability while passive adoption preserves it", () => {
    const guest = { id: "guest_alice", name: "Alice", ign: "Alice", avatar: null };
    const room = mustOk(addGuestPlayer(makeRoom(T), guest, null, "1", false, T, [0], 30, undefined, T + 60000));
    const actor = { ...guest, id: "u_alice", verified: true, verifiedWorld: "Windia" as const };
    expect(adoptGuestSeat(room, actor, T + 1)?.state.queue[0]?.availableAt).toBe(T + 60000);
    expect(mustOk(joinQueue(room, actor, T + 1)).queue[0]?.availableAt).toBeUndefined();
    expect(mustOk(joinQueue(room, actor, T + 1, [0], undefined, T + 5000)).queue[0]?.availableAt).toBe(T + 5000);
  });

  it("formats durations concisely and stores/updates/clears trainMinutes without losing FIFO rank", () => {
    expect(formatTrainDuration(30)).toBe("~30m");
    expect(formatTrainDuration(60)).toBe("~1h");
    expect(formatTrainDuration(90)).toBe("~1h 30m");
    expect(formatTrainDuration(120)).toBe("~2h");

    let room = mustOk(joinQueue(makeRoom(T), u("2", "Two"), T, [1], 90));
    room = mustOk(joinQueue(room, u("3", "Three"), T + 10));
    expect(room.queue[0]).toMatchObject({ preferredSpots: [1], trainMinutes: 90 });

    // Update only trainMinutes while keeping spot preferences and FIFO rank
    const updated = updateQueuePreference(room, "2", undefined, T + 20, 120);
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error();
    expect(updated.visualChanged).toBe(false);
    expect(updated.state.queue[0]).toMatchObject({ preferredSpots: [1], trainMinutes: 120 });
    expect(updated.state.queue.map((q) => q.user.id)).toEqual(["2", "3"]);

    // Clear trainMinutes with null
    const cleared = mustOk(updateQueuePreference(updated.state, "2", undefined, T + 30, null));
    expect(cleared.queue[0]?.trainMinutes).toBeUndefined();
    expect(cleared.queue[0]?.preferredSpots).toEqual([1]);
  });

  it("carries trainMinutes through offer -> claim and direct seat into leavingAt", () => {
    let room = mustOk(joinQueue(makeRoom(T), u("2", "Two"), T, undefined, 120));
    room = mustOk(offerSpot(room, 0, "1", false, T + 1000));
    expect(room.spots[0]?.pendingOffer?.trainMinutes).toBe(120);
    const claimed = mustOk(claimSpot(room, 0, u("2", "Two"), false, T + 5000));
    expect(claimed.spots[0]?.leavingAt).toBe(T + 5000 + 120 * 60_000);

    // Direct seat from waitlist also pre-fills leavingAt
    const directRoom = mustOk(joinQueue(makeRoom(T), u("3", "Three"), T, undefined, 60));
    const seated = mustOk(seatOrMoveUser(directRoom, "3", 1, "1", false, T + 2000));
    expect(seated.spots[1]?.leavingAt).toBe(T + 2000 + 60 * 60_000);

    // Existing leavingAt on a seated player wins over queue trainMinutes when moving via claim
    let hop = mustOk(setSpotEta(claimed, 0, 30, "1", false, T + 6000));
    const existingEta = hop.spots[0]!.leavingAt!;
    hop = mustOk(joinQueue(hop, u("2", "Two"), T + 7000, [1], 180));
    hop = mustOk(offerSpot(hop, 1, "1", false, T + 8000, "2"));
    const moved = mustOk(claimSpot(hop, 1, u("2", "Two"), false, T + 9000));
    expect(moved.spots[1]?.leavingAt).toBe(existingEta);
  });
});

describe("reordering the waitlist", () => {
  const T = 60_000;
  const queuedRoom = () => {
    let room = makeRoom(T);
    room = mustOk(joinQueue(room, u("a", "Alice"), T + 1));
    room = mustOk(joinQueue(room, u("b", "Bob"), T + 2));
    room = mustOk(joinQueue(room, u("c", "Carol"), T + 3));
    return room;
  };

  it("moves a waitlisted player before or after another waiter", () => {
    const before = mustOk(reorderQueue(queuedRoom(), "c", "a", "before", "1", false, T + 10));
    expect(before.queue.map((q) => q.user.id)).toEqual(["c", "a", "b"]);

    const after = mustOk(reorderQueue(before, "c", "b", "after", "1", false, T + 20));
    expect(after.queue.map((q) => q.user.id)).toEqual(["a", "b", "c"]);
  });

  it("rejects non-leaders, self-reorders, and missing users", () => {
    const room = queuedRoom();
    expect(reorderQueue(room, "c", "a", "before", "a", false, T + 10).ok).toBe(false);
    expect(reorderQueue(room, "a", "a", "before", "1", false, T + 10).ok).toBe(false);
    expect(reorderQueue(room, "missing", "a", "before", "1", false, T + 10).ok).toBe(false);
  });
});

describe("leader queuing an already-seated player for another spot", () => {
  const T = 70_000;

  it("lets addGuestPlayer(spotIndex=null) queue a seated player for another spot while keeping their seat", () => {
    const base = seatCreator(makeRoom(T), T); // BabyMilo seated on spot 0
    // Trying to seat BabyMilo on spot 1 directly via addGuestPlayer is still rejected
    expect(addGuestPlayer(base, { id: "guest_babymilo", name: "BabyMilo", ign: "BabyMilo", avatar: null }, 1, "1", false, T + 10).ok).toBe(false);
    // Queuing BabyMilo for spot 1 keeps them seated on spot 0 and queues their real user entry
    const queued = mustOk(addGuestPlayer(base, { id: "guest_babymilo", name: "BabyMilo", ign: "BabyMilo", avatar: null }, null, "1", false, T + 20, [1]));
    expect(queued.spots[0]?.occupant?.id).toBe("1");
    expect(queued.queue).toHaveLength(1);
    expect(queued.queue[0]).toMatchObject({ user: { id: "1" }, preferredSpots: [1] });
    // Queuing them again for spot 2 merges [1, 2] without losing FIFO rank
    const merged = mustOk(addGuestPlayer(queued, { id: "guest_babymilo", name: "BabyMilo", ign: "BabyMilo", avatar: null }, null, "1", false, T + 30, [2]));
    expect(merged.queue).toHaveLength(1);
    expect(merged.queue[0]?.preferredSpots).toEqual([1, 2]);
  });

  it("lets moveToQueue with keepSeat=true queue a seated player for another spot without vacating", () => {
    const base = seatCreator(makeRoom(T), T);
    const queued = mustOk(moveToQueue(base, "1", [2], "1", false, T + 10, true));
    expect(queued.spots[0]?.occupant?.id).toBe("1");
    expect(queued.queue).toHaveLength(1);
    expect(queued.queue[0]).toMatchObject({ user: { id: "1" }, preferredSpots: [2] });
    // Cannot queue for their own seated spot
    expect(moveToQueue(base, "1", [0], "1", false, T + 20, true).ok).toBe(false);
  });

  it("lets addGuestPlayer(spotIndex=null) add another spot to an already-waiting unseated player without losing rank", () => {
    const base = makeRoom(T);
    const first = mustOk(addGuestPlayer(base, { id: "guest_tal1", name: "Tal1", ign: "Tal1", avatar: null }, null, "1", false, T + 10, [2]));
    const second = mustOk(addGuestPlayer(first, { id: "guest_other", name: "Other", ign: "Other", avatar: null }, null, "1", false, T + 20, [1]));
    const merged = mustOk(addGuestPlayer(second, { id: "guest_tal1", name: "Tal1", ign: "Tal1", avatar: null }, null, "1", false, T + 30, [1]));
    expect(merged.queue).toHaveLength(2);
    expect(merged.queue[0]).toMatchObject({ user: { ign: "Tal1" }, preferredSpots: [1, 2] });
  });

  it("council regressions: adoptGuestSeat migrates seat+queue atomically, addGuestPlayer protects distinct IGNs, moveToQueue guards queueOnly and merges prefs, and seated move preserves trainMinutes", () => {
    // 1. adoptGuestSeat migrates both seated occupant and queued guest entry atomically
    let room = makeRoom(T);
    room = mustOk(addGuestPlayer(room, { id: "guest_alice", name: "Alice", ign: "Alice", avatar: null }, 0, "1", false, T + 10));
    room = mustOk(addGuestPlayer(room, { id: "guest_alice", name: "Alice", ign: "Alice", avatar: null }, null, "1", false, T + 20, [1]));
    const verifiedAlice = { id: "u_alice", name: "Alice", ign: "Alice", avatar: null, verified: true, verifiedWorld: "Windia" as const };
    const adopted = adoptGuestSeat(room, verifiedAlice, T + 30)!;
    expect(adopted.ok).toBe(true);
    expect(adopted.state.spots[0]?.occupant?.id).toBe("u_alice");
    expect(adopted.state.queue[0]?.user.id).toBe("u_alice");
    // Offering spot 1 to Alice creates an offer rather than double-seating a stale guest ID
    const offered = mustOk(offerSpot(adopted.state, 1, "1", false, T + 40));
    expect(offered.spots[1]?.occupant).toBeNull();
    expect(offered.spots[1]?.pendingOffer?.user.id).toBe("u_alice");

    // 2. addGuestPlayer rejects overwriting a different unverified user in queue sharing IGN
    let dupRoom = makeRoom(T);
    dupRoom = mustOk(addGuestPlayer(dupRoom, { id: "guest_twin", name: "Twin", ign: "Twin", avatar: null }, 0, "1", false, T + 10));
    dupRoom = mustOk(joinQueue(dupRoom, { id: "web_twin", name: "Twin", ign: "Twin", avatar: null }, T + 20, [1]));
    expect(addGuestPlayer(dupRoom, { id: "guest_twin", name: "Twin", ign: "Twin", avatar: null }, null, "1", false, T + 30, [2]).ok).toBe(false);

    // 3. addGuestPlayer rejects own-spot-only & duplicate no-ops on seated players, preserves anyOtherSpot
    let seatedRoom = seatCreator(makeRoom(T), T); // 4-spot room, BabyMilo on spot 0
    seatedRoom = mustOk(addGuestPlayer(seatedRoom, { id: "guest_babymilo", name: "BabyMilo", ign: "BabyMilo", avatar: null }, null, "1", false, T + 10, [1]));
    expect(addGuestPlayer(seatedRoom, { id: "guest_babymilo", name: "BabyMilo", ign: "BabyMilo", avatar: null }, null, "1", false, T + 20, [0]).ok).toBe(false);
    expect(addGuestPlayer(seatedRoom, { id: "guest_babymilo", name: "BabyMilo", ign: "BabyMilo", avatar: null }, null, "1", false, T + 20, [1]).ok).toBe(false);
    const allOther = mustOk(addGuestPlayer(seatedRoom, { id: "guest_babymilo", name: "BabyMilo", ign: "BabyMilo", avatar: null }, null, "1", false, T + 30, [2, 3, 4]));
    expect(allOther.queue[0]?.anyOtherSpot).toBe(true);

    // 4. moveToQueue queueOnly rejects if target is seated or offered; keepSeat+mergePrefs merges instead of replacing
    expect(moveToQueue(seatedRoom, "1", [2], "1", false, T + 40, { queueOnly: true }).ok).toBe(false);
    const mergedMove = mustOk(moveToQueue(seatedRoom, "1", [2], "1", false, T + 50, { keepSeat: true, mergePrefs: true }));
    expect(mergedMove.queue[0]?.preferredSpots).toEqual([1, 2]);

    // 5. Direct seatOrMoveUser on seated waiter applies landed waiter's trainMinutes when leavingAt is unset
    const withTrain = mustOk(updateQueuePreference(seatedRoom, "1", undefined, T + 60, 90));
    const moved = mustOk(seatOrMoveUser(withTrain, "1", 1, "1", false, T + 70));
    expect(moved.spots[1]?.leavingAt).toBe(T + 70 + 90 * 60_000);

    // 6. updateQueuePreference saves trainMinutes onto an active pendingOffer if offered while prompt was open
    const offerWaiter = mustOk(joinQueue(makeRoom(T), u("2", "Bob"), T + 10, [0]));
    const offeredBob = mustOk(offerSpot(offerWaiter, 0, "1", false, T + 20));
    const savedOnOffer = mustOk(updateQueuePreference(offeredBob, "2", undefined, T + 30, 120));
    expect(savedOnOffer.spots[0]?.pendingOffer?.trainMinutes).toBe(120);

    // 7. Stale keepSeat drag rejects if player is no longer seated (never cancels offer or overwrites queue prefs)
    expect(moveToQueue(offeredBob, "2", [1], "1", false, T + 40, { keepSeat: true, mergePrefs: true }).ok).toBe(false);
    expect(moveToQueue(offerWaiter, "2", [1], "1", false, T + 40, { keepSeat: true, mergePrefs: true }).ok).toBe(false);

    // 8. Direct seated move onto an offered spot preserves pendingOffer.trainMinutes when leavingAt is unset
    let seatedOffer = seatCreator(makeRoom(T), T); // BabyMilo on spot 0
    seatedOffer = mustOk(joinQueue(seatedOffer, u("1", "BabyMilo"), T + 10, [1], 90));
    seatedOffer = mustOk(offerSpot(seatedOffer, 1, "1", false, T + 20));
    const directMoved = mustOk(seatOrMoveUser(seatedOffer, "1", 1, "1", false, T + 30));
    expect(directMoved.spots[1]?.leavingAt).toBe(T + 30 + 90 * 60_000);

    // 9. On a 2-spot custom map, an explicit single-spot queue choice does not auto-set anyOtherSpot
    const twoSpot = seatCreator(
      createRoom({
        roomId: "r2", guildId: "g1", channelId: "c1", mapSlug: "custom", mapName: "Custom 2",
        shortName: "C2", ch: 1, world: "Windia",
        spots: [{ label: "A", x: 0.2, y: 0.2 }, { label: "B", x: 0.8, y: 0.8 }],
        creator: u("1", "BabyMilo"), now: T
      }),
      T
    );
    const twoSpotQueued = mustOk(moveToQueue(twoSpot, "1", [1], "1", false, T + 10, { keepSeat: true, mergePrefs: true }));
    expect(twoSpotQueued.queue[0]?.preferredSpots).toEqual([1]);
    expect(twoSpotQueued.queue[0]?.anyOtherSpot).toBeUndefined();
  });

  it("requests Discord cover per spot with a 5-minute cooldown and rejects web-only or offered spots", () => {
    const T = 10_000_000;
    const base = makeRoom(T);

    // Web-only room (no messageId) cannot request Discord cover
    const webOnly = { ...base, channelId: "web", messageId: null, source: "web" as const };
    expect(requestCover(webOnly, 0, u("2", "Bob"), T + 10).ok).toBe(false);

    // Linked Discord board succeeds for any player on an open or occupied spot
    const linked = { ...base, messageId: "msg-1" };
    const openRes = requestCover(linked, 0, u("2", "Bob"), T + 10);
    expect(openRes.ok).toBe(true);
    if (!openRes.ok) throw new Error();
    expect(openRes.coverRequest?.isOpen).toBe(true);
    expect(openRes.coverRequest?.requesterName).toBe("Bob");
    expect(openRes.state.spots[0]?.coverRequestedAt).toBe(T + 10);
    expect(serializeRoomForWeb(openRes.state).spots[0]?.coverRequestedAt).toBe(T + 10);

    // Immediate retry on the same spot hits the 5-minute cooldown, while another spot succeeds
    const cooled = requestCover(openRes.state, 0, u("3", "Cara"), T + 60_000);
    expect(cooled.ok).toBe(false);
    if (!cooled.ok) expect(cooled.error).toContain("4m");
    expect(requestCover(openRes.state, 1, u("3", "Cara"), T + 60_000).ok).toBe(true);

    // After 5 minutes, spot 0 can request cover again
    expect(requestCover(openRes.state, 0, u("3", "Cara"), T + 10 + COVER_REQUEST_COOLDOWN_MS).ok).toBe(true);

    // Spot with a pending offer rejects cover requests
    const queued = mustOk(joinQueue(linked, u("2", "Bob"), T + 20, [0]));
    const offered = mustOk(offerSpot(queued, 0, "1", false, T + 30));
    expect(requestCover(offered, 0, u("3", "Cara"), T + 40).ok).toBe(false);
  });
});
