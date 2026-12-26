import { describe, expect, it } from "vitest";
import {
  addGuestPlayer,
  adoptGuestSeat,
  canManageRoom,
  claimLeader,
  claimSpot,
  closeRoom,
  createRoom,
  editChannel,
  editSpots,
  expirePendingOffers,
  expireRoom,
  isRoomLeader,
  moveToQueue,
  stepDownLeader,
  joinQueue,
  leaveRoom,
  offerSpot,
  passLeader,
  removeUser,
  seatOrMoveUser,
  serializeRoomForWeb,
  setSpotEta,
  updateQueuePreference
} from "../src/state.ts";
import { resolvePreset } from "../src/presets.ts";
import { MAX_QUEUE, OFFER_TTL_MS, type PresetSpot, type RoomState, type UserRef } from "../src/types.ts";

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

describe("room state machine (leader-only + 3m soft claim)", () => {
  it("seats creator as Leader, always queues regular players FIFO, and respects #6/#7 visual boundary", () => {
    let room = makeRoom(1000);
    expect(room.spots).toHaveLength(5); // PD3 has 5 spots (Top, Mid-Right, Lower, Bot-Left, Bot-Right)
    expect(room.spots[0]?.occupant?.id).toBe("1");
    expect(room.leaderId).toBe("1");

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

  it("enforces Leader-only offers, 3-min soft claim, outsider rejection, pass via leave, and auto-expiry", () => {
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    room = mustOk(joinQueue(room, u("3", "Cipro"), 1200));

    // Non-leader cannot offer spots
    expect(offerSpot(room, 1, "2", false, 1300).ok).toBe(false);
    expect(offerSpot(room, 1, "3", false, 1300).ok).toBe(false);

    // Leader offers Spot 2 to Waitlist #1 (Aimie) -> enters 3m pendingOffer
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

    // Aimie claims Spot 2 within 3 minutes -> seated!
    room = mustOk(claimSpot(room, 1, u("2", "Aimie"), false, 2200));
    expect(room.spots[1]?.pendingOffer).toBeNull();
    expect(room.spots[1]?.occupant?.id).toBe("2");

    // Leader offers Spot 3 to Cipro, then Cipro does not claim before 3m -> expires automatically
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
    let room = makeRoom(1000);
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
    let room = makeRoom(1000);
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
    let room = makeRoom(1000);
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

    // Offering Spot 3 to waitlisted guest2 seats immediately (no 3m Discord claim or ping)
    const offeredGuest = offerSpot(room, 2, "1", false, 1400);
    expect(offeredGuest.ok).toBe(true);
    if (offeredGuest.ok) {
      expect(offeredGuest.promoted).toBeUndefined();
      expect(offeredGuest.state.spots[2]?.occupant?.id).toBe("guest_randy");
      expect(offeredGuest.state.spots[2]?.pendingOffer).toBeNull();
      room = offeredGuest.state;
    }

    // Leadership can NEVER be passed to a non-Discord guest, nor auto-passed on Leader leave
    expect(passLeader(room, "guest_asianeu", "1", false, 1500).ok).toBe(false);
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

  it("allows Discord Admins/Mods to claim Party Leader and blocks non-admins", () => {
    let room = makeRoom(1000);
    const nonMod = claimLeader(room, { id: "2", name: "Player2", ign: "Zemii", avatar: null }, false, 1100);
    expect(nonMod.ok).toBe(false);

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
    expect(passLeader(room, "guest_bobopotato", "web_lead", false, 1150).ok).toBe(false);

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
      { id: "web_bobo", name: "BoboPotato", ign: "BoboPotato", avatar: null, verified: true },
      1300
    );
    expect(adopted?.ok).toBe(true);
    room = adopted!.state;
    expect(room.spots[1]?.occupant?.id).toBe("web_bobo");
    expect(room.spots[1]?.occupant?.verified).toBe(true);
    expect(room.spots[1]?.seatedAt).toBe(1100);

    // Now the leader CAN pass leadership to BoboPotato!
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
    let room = makeRoom(1000);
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
    expect(claimLeader(room, u("2", "Aimie"), false, 1400).ok).toBe(false);
    room = mustOk(stepDownLeader(room, "1", false, 1500));
    expect(room.leaderId).toBeNull();
    expect(room.leader).toBeNull();
    expect(canManageRoom(room, "1", false)).toBe(false);
    expect(claimLeader(room, u("77", "Outsider"), false, 1600).ok).toBe(false);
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
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, u("2", "Aimie"), 1100));
    room = mustOk(joinQueue(room, u("3", "Zed"), 1150));
    room = mustOk(seatOrMoveUser(room, "3", 0, "1", false, 1200));
    expect(room.spots[0]?.occupant?.id).toBe("3");
    expect(room.queue.map((q) => q.user.id)).toEqual(["1", "2"]);
    expect(room.leaderId).toBe("1");

    expect(moveToQueue(room, "3", [1], "2", false, 1300).ok).toBe(false);
    room = mustOk(moveToQueue(room, "3", [1], "1", false, 1300));
    expect(room.spots[0]?.occupant).toBeNull();
    expect(room.queue.at(-1)).toMatchObject({ user: { id: "3" }, preferredSpots: [1] });
    room = mustOk(moveToQueue(room, "2", [2], "1", false, 1400));
    expect(room.queue[1]).toMatchObject({ user: { id: "2" }, preferredSpots: [2] });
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
  it("keeps an offered Leader's proof when they claim from an unverified session", () => {
    const proven = { ign: "Alpha", verified: true, verifiedWorld: "Windia" as const };
    let room = makeRoom(1000);
    room = mustOk(joinQueue(room, { ...u("2", "A"), ...proven }, 1100));
    room = mustOk(offerSpot(room, 1, "1", false, 1200, "2"));
    room = mustOk(claimLeader(room, { ...u("2", "A"), ...proven }, true, 1300));
    room = mustOk(claimSpot(room, 1, { ...u("2", "A"), ign: "Alpha" }, false, 1400));
    expect(room.spots[1]?.occupant).toMatchObject(proven);
    expect(room.leader).toMatchObject(proven);
    expect(canManageRoom(room, { id: "other", ...proven }, false)).toBe(true);
  });
});

describe("leaving ETA", () => {
  const T = 1_000_000;
  const eta = (room: RoomState, spot: number, minutes: number | null = 30, actor = "1") =>
    mustOk(setSpotEta(room, spot, minutes, actor, false, T));
  /** Leader "1" on spot 0, "2" on spot 1. */
  const duo = () => mustOk(seatOrMoveUser(mustOk(joinQueue(makeRoom(T), u("2", "Two"), T)), "2", 1, "1", false, T));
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
        error: "Only the seated player, Leader, or a Mod can set a leaving ETA."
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
