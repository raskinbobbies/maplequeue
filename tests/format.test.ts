import { parseCustomId } from "../src/discord-security.ts";
import { passLeader, removeUser, stepDownLeader } from "../src/state.ts";
import { buildLeaveChoicePayload, buildQueuePreferencePayload } from "../src/format.ts";
import { describe, expect, it } from "vitest";
import {
  buildAddGuestModal,
  buildBoardPayload,
  buildDiscordHelpText,
  buildEtaPanelPayload,
  buildEditChannelModal,
  buildEditSpotsModal,
  buildIgnRequiredPayload,
  buildLauncherOpenModal,
  buildLauncherPayload,
  buildLeaderRequestPayload,
  buildLeaderToolsPayload,
  buildPlayerListPayload,
  buildPlayerPanelPayload,
  buildManagePanelPayload,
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
  seatOrMoveUser,
  serializeRoomForWeb,
  setSpotEta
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

function seatCreator(room: RoomState, now = room.createdAt): RoomState {
  if (!room.leader) throw new Error("Expected creator leader");
  const queued = mustOk(joinQueue(room, room.leader, now));
  return mustOk(seatOrMoveUser(queued, room.leader.id, 0, room.leader.id, false, now));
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

    // Explicitly assert we actually reached worst-case 8 open spots + 25 queued (all 8 rows have Offer #1 button!)
    expect(room.spots.every((s) => s.occupant === null)).toBe(true);
    expect(room.queue).toHaveLength(MAX_QUEUE);

    const payload = buildBoardPayload(room, { attachmentFilename: "map-r42.png" });
    expect(payload.flags).toBe(DISCORD_IS_COMPONENTS_V2);
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(countComponents(payload.components)).toBeLessThanOrEqual(40);
    expect(countTextChars(payload.components)).toBeLessThanOrEqual(4000);
    expect(payload.attachments).toEqual([{ id: 0, filename: "map-r42.png" }]);
    expect(JSON.stringify(payload.components)).toContain(" waiting");
    expect(JSON.stringify(payload.components)).toContain("Offer to ");

    // Offering a spot renders the 5-min pending offer + ✓ Claim Spot button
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
    expect(kept.attachments).toEqual([{ id: "att-99", filename: "map-r42.png" }]);
    const containerChildren = (kept.components[0]?.components ?? []) as Array<{ type: number }>;
    expect(containerChildren.some((c) => c.type === 12)).toBe(true);
  });

  it("shows linked IGNs instead of Discord mentions, removes Maple Chat, and shows Claim Leader cleanly", () => {
    const dv2 = resolvePreset("dv2")!;
    let room = seatCreator(
      createRoom({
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
      }),
      1000
    );
    room = mustOk(joinQueue(room, { id: "2", name: "DiscordAimie", ign: "AimieIGN", avatar: null }, 1100));

    const boardJson = JSON.stringify(buildBoardPayload(room).components);
    expect(boardJson).toContain("👑 **RaskinRobbi**");
    expect(boardJson.indexOf("👑 **RaskinRobbi**")).toBeLessThan(boardJson.indexOf("**1 ·"));
    expect(boardJson).toContain("**RaskinRobbi** 👑");
    expect(boardJson).toContain("**AimieIGN**");
    expect(boardJson).not.toContain("<@1>");
    expect(boardJson).not.toContain("<@2>");
    expect(boardJson).not.toContain("Maple Chat");
    expect(boardJson).toContain("Open in Web");
    expect(boardJson).not.toContain("📌 Bump");
    expect(boardJson).toContain("mq:r1:open_web");
    expect(boardJson).toContain("mq:r1:leader_tools");
    expect(boardJson).not.toContain("Claim Leader");
    expect(boardJson).toContain("Party Tools");

    // Manage panel shows Claim Leader button ONLY to Admins/Mods who are not already the leader
    const leaderManage = JSON.stringify(buildManagePanelPayload(room, { isMod: true, actor: "1" }).components);
    expect(leaderManage).not.toContain("👑 Claim Leader");
    const nonModManage = JSON.stringify(buildManagePanelPayload(room, { isMod: false, actor: "2" }).components);
    expect(nonModManage).not.toContain("👑 Claim Leader");
    const adminManage = JSON.stringify(buildManagePanelPayload(room, { isMod: true, actor: "99" }).components);
    expect(adminManage).toContain("👑 Claim Leader");

    // IGN-required gate includes 1-click Link My IGN button
    const gate = buildIgnRequiredPayload();
    expect(JSON.stringify(gate.components)).toContain("mq:launcher:ign");
  });

  it("allows removing every member in a full 8-seated + 25-queued Manage panel", () => {
    const spots = parseCustomPlatforms("S1, S2, S3, S4, S5, S6, S7, S8");
    let room = seatCreator(
      createRoom({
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
      }),
      1000
    );
    for (let i = 2; i <= 8; i++) {
      room = mustOk(joinQueue(room, u(`s${i}`, `Seated${i}`), 1000 + i));
      room = mustOk(seatOrMoveUser(room, `s${i}`, i - 1, "s1", false, 1050 + i));
    }
    for (let i = 1; i <= MAX_QUEUE; i++) {
      room = mustOk(joinQueue(room, u(`q${i}`, `Queued${i}`), 2000 + i));
    }

    const list = buildPlayerListPayload(room)!;
    expect(list.allowed_mentions).toEqual({ parse: [] });
    expect(JSON.stringify(list.components.at(-1))).toContain("mq:r9:addign");
    const selects = list.components.slice(0, -1).map(
      (row) => (row.components as Array<{ custom_id: string; options: unknown[] }>)[0]!
    );
    // 33 players spill into a second select so nobody is unreachable
    expect(selects.map((sel) => sel.custom_id)).toEqual(["mq:r9:mp_pick", "mq:r9:mp_more"]);
    expect(selects.map((sel) => sel.options.length)).toEqual([25, 8]);

    const panel = buildManagePanelPayload(room);
    expect(panel.allowed_mentions).toEqual({ parse: [] });
    expect(panel.components.length).toBe(2); // leadsel + map settings button row

    // Step 2 for a seated player offers swapping with the other 7 spots
    const sub = buildPlayerPanelPayload(room, "s1")!;
    expect(JSON.stringify(sub.components)).toContain(`mq:r9:mp_seat:${room.publicAliases!["s1"]}`);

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
    expect(gBoardJson).toContain("**Asianeu**");
    expect(gBoardJson).not.toContain("<@guest_asianeu>");
    const addModal = buildAddGuestModal(gRoom);
    expect(addModal.type).toBe(9);
    expect(addModal.data.custom_id).toBe("mq:rg:addign_modal");
    expect(addModal.data.components[2]).toMatchObject({
      type: 18, component: { type: 3, custom_id: "start", min_values: 0, required: false }
    });
    expect(addModal.data.components[3]).toMatchObject({
      type: 18,
      component: {
        type: 3, custom_id: "train", min_values: 0, required: false,
        options: expect.arrayContaining([{ label: "1h 30m", value: "90" }])
      }
    });

    const choices = autocompletePresets("rotting");
    expect(choices[0]?.value).toBe("rotting2");

    // Active occupied spots include compact seated durations; closed boards omit timers
    const activeBoard = buildBoardPayload(room);
    expect(JSON.stringify(activeBoard.components)).toContain(" seated");
    const closedBoard = buildBoardPayload({ ...room, status: "closed" });
    expect(JSON.stringify(closedBoard.components)).not.toContain(" seated");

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
    expect(board.match(/-# \*/g)).toHaveLength(2);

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
      buildPlayerListPayload(room),
      buildManagePanelPayload(room, { actor: "web_secretleader" }),
      buildPlayerPanelPayload(room, "web_secretqueued"),
      buildPlayerPanelPayload(room, "web_secretoffered"),
      buildPlayerPanelPayload(room, "123456789012")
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

describe("unified board and Manage Players panel", () => {
  const room8 = () =>
    createRoom({
      roomId: "r8",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "M".repeat(56),
      shortName: "M",
      ch: 40,
      world: "Windia",
      spots: parseCustomPlatforms("S1, S2, S3, S4, S5, S6, S7, S8"),
      creator: u("100000000000000001", "Lead"),
      now: 1000
    });
  const buttons = (state: ReturnType<typeof room8>) => {
    const rows = (buildBoardPayload(state).components[0]!.components as Array<{ type: number; components: Array<{ label: string }> }>)
      .filter((c) => c.type === 1);
    expect(rows).toHaveLength(1);
    return rows[0]!.components.map((b) => b.label);
  };

  it("shows a single clean board row, swapping Help for Claim Leader when vacant, with Party Tools hub", () => {
    const room = room8();
    expect(buttons(room)).toEqual(["+ Join Queue", "Leave", "🌐 Open in Web", "Party Tools", "? Help"]);
    const boardJson = JSON.stringify(buildBoardPayload(room).components);
    expect(boardJson).not.toContain(":addign");
    expect(boardJson).toContain(":open_web");
    expect(boardJson).not.toContain("mq:r8:cover:0");
    expect(JSON.stringify(buildLeaderToolsPayload(room))).toContain("Request Cover");
    expect(buttons(mustOk(stepDownLeader(room, "100000000000000001", false, 2000)))[4]).toBe("👑 Claim Leader");

    const tools = buildLeaderToolsPayload(room);
    const toolLabels = (tools.components[0]!.components as Array<{ label: string; custom_id: string }>).map(
      (b) => [b.label, b.custom_id]
    );
    expect(toolLabels).toEqual([
      ["+ Add Player", "mq:r8:addign"],
      ["Set leave time", "mq:r8:lt_eta"],
      ["Map Settings", "mq:r8:lt_manage"],
      ["Manager Code", "mq:r8:manager_share"]
    ]);

    const settings = JSON.stringify(
      buildManagePanelPayload(room, { actor: "100000000000000001", showBack: true }).components
    );
    expect(settings).toContain("Step Down");
    expect(settings).toContain("↓ Bump");
    expect(settings).toContain("mq:r8:lt_back");
  });

  it("indents spot waiters, ranks Any waiters on each platform and keeps the Leader in the header", () => {
    let room = room8();
    room = mustOk(joinQueue(room, u("100000000000000002", "Anyone"), 2000));
    room = mustOk(joinQueue(room, u("100000000000000003", "Picky"), 3000, [1]));
    room.spots[1]!.note = "Priest / HS spot";
    const json = JSON.stringify(buildBoardPayload(room, {}, 123000).components);
    expect(json).toContain("👑 <@100000000000000001>");
    expect(json).toContain("> ↳ `#2` <@100000000000000003> · 2m waiting");
    expect(json).toContain("Offer to Anyone");
    expect(json.match(/<@100000000000000002>/g)).toHaveLength(8);
    expect(json).not.toContain("in-game");
    const picker = JSON.stringify(buildQueuePreferencePayload(room, "x").components);
    expect(picker).toContain("Open · Priest / HS spot");
  });

  it("stays within 40 components and 4000 characters on a crowded 8-spot board", () => {
    let room = room8();
    for (let i = 0; i < 8; i++) {
      room.spots[i]!.note = "*".repeat(60);
      room.spots[i]!.label = "L".repeat(24);
    }
    for (let i = 0; i < MAX_QUEUE; i++) {
      const id = String(200000000000000000n + BigInt(i));
      const prefs = i < 10 ? [] : [0, 1, 2, 3, 4, 5, 6];
      room = mustOk(joinQueue(room, { ...u(id, "W"), ign: `Waiter${"x".repeat(6)}${i}`, verified: true }, 1_700_000_000_000, prefs));
    }
    const count = (v: unknown): [number, number] => {
      if (Array.isArray(v)) return v.map(count).reduce((a, b) => [a[0] + b[0], a[1] + b[1]], [0, 0]);
      if (!v || typeof v !== "object") return [0, 0];
      const n = v as Record<string, unknown>;
      const [c, t] = count([n.components, n.accessory]);
      return [c + (typeof n.type === "number" ? 1 : 0), t + (typeof n.content === "string" ? n.content.length : 0)];
    };
    const [components, chars] = count(buildBoardPayload(room, { attachmentFilename: "m.png" }).components);
    expect(components).toBeLessThanOrEqual(40);
    expect(chars).toBeLessThanOrEqual(4000);
  });

  // Clock labels with zero, one and two minute digits can select different waiter limits.
  it.each([0, 5, 58])("keeps eight pre-offers and Claim buttons within limits at minute %i", (minute) => {
    let room = room8();
    for (let i = 0; i < 8; i++) {
      const seated = `3000000000000000${i}0`;
      const next = `4000000000000000${i}0`;
      room.spots[i]!.label = "L".repeat(24);
      room.spots[i]!.note = "*".repeat(60);
      room.spots[i]!.occupant = { id: seated, name: "Abcdefghijklm", avatar: null };
      room.spots[i]!.seatedAt = 2000;
      room.spots[i]!.leavingAt = 9000;
      room = mustOk(joinQueue(room, u(next, `Next${i}`), 3000 + i));
      room = mustOk(offerSpot(room, i, "100000000000000001", false, 4000, next));
    }
    for (let i = 0; i < MAX_QUEUE; i++) {
      room = mustOk(joinQueue(room, u(String(500000000000000000n + BigInt(i)), `W${i}`), 5000, i < 10 ? [] : [i % 8]));
    }
    const now = Date.UTC(2027, 0, 2, 9, minute, 30);
    const payload = buildBoardPayload(room, { attachmentFilename: "m.png" }, now);
    const text = JSON.stringify(payload.components);
    expect(text.match(/✓ Claim Spot"/g)).toHaveLength(8);
    expect(text).toContain("<@300000000000000000>");
    expect(text).toContain("↳ ⏳ Offered to <@400000000000000000>");
    expect(text).not.toContain("↑ Offer #1");
    expect(countComponents(payload.components)).toBeLessThanOrEqual(40);
    expect(countTextChars(payload.components)).toBeLessThanOrEqual(4000);
  });

  it("bolds a verified player's IGN once in the pre-offer line", () => {
    const next = "100000000000000002";
    let room = mustOk(joinQueue(seatCreator(room8()), { id: next, name: "Waiter", ign: "Zemii", avatar: null, verified: true, verifiedWorld: "Windia" }, 2000));
    room = mustOk(offerSpot(room, 0, "100000000000000001", false, 3000, next));
    const text = JSON.stringify(buildBoardPayload(room).components);
    expect(text).toContain("Offered to **Zemii** ✓ ·");
    expect(text).not.toContain("****");
  });

  it("shows no expiry for manual guest offers before and after a seat opens", () => {
    const lead = "100000000000000001";
    const guest = u("guest_oak", "Oak");
    let room = mustOk(addGuestPlayer(seatCreator(room8()), guest, null, lead, false, 2000));
    expect(JSON.stringify(buildPlayerPanelPayload(room, guest.id))).toContain("no expiry");
    room = mustOk(offerSpot(room, 0, lead, false, 3000, guest.id));
    expect(serializeRoomForWeb(room).spots[0]?.pendingOffer?.expiresAt).toBeNull();
    for (const state of [room, mustOk(leaveRoom(room, lead, 4000, "seat"))]) {
      const board = JSON.stringify(buildBoardPayload(state).components);
      expect(board).toContain("No expiry");
      expect(board).toContain("✓ Claim Spot");
      expect(board).not.toContain("expires <t:");
    }
  });

  it("lets Manage Players offer an occupied spot and cancel only the offer", () => {
    let room = mustOk(joinQueue(seatCreator(room8()), u("100000000000000002", "Waiter"), 2000));
    const waiting = JSON.stringify(buildPlayerPanelPayload(room, "100000000000000002")!.components);
    expect(waiting).toContain("mp_hand");
    expect(waiting).toContain("Occupant stays until the offer is claimed");
    room = mustOk(offerSpot(room, 0, "100000000000000001", false, 3000, "100000000000000002"));
    const offered = JSON.stringify(buildPlayerPanelPayload(room, "100000000000000002")!.components);
    expect(offered).toContain("Cancel Offer");
    expect(offered).not.toContain("mp_hand");
  });

  it("offers every action for a picked player", () => {
    let room = seatCreator(room8());
    room = mustOk(joinQueue(room, u("100000000000000002", "Waiter"), 2000));
    const waiting = JSON.stringify(buildPlayerPanelPayload(room, "100000000000000002")!.components);
    for (const text of ["mp_seat", "mp_queue", "mp_lead", "mp_remove", "mp_back", "1 · S1 (Lead)", "2 · S2 (Open)", "Any Spot", "Queue: 2 · S2"]) {
      expect(waiting).toContain(text);
    }
    expect(waiting).not.toContain("mp_off");
    expect(waiting).not.toContain("100000000000000002");
    const leader = JSON.stringify(buildPlayerPanelPayload(room, "100000000000000001")!.components);
    expect(leader).toContain("Vacate Spot");
    expect(leader).not.toContain("mp_lead");
  });
});

describe("leaving ETA on Discord", () => {
  const NOW = 1_700_000_000_000;
  const make = () =>
    seatCreator(
      createRoom({
        roomId: "r8",
        guildId: "g1",
        channelId: "c1",
        mapSlug: "custom",
        mapName: "M".repeat(56),
        shortName: "M",
        ch: 40,
        world: "Windia",
        spots: parseCustomPlatforms("S1, S2, S3, S4, S5, S6, S7, S8"),
        creator: u("100000000000000001", "Lead"),
        now: NOW
      }),
      NOW
    );

  it("shows the countdown on the card and a short ETA in the queue picker", () => {
    const room = mustOk(setSpotEta(make(), 0, 25, "100000000000000001", false, NOW));
    const card = JSON.stringify(buildBoardPayload(room, {}, NOW).components);
    expect(card).toContain(`<1m seated\\n　🟠 Leaving <t:${NOW / 1000 + 1500}:t> · 25m left`);
    const picker = (now: number) =>
      JSON.stringify(buildQueuePreferencePayload(room, "x", [], undefined, now).components);
    expect(picker(NOW)).toContain("Occupied by Lead · leaving in ~25m");
    expect(picker(NOW + 25 * 60_000 - 1000)).toContain("leaving in ~1m");
    const planned = NOW + 25 * 60_000;
    expect(picker(planned)).toContain("due now");
    expect(picker(planned + 59_999)).toContain("<1m over");
    expect(picker(planned + 60_000)).toContain("1m over");
    expect(picker(planned + 3_599_999)).toContain("59m over");
    expect(picker(planned + 60 * 60_000)).toContain("1h over");
    expect(picker(planned + 65 * 60_000)).toContain("1h 5m over");
  });

  it("gates the panel to the occupant or a manager", () => {
    let room = make();
    expect(buildEtaPanelPayload(room, "999", false)).toContain("Only seated players");
    const own = buildEtaPanelPayload(room, "100000000000000001", false);
    if (typeof own === "string") throw new Error(own);
    expect(own.components).toHaveLength(1);
    const json = JSON.stringify(own.components);
    const lead = resolveRealRoomUserId(room, /eta_set:0_15_(p_[0-9a-f]+)/.exec(json)![1]!);
    expect(lead).toBe("100000000000000001");
    for (const arg of ["0_15_", "0_30_", "0_60_", "0_120_", "0_0_"]) expect(json).toContain(`mq:r8:eta_set:${arg}p_`);

    room = mustOk(addGuestPlayer(room, { id: "guest_bob", name: "Bob", avatar: null, ign: "Bob" }, 1, "100000000000000001", false, NOW));
    const manager = buildEtaPanelPayload(room, "999", true, 1);
    if (typeof manager === "string") throw new Error(manager);
    expect(manager.components).toHaveLength(2);
    expect(manager.content).toContain("Spot 2 · S2** (**Bob**)");
    expect(JSON.stringify(manager.components)).toContain("mq:r8:eta_pick");
    room.spots.forEach((s) => (s.occupant = null));
    expect(buildEtaPanelPayload(room, "999", true)).toBe("No one is seated on a platform yet.");
  });

  it("adds an ETA selector to Manage Players for seated players only", () => {
    let room = make();
    room = mustOk(joinQueue(room, u("100000000000000002", "Waiter"), NOW));
    const seated = buildPlayerPanelPayload(room, "100000000000000001")!;
    expect(seated.components).toHaveLength(4);
    expect(JSON.stringify(seated.components)).toContain("mp_eta");
    expect(JSON.stringify(buildPlayerPanelPayload(room, "100000000000000002")!.components)).not.toContain("mp_eta");
  });

  it("stays within 40 components and 4000 characters for every 8-spot occupancy pattern", () => {
    let base = make();
    for (let i = 0; i < MAX_QUEUE; i++) {
      base = mustOk(joinQueue(base, u(String(200000000000000000n + BigInt(i)), `W${i}`), NOW, i < 10 ? [] : [i % 8]));
    }
    const lead = base.spots[0]!.occupant!;
    for (const spot of base.spots) {
      spot.label = "L".repeat(24);
      spot.note = "*".repeat(60);
    }
    for (const queue of [base.queue, []]) {
      // Each spot is open, occupied or offered
      for (let mask = 0; mask < 3 ** 8; mask++) {
        const spots = base.spots.map((s, i) => {
          const kind = Math.floor(mask / 3 ** i) % 3;
          return {
            ...s,
            occupant: kind === 1 ? { ...lead, ign: "Abcdefghijklm", verified: true } : null,
            seatedAt: kind === 1 ? NOW : null,
            leavingAt: kind === 1 ? NOW + 60_000 : null,
            pendingOffer: kind === 2 ? { user: lead, offeredAt: NOW, expiresAt: NOW + 1000 } : null
          };
        });
        const pendingLeaderClaim = {
          requester: { ...lead, ign: "Abcdefghijklm" },
          requestedAt: NOW,
          expiresAt: NOW + 60_000
        };
        const payload = buildBoardPayload(
          { ...base, spots, queue, pendingLeaderClaim },
          { attachmentFilename: "m.png" }
        );
        expect(countComponents(payload.components)).toBeLessThanOrEqual(40);
        expect(countTextChars(payload.components.flatMap(textOnly))).toBeLessThanOrEqual(4000);
      }
    }
  }, 60_000);
});

/** Text displays only: Discord's 4000 cap excludes button labels. */
function textOnly(c: DiscordComponent): DiscordComponent[] {
  if (c.type === 10) return [c];
  return ((c.components as DiscordComponent[] | undefined) ?? []).flatMap(textOnly);
}

describe("Leader takeover and pass-by-IGN panels", () => {
  const guest = (ign: string) => ({ id: `guest_${ign.toLowerCase()}`, name: ign, ign, avatar: null });
  const make = () =>
    createRoom({
      roomId: "r1",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "Map",
      shortName: "Map",
      ch: 1,
      world: "Windia",
      spots: parseCustomPlatforms("S1, S2"),
      creator: u("1", "Lead"),
      now: 1000
    });

  it("shows the pending request and a Keep Leader button on the board", () => {
    const room = make();
    room.pendingLeaderClaim = { requester: { id: "2", name: "Aimie", avatar: null }, requestedAt: 1000, expiresAt: 61_000 };
    const board = JSON.stringify(buildBoardPayload(room).components);
    expect(board).toContain("**Aimie** requested Leadership — transfers <t:61:R>");
    expect(board).toContain("✋ Keep Leader");
    expect(board).toContain("mq:r1:cancel_leader_claim");
    expect(board).not.toContain("📌 Bump");
  });

  it("offers room guests, recent IGNs and a typed IGN in Pass Leader", () => {
    let room = mustOk(addGuestPlayer(make(), guest("Gone"), null, "1", false, 2000));
    room = mustOk(removeUser(room, "guest_gone", "1", false, 2100));
    room = mustOk(addGuestPlayer(room, guest("Here"), 1, "1", false, 2200));
    const row = buildManagePanelPayload(room, { actor: "1" }).components[0]!;
    const options = (row.components as Array<{ options: Array<{ label: string; value: string; description: string }> }>)[0]!.options;
    expect(options.map((o) => [o.label, o.value, o.description])).toEqual([
      ["Here", "guest_here", "Seated: Spot 2 · S2"],
      ["Gone", "guest_gone", "Recent on this map"],
      ["⌨️ Type an IGN...", "__type_ign__", "Pass leadership to any MapleStory Classic IGN"]
    ]);
    expect(JSON.stringify(buildPlayerPanelPayload(room, "guest_here")!.components)).toContain("mp_lead");
    const passed = mustOk(passLeader(room, "guest_here", "1", false, 2300));
    expect(JSON.stringify(buildPlayerPanelPayload(passed, "guest_here")!.components)).not.toContain("mp_lead");
    expect(buildDiscordHelpText()).toContain("Request Leadership");
  });
});

describe("Manage Players hub", () => {
  const leader = "100000000000000001";
  const make = () =>
    createRoom({
      roomId: "hub",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "Map",
      shortName: "Map",
      ch: 1,
      world: "Windia",
      spots: parseCustomPlatforms("S1, S2, S3"),
      creator: u(leader, "Lead"),
      now: 1000
    });

  it("offers + Add Player with and without players", () => {
    const addign = { type: 2, style: 1, label: "+ Add Player", custom_id: "mq:hub:addign" };
    const filled = buildPlayerListPayload(seatCreator(make()));
    expect(filled.components.at(-1)).toEqual({ type: 1, components: [addign] });
    expect(JSON.stringify(filled.components)).toContain("mq:hub:mp_pick");

    const empty = buildPlayerListPayload(make());
    expect(empty.components).toEqual([{ type: 1, components: [addign] }]);
    expect(empty.content).toBe("**Move Players — Map (Ch. 1)**\n_No players in this room or waitlist yet._");

    const withBack = buildPlayerListPayload(make(), { showBack: true });
    expect(JSON.stringify(withBack.components)).toContain("mq:hub:lt_back");
  });

  it("says whether an occupied spot swaps or replaces", () => {
    let room = mustOk(joinQueue(seatCreator(make()), u("100000000000000002", "Two"), 1100));
    room = mustOk(seatOrMoveUser(room, "100000000000000002", 1, leader, false, 1200));
    room = mustOk(joinQueue(room, u("100000000000000003", "Three"), 1300));
    const descriptions = (userId: string) => {
      const row = buildPlayerPanelPayload(room, userId)!.components[0]!;
      const select = (row.components as Array<{ options: Array<{ description?: string }> }>)[0]!;
      return select.options.map((o) => o.description);
    };
    expect(descriptions(leader)).toEqual(["Swap spots", undefined]);
    const replace = "Replaces occupant (leaves party)";
    expect(descriptions("100000000000000003")).toEqual([replace, replace, undefined]);
  });

  it("points to Party Tools for adding and moving players in the help text", () => {
    const help = buildDiscordHelpText();
    expect(help).toContain("**Party Tools**");
    expect(help).toContain("**+ Add Player** for guests");
    expect(help).toContain("pick a player");
    expect(help).toContain("Verify IGN");
    expect(help).toContain("Open in Web");
  });

  it("offers seated non-leaders a Leaving in~ button inside Party Tools fallback", () => {
    const joined = mustOk(joinQueue(make(), u("100000000000000002", "Two"), 1050));
    const seatedRoom = mustOk(seatOrMoveUser(joined, "100000000000000002", 0, leader, false, 1100));
    const seatedPanel = buildLeaderRequestPayload(seatedRoom, "100000000000000002", 1200);
    expect(JSON.stringify(seatedPanel.components)).toContain("mq:hub:eta_set:0_45_");
    const unseatedPanel = buildLeaderRequestPayload(seatedRoom, "100000000000000003", 1200);
    expect(JSON.stringify(unseatedPanel.components)).not.toContain("mq:hub:eta_set:0_45_");
    const cooldown = buildLeaderRequestPayload({ ...seatedRoom, leaderClaimCooldownUntil: 5000 }, "100000000000000003", 1200);
    expect(cooldown.components.at(-1)?.components).toEqual([expect.objectContaining({ custom_id: "mq:hub:manager_enter" })]);
  });
});

describe("closed board", () => {
  it("offers only Reopen Map and stays within Discord limits with 8 full spots", () => {
    const preset = resolvePreset("pd3")!;
    const player = (n: number): UserRef => ({ id: `${n}`.repeat(18), name: `Player${n}`, ign: `Player${n}`, avatar: null });
    const room = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
      shortName: preset.shortName, ch: 1, world: "Windia", creator: player(1), now: 1_000,
      spots: Array.from({ length: 8 }, (_, i) => ({ label: `Spot ${i + 1}`, x: 0.5, y: 0.5, note: "n".repeat(60) }))
    });
    room.spots.forEach((spot, i) => (spot.occupant = player(i + 1)));
    room.queue = Array.from({ length: MAX_QUEUE }, (_, i) => ({ user: player((i % 9) + 1), joinedAt: 1_000 }));
    room.status = "closed";

    const board = buildBoardPayload(room, { attachmentFilename: "map-r1.png" });
    expect(countComponents(board.components)).toBeLessThanOrEqual(40);
    expect(countTextChars(board.components)).toBeLessThanOrEqual(4000);
    expect(actionRows(board.components).flat()).toEqual([
      { type: 2, style: 2, label: "Reopen Map", custom_id: "mq:r1:reopen" }
    ]);
    expect(parseCustomId("mq:r1:reopen")).toEqual({ roomId: "r1", action: "reopen" });
    expect(JSON.stringify(buildBoardPayload({ ...room, status: "active" }).components)).not.toContain("Reopen Map");
  });
});

describe("seated players who are also waiting", () => {
  const room = () => {
    const preset = resolvePreset("pd3")!;
    const base = seatCreator(
      createRoom({
        roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
        shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots, creator: u("1", "Lead"), now: 1
      }),
      1
    );
    return mustOk(joinQueue(base, u("1", "Lead"), 2));
  };

  it("omits their own spot from the queue dropdown", () => {
    const state = room();
    const panel = buildQueuePreferencePayload(state, "x", state.queue[0]!.preferredSpots, undefined, 3, "1");
    const select = (panel.components[0]!.components as DiscordComponent[])[0]!;
    const options = select.options as Array<{ label: string; value: string; default?: boolean }>;
    expect(options.map((o) => o.value)).toEqual(["any", "1", "2", "3", "4"]);
    expect(options[0]!.label).toBe("Any Other Spot (fastest)");
    expect(options.filter((o) => o.default)).toEqual([]);
    expect(select.placeholder).toBe("Which other spot(s) do you prefer?");
  });

  it("asks what to leave, and lists them once in Manage Players", () => {
    const state = room();
    const ids = JSON.stringify(buildLeaveChoicePayload(state, "1")!.components);
    expect(ids).toContain("mq:r1:leave:queue");
    expect(ids).toContain("mq:r1:leave:all");
    expect(parseCustomId("mq:r1:leave:queue")).toEqual({ roomId: "r1", action: "leave", arg: "queue" });
    expect(buildLeaveChoicePayload(mustOk(leaveRoom(state, "1", 3, "queue")), "1")).toBeNull();
    const list = buildPlayerListPayload(state);
    expect((list.components[0]!.components as DiscordComponent[])[0]!.options).toHaveLength(1);
  });

  it("gives the Leader a separate Cancel Offer button for a seated player", () => {
    const state = mustOk(offerSpot(room(), 1, "1", false, 3, "1"));
    const panel = JSON.stringify(buildPlayerPanelPayload(state, "1")!.components);
    expect(panel).toContain("mq:r1:mp_off:");
    expect(panel).toContain("mq:r1:mp_unoffer:");
    expect(panel).toContain("Vacate & queue for");
    const choice = JSON.stringify(buildLeaveChoicePayload(state, "1"));
    for (const text of ["Decline Offer", "Leave Spot & Offer", "leave:offer", "leave:all"]) {
      expect(choice).toContain(text);
    }
  });
});

describe("compact board timers", () => {
  const NOW = 1_000_000;
  const fullRoom = () => {
    const preset = resolvePreset("pd3")!;
    let room = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
      shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots, creator: u("1", "Lead"), now: 1
    });
    for (let i = 0; i < room.spots.length; i++) {
      room = mustOk(joinQueue(room, u(String(i + 1), `P${i + 1}`), 2 + i));
      if (!room.spots.some((s) => s.occupant?.id === String(i + 1))) {
        room = mustOk(seatOrMoveUser(room, String(i + 1), i, "1", false, 10 + i));
      }
    }
    return room;
  };
  it("keeps a single summary and separates local departures, overdue time and queue timing", () => {
    let room = fullRoom();
    room.spots[0]!.seatedAt = NOW - 20 * 3600_000;
    room = mustOk(setSpotEta(room, 0, 66, "1", false, NOW));
    room = mustOk(joinQueue(room, u("8", "P8"), NOW - 14 * 60_000, [0], 120, NOW + 120 * 60_000));
    const t = (NOW + 66 * 60_000) / 1000;
    const board = (minutes: number) => JSON.stringify(buildBoardPayload(room, {}, NOW + minutes * 60_000).components);
    expect(board(0)).toContain("**5/5 Full** · 1 queued");
    expect(board(0)).not.toContain("est. opening");
    expect(board(0)).toContain(`20h seated\\n　🟠 Leaving <t:${t}:t> · 1h 6m left`);
    expect(board(0)).toContain("14m waiting\\n> 　 Starts <t:8200:t> · ~2h training");
    expect(board(1)).toContain(`Leaving <t:${t}:t> · 1h 5m left`);
    expect(board(66)).toContain("Due now");
    expect(board(95)).toContain("🔴 Over by 29m");
    expect(board(95)).not.toContain("Leaving");
    expect(board(120)).toContain("Ready now");
    const closed = JSON.stringify(buildBoardPayload({ ...room, status: "closed" }).components);
    expect(closed).not.toMatch(/seated|waiting|Starts|Leaving|Over by/);
  });
});

describe("board footer Web room link", () => {
  const room = (webCode?: string | null): RoomState => {
    const preset = resolvePreset("pd3")!;
    const base = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
      shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots, creator: u("1", "Lead"), now: 1
    });
    return { ...base, webCode };
  };
  const link = "[Share room](<https://maplelounge.app/#queue/BCDFGH>)";

  it("keeps the shareable link in the footer on active and closed boards", () => {
    for (const state of [room("BCDFGH"), { ...room("BCDFGH"), status: "closed" as const }]) {
      const children = buildBoardPayload(state, { attachmentFilename: "map-r1.png" }).components[0]!
        .components as DiscordComponent[];
      expect(children[0]!.type).toBe(12); // MediaGallery at top
      expect(children[1]!.type).toBe(14); // Separator below image
      const info = children[2]!.content as string;
      expect(info).toContain("## Perilous Descent III · Ch. 1 · Windia\n👑");
      expect(info).not.toContain("https://");
      expect(JSON.stringify(children)).toContain(link);
    }
  });

  it("omits a leading separator on text-only boards without an image", () => {
    const children = buildBoardPayload(room("BCDFGH")).components[0]!.components as DiscordComponent[];
    expect(children[0]!.type).toBe(10);
    expect(children[0]!.content as string).toContain("## Perilous Descent III · Ch. 1 · Windia\n👑");
    expect(JSON.stringify(children)).toContain(link);
  });

  it("omits the link on boards without a code", () => {
    for (const webCode of [null, undefined, ""]) {
      expect(JSON.stringify(buildBoardPayload(room(webCode)).components)).not.toContain("maplelounge.app");
    }
  });
});

describe("optional queue training duration on Discord", () => {
  it("adds a qtrain select row to the preference panel and shows duration on waiter lines", () => {
    const preset = resolvePreset("pd3")!;
    const base = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
      shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots, creator: u("1", "Lead"), now: 1
    });
    const queued = mustOk(joinQueue(base, u("2", "Waiter"), 2_000, [0], 120));
    expect(parseCustomId("mq:r1:qtrain")).toEqual({ roomId: "r1", action: "qtrain" });

    const panel = buildQueuePreferencePayload(queued, "Joined", queued.queue[0]!.preferredSpots, undefined, 3_000, "2");
    expect(panel.components).toHaveLength(3);
    const startSelect = (panel.components[2]!.components as DiscordComponent[])[0]!;
    expect(startSelect.custom_id).toBe("mq:r1:qstart");
    expect(startSelect.placeholder).toContain("When can you start?");
    expect((startSelect.options as Array<{ default?: boolean }>).every(o => !o.default)).toBe(true);
    const trainSelect = (panel.components[1]!.components as DiscordComponent[])[0]!;
    expect(trainSelect.custom_id).toBe("mq:r1:qtrain");
    const trainOptions = trainSelect.options as Array<{ value: string; default?: boolean }>;
    expect(trainOptions.find((o) => o.value === "120")?.default).toBe(true);
    expect(trainOptions.find((o) => o.value === "none")?.default).toBe(false);

    // When no specific spot or duration is set, neither dropdown pre-selects a default so the question placeholder displays
    const defaultQueued = mustOk(joinQueue(base, u("3", "AnyWaiter"), 2_500));
    const defaultPanel = buildQueuePreferencePayload(defaultQueued, "Joined", undefined, undefined, 3_000, "3");
    const spotSelect = (defaultPanel.components[0]!.components as DiscordComponent[])[0]!;
    const defaultTrainSelect = (defaultPanel.components[1]!.components as DiscordComponent[])[0]!;
    expect(spotSelect.placeholder).toContain("Which spot(s)");
    expect((spotSelect.options as Array<{ default?: boolean }>).every((o) => !o.default)).toBe(true);
    expect(defaultTrainSelect.placeholder).toContain("How long do you want to train?");
    expect((defaultTrainSelect.options as Array<{ default?: boolean }>).every((o) => !o.default)).toBe(true);

    const board = JSON.stringify(buildBoardPayload(queued).components);
    expect(board).toContain("~2h");
    queued.queue[0]!.availableAt = 92_000;
    expect(JSON.stringify(buildBoardPayload(queued, {}, 5_000).components)).toContain("Starts <t:92:t>");
    expect(JSON.stringify(buildBoardPayload(queued, {}, 92_000).components)).toContain("Ready now");
    queued.queue[0]!.availableAt = 13 * 3600_000;
    expect(JSON.stringify(buildBoardPayload(queued, {}, 5_000).components)).toContain("Starts <t:46800:f>");
  });

  it("shows Offer to Waiter on occupied spots when eligible waiters exist and stays within Discord limits", () => {
    const preset = resolvePreset("pd3")!;
    let room = seatCreator(
      createRoom({
        roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
        shortName: preset.shortName, ch: 15, world: "Windia", spots: preset.spots, creator: u("1", "Lead"), now: 1
      }),
      1
    );
    room = mustOk(joinQueue(room, u("2", "Waiter"), 2_000));
    expect(parseCustomId("mq:r1:fill_next:0")).toEqual({ roomId: "r1", action: "fill_next", arg: "0" });

    const payload = buildBoardPayload(room);
    const json = JSON.stringify(payload.components);
    expect(json).toContain("Offer to Waiter");
    expect(json).toContain("mq:r1:next_named:0_");
    // Occupied Offer Next buttons stay uniform Secondary (style 2) even when leavingAt is set
    const withLeaving = { ...room, spots: room.spots.map((s, i) => (i === 0 ? { ...s, leavingAt: 60_000 } : s)) };
    const leavingComponents = JSON.stringify(buildBoardPayload(withLeaving).components);
    expect(leavingComponents).toContain('"style":2,"label":"Offer to Waiter"');
    expect(leavingComponents).not.toContain('"style":1,"label":"Offer to Waiter","custom_id":"mq:r1:next_named:');
    // Offering via allowOccupied pre-offers spot 0 to Waiter while Lead remains seated
    const offered = mustOk(offerSpot(room, 0, "1", false, 3_000, undefined, true));
    expect(offered.spots[0]?.occupant?.id).toBe("1");
    expect(offered.spots[0]?.pendingOffer?.user.id).toBe("2");
  });

  it("shows Cancel Request in Discord Map Settings for verified cross-device leadership requesters", () => {
    const preset = resolvePreset("pd3")!;
    const room = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
      shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots, creator: u("1", "Lead"), now: 1
    });
    const webRequester = { id: "web_abc", name: "Hero", ign: "Hero", avatar: null, verified: true, verifiedWorld: "Windia" as const };
    room.pendingLeaderClaim = { requester: webRequester, requestedAt: 1000, expiresAt: 181_000 };
    const discordSameUser = { id: "999", name: "Hero", ign: "Hero", avatar: null, verified: true, verifiedWorld: "Windia" as const };
    const panel = buildLeaderRequestPayload(room, discordSameUser, 2000);
    expect(JSON.stringify(panel.components)).toContain("cancel_leader_claim");
    expect(panel.content).toContain("Your Leadership request is active");
  });

  it("displays character level beside seated and queued players on Discord boards and web serialization", () => {
    const preset = resolvePreset("pd3")!;
    let room = seatCreator(
      createRoom({
        roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
        shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots,
        creator: { ...u("1", "Lead"), ign: "Lead", level: 61, verified: true, verifiedWorld: "Windia" }, now: 1
      }),
      1
    );
    room = mustOk(joinQueue(room, { ...u("2", "Waiter"), ign: "Waiter", level: 54 }, 2_000));
    const json = JSON.stringify(buildBoardPayload(room).components);
    expect(json).toContain("**Lead** ✓ Lv.61");
    expect(json).toContain("**Waiter** Lv.54");
    const web = serializeRoomForWeb(room);
    expect(web.spots[0]?.occupant?.level).toBe(61);
    expect(web.queue[0]?.user.level).toBe(54);
  });
});
