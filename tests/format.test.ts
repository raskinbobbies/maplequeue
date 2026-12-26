import { describe, expect, it } from "vitest";
import {
  buildAddGuestModal,
  buildBoardPayload,
  buildDiscordHelpText,
  buildEditChannelModal,
  buildEditSpotsModal,
  buildIgnRequiredPayload,
  buildLauncherOpenModal,
  buildLauncherPayload,
  buildManageAssignTargetPayload,
  buildManagePanelPayload,
  buildMovePanelPayload,
  buildRemovePanelPayload,
  countComponents,
  countTextChars,
  type DiscordComponent
} from "../src/format.ts";
import {
  addGuestPlayer,
  createRoom,
  joinQueue,
  leaveRoom,
  offerSpot,
  resolveRealRoomUserId,
  seatOrMoveUser
} from "../src/state.ts";
import { autocompletePresets, MAP_PRESETS, parseCustomPlatforms, resolvePreset } from "../src/presets.ts";
import { DISCORD_IS_COMPONENTS_V2, MAX_QUEUE, type RoomState, type UserRef } from "../src/types.ts";

const u = (id: string, name: string): UserRef => ({ id, name, avatar: null });

function actionRows(components: DiscordComponent[]): DiscordComponent[][] {
  return components.flatMap((c) => {
    const children = (c.components ?? []) as DiscordComponent[];
    return c.type === 1 ? [children] : actionRows(children);
  });
}

function mustOk<T extends { ok: boolean; state?: RoomState }>(res: T): RoomState {
  expect(res.ok).toBe(true);
  if (!res.ok || !res.state) throw new Error("Expected ok outcome");
  return res.state;
}

describe("format and Discord limits", () => {
  it("keeps worst-case 8-open-spot + 25-queue board under 40 components and 4000 chars", () => {
    const spots = parseCustomPlatforms(
      "Platform One Alpha, Platform Two Beta, Platform Three Gamma, Platform Four Delta, Platform Five Epsilon, Platform Six Zeta, Platform Seven Eta, Platform Eight Theta"
    );
    expect(spots).toHaveLength(8);
    for (const s of spots) s.note = "*".repeat(60); // worst case: every char escaped

    let room = createRoom({
      roomId: "1324567890123456789",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "Very Long Custom Grinding Map Name In Forgotten Hollow III",
      shortName: "HollowIII",
      ch: 19,
      world: "Zenith",
      spots,
      creator: u("100000000000000001", "LeaderNameLong"),
      now: 1000
    });

    for (let i = 0; i < MAX_QUEUE; i++) {
      room = mustOk(
        joinQueue(room, u(`2000000000000000${String(i).padStart(2, "0")}`, `Queuer${i}`), 2000 + i)
      );
    }
    room = mustOk(leaveRoom(room, "100000000000000001", 3000));

    // Explicitly assert we actually reached worst-case 8 open spots + 25 queued (all 8 rows have Offer #1 button!)
    expect(room.spots.every((s) => s.occupant === null)).toBe(true);
    expect(room.queue).toHaveLength(MAX_QUEUE);

    const payload = buildBoardPayload(room, { attachmentFilename: "map-r42.png" });
    expect(payload.flags).toBe(DISCORD_IS_COMPONENTS_V2);
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(countComponents(payload.components)).toBeLessThanOrEqual(40);
    expect(countTextChars(payload.components)).toBeLessThanOrEqual(4000);
    expect(payload.attachments).toEqual([{ id: 0, filename: "map-r42.png" }]);
    expect(JSON.stringify(payload.components)).toContain("<t:2:R>");
    expect(JSON.stringify(payload.components)).toContain("↑ Offer #1");

    // Offering a spot renders the 3-min pending offer + ✓ Claim Spot button
    const offered = mustOk(offerSpot(room, 0, "mod", true, 4000));
    const offeredPayload = buildBoardPayload(offered);
    expect(JSON.stringify(offeredPayload.components)).toContain("✓ Claim Spot");
    expect(countComponents(offeredPayload.components)).toBeLessThanOrEqual(40);

    // ? Help fits on every variant, including with the map image and a pending offer
    for (const state of [room, offered]) {
      for (const opts of [{}, { attachmentFilename: "map-r42.png" }]) {
        const board = buildBoardPayload(state, opts);
        const json = JSON.stringify(board.components);
        expect(json).toContain(`mq:${state.roomId}:help`);
        expect(json).toContain("Data & avatars by [ClassicRank]");
        expect(countComponents(board.components)).toBeLessThanOrEqual(40);
        expect(countTextChars(board.components)).toBeLessThanOrEqual(4000);
        for (const row of actionRows(board.components)) expect(row.length).toBeLessThanOrEqual(5);
      }
    }

    // Keeping an existing attachment also emits the MediaGallery referencing that filename
    const kept = buildBoardPayload(room, {
      keepAttachmentId: "att-99",
      keepAttachmentFilename: "map-r42.png"
    });
    expect(kept.attachments).toEqual([{ id: "att-99" }]);
    const containerChildren = (kept.components[0]?.components ?? []) as Array<{ type: number }>;
    expect(containerChildren.some((c) => c.type === 12)).toBe(true);
  });

  it("shows linked IGNs instead of Discord mentions, removes Maple Chat, and shows Claim Leader cleanly", () => {
    const dv2 = resolvePreset("dv2")!;
    let room = createRoom({
      roomId: "r1",
      guildId: "g1",
      channelId: "c1",
      mapSlug: dv2.slug,
      mapName: dv2.name,
      shortName: dv2.shortName,
      ch: 14,
      world: "Windia",
      spots: dv2.spots,
      creator: { id: "1", name: "DiscordJin", ign: "RaskinRobbi", avatar: null },
      now: 1000
    });
    room = mustOk(joinQueue(room, { id: "2", name: "DiscordAimie", ign: "AimieIGN", avatar: null }, 1100));

    const boardJson = JSON.stringify(buildBoardPayload(room).components);
    expect(boardJson).toContain("Leader: **RaskinRobbi**");
    expect(boardJson).toContain("**RaskinRobbi** 👑");
    expect(boardJson).toContain("**AimieIGN**");
    expect(boardJson).not.toContain("<@1>");
    expect(boardJson).not.toContain("<@2>");
    expect(boardJson).not.toContain("Maple Chat");
    expect(boardJson).toContain("👑 Claim Leader");
    expect(boardJson).toContain("mq:r1:claim_leader");
    expect(boardJson).toContain("mq:r1:move_menu");
    expect(boardJson).toContain("mq:r1:remove_menu");
    expect(boardJson).toContain("Map Settings");

    // Manage panel shows Claim Leader button ONLY to Admins/Mods who are not already the leader
    const leaderManage = JSON.stringify(buildManagePanelPayload(room, { isMod: true, actorId: "1" }).components);
    expect(leaderManage).not.toContain("👑 Claim Leader");
    const nonModManage = JSON.stringify(buildManagePanelPayload(room, { isMod: false, actorId: "2" }).components);
    expect(nonModManage).not.toContain("👑 Claim Leader");
    const adminManage = JSON.stringify(buildManagePanelPayload(room, { isMod: true, actorId: "99" }).components);
    expect(adminManage).toContain("👑 Claim Leader");

    // IGN-required gate includes 1-click Link My IGN button
    const gate = buildIgnRequiredPayload();
    expect(JSON.stringify(gate.components)).toContain("mq:launcher:ign");
  });

  it("allows removing every member in a full 8-seated + 25-queued Manage panel", () => {
    const spots = parseCustomPlatforms("S1, S2, S3, S4, S5, S6, S7, S8");
    let room = createRoom({
      roomId: "r9",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "Full Map",
      shortName: "Full",
      ch: 7,
      world: "Windia",
      spots,
      creator: u("s1", "Seated1"),
      now: 1000
    });
    for (let i = 2; i <= 8; i++) {
      room = mustOk(joinQueue(room, u(`s${i}`, `Seated${i}`), 1000 + i));
      room = mustOk(seatOrMoveUser(room, `s${i}`, i - 1, "s1", false, 1050 + i));
    }
    for (let i = 1; i <= MAX_QUEUE; i++) {
      room = mustOk(joinQueue(room, u(`q${i}`, `Queued${i}`), 2000 + i));
    }

    const movePanel = buildMovePanelPayload(room)!;
    expect(movePanel.allowed_mentions).toEqual({ parse: [] });
    expect(movePanel.components.length).toBe(1);
    const assignSel = (movePanel.components[0]?.components as Array<{ custom_id: string; options: unknown[] }>)[0]!;
    expect(assignSel.custom_id).toBe("mq:r9:assign_user");
    expect(assignSel.options).toHaveLength(25);

    const removePanel = buildRemovePanelPayload(room)!;
    expect(removePanel.allowed_mentions).toEqual({ parse: [] });
    expect(removePanel.components.length).toBe(2);
    const rmSeat = (removePanel.components[0]?.components as Array<{ custom_id: string; options: unknown[] }>)[0]!;
    const rmQ = (removePanel.components[1]?.components as Array<{ custom_id: string; options: unknown[] }>)[0]!;
    expect(rmSeat.custom_id).toBe("mq:r9:rmseat");
    expect(rmSeat.options).toHaveLength(8);
    expect(rmQ.custom_id).toBe("mq:r9:rmq");
    expect(rmQ.options).toHaveLength(25);

    const panel = buildManagePanelPayload(room);
    expect(panel.allowed_mentions).toEqual({ parse: [] });
    expect(panel.components.length).toBe(2); // leadsel + map settings button row

    // Step-2 Assign/Swap panel for a seated player offers swapping with the other 7 spots
    const moveSub = buildManageAssignTargetPayload(room, "s1");
    expect(moveSub).not.toBeNull();
    expect(JSON.stringify(moveSub!.components)).toContain(`mq:r9:seat_to:${room.publicAliases!["s1"]}`);

    const modal = buildEditChannelModal(room.roomId, room.ch);
    expect(modal.type).toBe(9);
    expect(modal.data.custom_id).toBe("mq:r9:editch_modal");

    const spotsModal = buildEditSpotsModal(room);
    expect(spotsModal.type).toBe(9);
    expect(spotsModal.data.custom_id).toBe("mq:r9:editspots_modal");
    expect(JSON.stringify(spotsModal.data.components)).toContain("S1@");

    // In-game guests render bold IGN (never broken <@guest_...>) and + Add IGN modal works
    const dv2 = resolvePreset("dv2")!;
    let gRoom = createRoom({
      roomId: "rg",
      guildId: "g1",
      channelId: "c1",
      mapSlug: dv2.slug,
      mapName: dv2.name,
      shortName: dv2.shortName,
      ch: 5,
      world: "Windia",
      spots: dv2.spots,
      creator: u("1", "Lead"),
      now: 1000
    });
    gRoom = mustOk(
      addGuestPlayer(
        gRoom,
        { id: "guest_asianeu", name: "Asianeu", avatar: null, ign: "Asianeu" },
        1,
        "1",
        false,
        1100
      )
    );
    const gBoardJson = JSON.stringify(buildBoardPayload(gRoom).components);
    expect(gBoardJson).toContain("**Asianeu** _(in-game)_");
    expect(gBoardJson).not.toContain("<@guest_asianeu>");
    const addModal = buildAddGuestModal(gRoom);
    expect(addModal.type).toBe(9);
    expect(addModal.data.custom_id).toBe("mq:rg:addign_modal");

    const choices = autocompletePresets("rotting");
    expect(choices[0]?.value).toBe("rotting2");

    // Active occupied spots include seated relative timestamps; closed boards omit timers
    const activeBoard = buildBoardPayload(room);
    expect(JSON.stringify(activeBoard.components)).toContain("<t:1:R>");
    const closedBoard = buildBoardPayload({ ...room, status: "closed" });
    expect(JSON.stringify(closedBoard.components)).not.toContain(":R>");

    // Launcher card & modals respect Discord V2 and title limits
    const launcher = buildLauncherPayload();
    expect(launcher.flags).toBe(DISCORD_IS_COMPONENTS_V2);
    expect(countComponents(launcher.components)).toBeLessThanOrEqual(40);
    expect(countTextChars(launcher.components)).toBeLessThanOrEqual(4000);
    const launcherStr = JSON.stringify(launcher.components);
    expect(launcherStr).toContain("mq:launcher:pick");
    expect(launcherStr).toContain("mq:launcher:custom");
    expect(launcherStr).toContain("mq:launcher:help");
    for (const row of actionRows(launcher.components)) expect(row.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(activeBoard.components)).toContain("? Help");
    expect(JSON.stringify(closedBoard.components)).not.toContain("? Help");

    // Guide stays short and never unfurls embeds
    const help = buildDiscordHelpText();
    expect(help.length).toBeLessThanOrEqual(1800);
    expect(help).not.toMatch(/\]\(https?:|(^|\s)https?:/);
    for (const preset of MAP_PRESETS) {
      const m = buildLauncherOpenModal(preset);
      expect(m.type).toBe(9);
      expect(m.data.custom_id).toBe(`mq:launcher:open_modal:${preset.slug}`);
      expect(m.data.title.length).toBeLessThanOrEqual(45);
    }
    const customModal = buildLauncherOpenModal(null);
    expect(customModal.type).toBe(9);
    expect(customModal.data.custom_id).toBe("mq:launcher:open_modal:custom");
    expect(customModal.data.components).toHaveLength(4);
  });
});

describe("spot notes on the board card", () => {
  const room = (notes: Array<string | null>) =>
    createRoom({
      roomId: "1324567890123456789",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "Custom",
      shortName: "C",
      ch: 1,
      world: "Windia",
      spots: notes.map((note, i) => ({ label: `P${i + 1}`, x: 0.5, y: 0.5, note })),
      creator: u("1", "Lead"),
      now: 1000
    });
  const text = (state: RoomState) => JSON.stringify(buildBoardPayload(state).components);

  it("renders non-empty notes under occupied, open and offered rows and hides blanks", () => {
    let state = room(["Rec. Lv 55+", "Cleric preferred", "  ", null]);
    state = mustOk(joinQueue(state, u("2", "Waiter"), 2000));
    const board = text(state);
    expect(board).toContain("\\n-# *Rec. Lv 55+*");
    expect(board).toContain("\\n-# *Cleric preferred*");
    expect(board.match(/-# /g)).toHaveLength(2);

    const offered = mustOk(offerSpot(state, 1, "1", false, 3000));
    expect(text(offered)).toContain("-# *Cleric preferred*");
  });

  it("neutralizes markdown, mentions, links and backticks", () => {
    const board = buildBoardPayload(room(["`**a** @everyone <@5> [x](https://e.vil)`"]));
    const row = JSON.stringify(board.components);
    expect(row).not.toContain("`");
    expect(row).not.toContain("@everyone");
    expect(row).not.toContain("://e.vil");
    expect(row).not.toContain("**a**");
    expect(board.allowed_mentions).toEqual({ parse: [] });
  });
});

describe("Discord select menus", () => {
  it("never carry raw web or Discord user ids, only aliases the room can resolve", () => {
    const preset = resolvePreset("pd3")!;
    let room = createRoom({
      roomId: "r1",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 1,
      world: "Windia",
      spots: preset.spots,
      creator: u("web_secretleader", "Lead"),
      now: 1000
    });
    room = mustOk(joinQueue(room, u("web_secretqueued", "Waiting"), 1001));
    room = mustOk(joinQueue(room, u("123456789012", "Seated"), 1002));
    room = mustOk(seatOrMoveUser(room, "123456789012", 1, "web_secretleader", false, 1003));
    room = mustOk(joinQueue(room, u("web_secretoffered", "Offered"), 1004));
    room = mustOk(offerSpot(room, 2, "web_secretleader", false, 1005, "web_secretoffered"));

    const panels = [
      buildMovePanelPayload(room),
      buildRemovePanelPayload(room),
      buildManagePanelPayload(room, { actorId: "web_secretleader" }),
      buildManageAssignTargetPayload(room, "web_secretqueued"),
      buildManageAssignTargetPayload(room, "web_secretoffered"),
      buildManageAssignTargetPayload(room, "123456789012")
    ];
    const selects = panels.flatMap((panel) =>
      JSON.stringify(panel!.components).match(/"(?:value|custom_id)":"[^"]*"/g)!
    );
    expect(selects.join()).not.toMatch(/web_secret|123456789012/);
    for (const id of ["web_secretqueued", "web_secretoffered", "123456789012"]) {
      const alias = room.publicAliases![id]!;
      expect(selects.join()).toContain(alias);
      expect(resolveRealRoomUserId(room, alias)).toBe(id);
    }
  });
});
