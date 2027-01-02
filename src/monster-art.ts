// Hand-drawn on a 100-unit canvas. Keep the defining features large enough
// for inline Discord emoji, with a transparent margin for the outer stroke.
const ink = "#211a29";
const white = "#fffdf2";

function path(d: string, fill: string, width = 3.2, stroke = ink): string {
  return `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
}

function oval(x: number, y: number, rx: number, ry: number, fill: string, width = 0): string {
  return `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${fill}" stroke-width="${width}"/>`;
}

function line(d: string, color = ink, width = 2.5): string {
  return path(d, "none", width, color);
}

function gradient(id: string, start: string, end: string): string {
  return `<linearGradient id="${id}" x2="15%" y2="100%"><stop stop-color="${start}"/><stop offset="1" stop-color="${end}"/></linearGradient>`;
}

function mirror(shape: string): string {
  return shape + `<g transform="translate(100 0) scale(-1 1)">${shape}</g>`;
}

function echopus() {
  return [
    gradient("bell", "#af38ff", "#408dff"),
    gradient("leaf", "#d1fc43", "#398c16"),
    mirror(
      line("M26 59C24 86 3 68 10 89M42 68C34 87 48 86 36 94", ink, 8) +
      line("M26 59C24 86 3 68 10 89M42 68C34 87 48 86 36 94", "#5789fb", 4) +
      line("M10 89Q13 94 16 87M36 94l-4 -1", "#cefa40", 3)
    ),
    oval(50, 53, 36, 28, "url(#bell)", 3.6),
    path("M16 51Q50 39 84 51L81 60Q48 53 17 63Z", "#5924b4", 0),
    mirror(oval(21, 53, 11, 10, white, 2.6) + oval(21, 49, 3, 6, ink)),
    oval(50, 55, 13, 11, white, 2.8),
    oval(48, 51, 3, 5, ink),
    mirror(path("M9 52Q10 36 32 41L33 50Z", "#7d45e6", 2.5)),
    path("M36 52Q37 36 62 42L64 52Z", "#8847e2", 2.5),
    line("M50 31Q46 21 52 12", ink, 6),
    line("M50 31Q46 21 52 12", "#79c130", 3),
    path("M50 25Q24 19 9 38L21 35L7 50L32 40L28 48L46 37L50 46L55 37L72 48L69 39L92 48L81 34L89 36Q77 21 50 25Z", "url(#leaf)", 2.8),
    line("M42 28L25 35M50 28L42 35M58 28L72 34", "#eaff80", 3),
    path("M49 8C37 -4 27 11 39 15C29 24 46 27 50 19C60 28 69 17 61 14C72 5 56 -2 49 8Z", "#ff6234", 2.3),
    oval(50, 13, 5, 4, "#ffdb37", 1.8)
  ].join("");
}

function duskmander() {
  return [
    gradient("coal", "#696875", "#26242b"),
    gradient("ember", "#ffd12c", "#dc500d"),
    path("M18 64L14 80L25 80L31 65M55 67L51 80L62 80L68 68", "#f6a412"),
    path("M56 54C78 55 65 32 86 25L96 16Q98 27 88 34C84 57 81 67 59 68Z", "url(#ember)"),
    path("M72 52Q77 41 79 36L86 34Q82 47 79 56Z", "#9b5423", 0),
    path("M5 61Q2 46 17 43Q33 25 49 43C59 45 65 51 74 46Q69 53 78 55Q82 69 67 70Q48 83 15 72Q6 70 5 61Z", "url(#coal)"),
    path("M32 69L31 76L23 81L24 84L40 84L43 70M62 65L67 78L62 82L78 82L75 65", "url(#ember)", 2.6),
    path("M41 71L47 62L51 69L55 65L59 68L63 63L66 71L40 76Z", "#ec7c09", 0),
    line("M5 62Q18 58 30 62T51 61", "#110f15", 3),
    line("M53 47L64 51M11 68L24 70", "#92919b", 2),
    line("M25 82L33 82M65 80L71 80M78 37L83 32", "#ffdd55", 2.1),
    ...[15, 39].map((x, i) =>
      oval(x, 43 - i * 3, i ? 15 : 11, i ? 16 : 13, "#35343e", 3) +
      oval(x - 1, 45 - i * 3, i ? 10 : 7, i ? 11 : 9, "#ffaf0a", 1.8) +
      oval(x - 4, 43 - i * 3, 1.8, 5, "#713717") +
      oval(x - 1, 40 - i * 3, 2, 2, white))
  ].join("");
}

function wood(spore: boolean) {
  const moss = spore ? "#6e993f" : "#15afa9";
  return [
    gradient("wood", "#a57042", "#39222a"),
    gradient("cap", "#ffbd32", "#c43c10"),
    gradient("canopy", "#25ddb2", "#005064"),
    path("M14 92Q19 66 14 43L24 53L26 24L39 30L43 14L66 28L71 52L88 38Q81 57 92 92L75 85L66 94Q46 84 33 92L27 85Z", "url(#wood)", 3.8),
    line("M26 40L33 56L27 72L28 82M60 42L58 64L50 73L47 84M70 54L65 70L74 83", "#422428", 4),
    line("M21 62L20 81M39 74L35 84M61 74L58 82M73 59L80 78", "#cf8a59", 3),
    line("M15 47L21 51L21 62M68 41L71 57L75 52M81 71L84 80M34 85L29 81L26 87", moss, 3),
    oval(42, 60, 14, 16, "#261724"),
    oval(42, 60, 10, 12, "#fff8cf"),
    oval(42, 62, 2.7, 6, "#372626"),
    spore ? [
      path("M34 35Q17 20 44 13Q57 -1 70 19Q81 34 65 34Z", "url(#cap)"),
      path("M27 30Q43 20 72 31Q63 41 36 35Z", "#81331c", 2),
      path("M6 49Q4 37 16 33Q34 21 36 44L16 46L10 55Z M70 46Q74 25 90 32L96 44L86 42L78 48Z", "url(#cap)", 2.5),
      path("M3 73Q9 55 22 62L14 69Z M76 66Q90 54 95 70Z", "url(#cap)", 2),
      line("M33 20L43 16M14 40L21 36M79 36L85 35", "#ffdc70", 3.5),
      line("M52 30L53 51M57 13Q48 4 40 7M76 36Q79 22 85 18", moss, 2.6)
    ].join("") : [
      path("M29 60L33 49L50 48L54 59Z", "#8b643a", 2.5),
      path("M6 45L13 30L7 29Q9 23 21 20L18 13L32 15L42 5L47 10L63 4L63 9Q87 9 91 29L96 38L88 37L90 49L78 43L72 54L64 39L55 47L48 37L40 45L33 38L15 50L17 41Z", "url(#canopy)", 3.2),
      path("M13 31L29 22L28 15L39 21L48 11L50 17L61 15L53 24L68 25L53 32L43 28L33 34L34 28Z", "#3cd19e", 0),
      line("M12 47L15 62M23 44L24 50M56 43L57 60M69 49L67 58", moss, 3),
      path("M78 56Q90 42 95 57L85 57L79 64Z", "url(#cap)", 2)
    ].join("")
  ].join("");
}

function fairy() {
  return [
    gradient("wing", "#ffe6ad", "#d07d4a"),
    gradient("hair", "#fffd9a", "#e79b19"),
    path("M51 60Q40 15 21 7Q22 33 40 59Z", "url(#wing)"),
    path("M45 72C65 46 49 2 68 5C81 7 103 53 86 66L64 74Q91 99 60 88L43 78Z", "url(#wing)"),
    path("M62 62Q72 43 67 21Q83 28 84 53L77 49L71 60Z", "#b36b47", 0),
    oval(69, 15, 4, 5, "#b6684e"),
    line("M61 51Q70 28 61 12M66 76L72 83", "#fff0be", 2),
    line("M31 51Q17 25 5 37M36 45Q23 16 11 23", ink, 4),
    line("M31 51Q17 25 5 37M36 45Q23 16 11 23", "#dbcfd5", 1.6),
    path("M42 67L61 81L46 79L53 93L39 86L32 74Z", "#fb8b27", 2.8),
    path("M37 67Q68 64 61 70Q55 76 40 75Z", "#ffcd94", 2.4),
    oval(32, 59, 18, 16, "#ffdcad", 3.3),
    path("M12 59Q10 41 27 38L33 31L38 38Q56 39 50 63L44 59L43 67Q37 60 35 49L31 56L24 48L20 56L19 50Z", "url(#hair)", 2.6),
    oval(21, 61, 3, 5, ink), oval(33, 61, 3, 5, ink),
    oval(39, 66, 5, 2.8, "#ff8666"),
    path("M18 71L35 70L32 76L18 75Z", "#c9312c", 2)
  ].join("");
}

function necki() {
  return [
    gradient("scale", "#75ef39", "#008231"),
    path("M36 53C60 57 15 87 52 94C74 99 73 80 90 85Q99 70 85 70C64 67 75 56 54 72Q83 33 57 21Z", "url(#scale)", 4),
    path("M33 56Q12 92 43 93Q32 82 47 55Z", "#bdfe68", 2.4),
    line("M29 68L39 68M25 76L36 76M27 84L37 84", "#7fb943", 2.5),
    path("M7 41Q13 9 35 7Q60 4 66 22Q76 43 57 54Q26 67 9 52Z", "url(#scale)", 4),
    oval(23, 29, 12, 20, white, 3),
    oval(46, 28, 14, 21, "#f8ffff", 3),
    oval(18, 29, 5, 12, "#111322"), oval(39, 28, 6, 13, "#111322"),
    line("M10 48Q28 52 45 49", "#10572b", 3),
    line("M55 14Q62 29 54 39M60 74Q67 73 70 78", "#aeecad", 3)
  ].join("");
}

function curseEye() {
  return [
    gradient("tail", "#d3ff4e", "#438516"),
    gradient("skin", "#64d963", "#106438"),
    path("M43 53Q58 61 67 24Q78 2 89 17L97 46L83 33Q75 89 45 81Z", "url(#tail)", 3.5),
    path("M9 78Q6 63 18 57L43 56Q66 59 77 79L89 85L66 86L55 77L29 84L4 85Z", "url(#skin)", 3),
    path("M12 39L18 22L15 14L25 16L32 9L42 15L56 14L55 21L65 29L62 40Q52 96 23 91Q13 86 14 65L10 52Z", "url(#skin)", 4),
    path("M16 47Q32 51 54 42Q46 83 26 83Q16 80 16 47Z", "#3c101f", 2.5),
    path("M21 72Q29 64 37 71L28 79L22 78Z", "#ff4f56", 0),
    path("M15 48L22 64L26 49L35 50L40 62L50 44Z M21 80L23 70L27 77L35 72L34 79Z", white, 1.5),
    oval(32, 32, 18, 13, "#143e29", 2),
    oval(32, 32, 14, 10, "#ffdb9e"), oval(33, 32, 4, 6, "#722121"), oval(34, 30, 1.7, 2, white),
    line("M19 21L27 18M71 30L78 18M56 46L52 56", "#befb90", 3)
  ].join("");
}

function boogie() {
  return [
    gradient("ghost", "#fffbe0", "#ffc364"),
    gradient("fire", "#fff93b", "#f45412"),
    mirror(path("M4 56C1 45 15 40 6 19C22 30 25 55 18 63Q7 67 4 56Z", "url(#fire)", 2.2) +
      oval(12, 53, 6, 8, "#ff9a17") + oval(13, 51, 3, 4, "#ffdf40")),
    path("M24 40Q28 21 47 21Q73 18 79 48L84 72L74 70Q66 87 45 84Q27 84 24 73L15 75Z", "url(#ghost)", 3.5),
    mirror(path("M23 44L14 18Q14 13 19 15L38 26Z", "#edffff", 3) +
      path("M22 38L20 27L30 30Z", "#77abb9", 0) +
      oval(38, 55, 2.5, 6, "#192740") +
      oval(31, 65, 8, 6, "#ff8852") +
      line("M28 64L32 61", "#ffdf84", 2.4)),
    line("M44 69L53 69", "#904834", 2.8),
    path("M38 35L47 29L51 37L43 41Z", white, 0)
  ].join("");
}

function lupin() {
  return [
    gradient("fur", "#ab7848", "#563a2c"),
    mirror(oval(16, 48, 13, 15, "url(#fur)", 3) + oval(16, 48, 8, 9, "#fabe79")),
    path("M16 49Q10 22 34 19L44 7L46 15L56 9L57 17Q82 17 83 44L80 69Q53 101 18 70Z", "url(#fur)", 4),
    path("M15 48Q10 22 28 24L40 30Q70 18 69 46Q86 67 59 78C36 86 4 77 6 60Q6 53 15 48Z", "#ffe2a9", 2.6),
    path("M19 61Q40 70 69 62Q54 80 36 75Z", "#f9b75f", 0),
    line("M15 68Q39 74 65 67", "#843e21", 2.5),
    oval(22, 41, 3.5, 6, ink), oval(49, 40, 3.5, 6, ink),
    path("M26 46Q33 42 39 46L32 52Z", ink, 2),
    line("M32 51L29 61"),
    path("M73 49C91 59 72 75 94 83L84 84L88 94L75 89L66 94L64 83L54 84Q71 72 67 54Z", "#ffda0b", 3.5),
    line("M71 56Q77 70 71 80", "#fffda6", 4),
    oval(67, 83, 8, 7, "#ffcf89", 2.5)
  ].join("");
}

function golem() {
  return [
    gradient("rock", "#9e9da0", "#413c48"),
    gradient("grass", "#43da3f", "#116e26"),
    mirror(path("M6 27L29 20L35 32L30 70L11 70L4 61Z", "url(#rock)", 3.3) +
      line("M13 36L11 55L20 62L22 47L14 46", "#494451", 3.5) +
      path("M3 39L6 17L18 16L23 12L32 16L35 32L26 26L23 37L16 28L10 35L9 30Z", "url(#grass)", 2.5)),
    path("M25 46L31 30L45 24L68 29L75 46L68 76L56 79L50 74L45 80L30 76Z", "#282535", 3.6),
    path("M29 42L33 24L65 24L73 40L56 38L50 44L44 38Z", "url(#rock)", 3),
    path("M27 34L30 21L38 21L39 15L45 16L52 9L55 16L66 14L73 30L63 26L62 32L51 26L41 31L39 26Z", "url(#grass)", 2.5),
    mirror(path("M33 41L47 45L45 51L36 50Z", "#ff7b18", 1.6) + oval(41, 46, 3, 2.3, "#fff084")),
    path("M26 50L46 55L42 62L34 63L36 71L46 72L49 82L27 79L20 67Z M74 50L54 55L58 62L66 63L64 71L54 72L51 82L73 79L80 67Z", "url(#rock)", 3.3),
    line("M24 57L34 59M64 57L75 54M12 22L18 20M80 22L86 19", "#dce1cb", 2)
  ].join("");
}

function drake(red: boolean) {
  const dark = red ? "#773d4d" : "#58582c";
  return [
    gradient("hide", red ? "#dc9293" : "#b9ba76", dark),
    gradient("spine", red ? "#a57064" : "#936537", "#59352d"),
    path("M46 37L66 13L77 6L87 13L85 27L94 31L95 46L88 57L95 64L91 75L72 78Z", "url(#spine)", 3.4),
    line("M67 19L75 13M85 35L90 34", "#ffd79e", 2.5),
    path("M25 43L21 13L43 27Q53 16 72 25Q76 40 83 55L90 91L65 92Q65 74 51 66L28 78L11 78L5 63Q5 51 25 43Z", "url(#hide)", 3.8),
    path("M13 76Q43 70 59 51L68 68L78 87L67 90Q59 71 52 68Q26 89 13 76Z", "#ffdfbf", 2.2),
    line("M61 73L69 68M68 81L74 78", "#ab7c5e", 2.3),
    path("M10 53L5 39Q4 34 10 38L22 46Z M23 43L17 31L28 35L31 39Z", "#fff5df", 2.4),
    path("M27 40Q26 20 51 23Q67 26 58 40Q44 53 27 40Z", white, 2.8),
    oval(40, 36, 3.7, 5.2, ink), oval(39, 34, 1.5, 2, white),
    path("M21 13L38 23L28 27Z M51 22L72 10L65 26Z", "url(#hide)", 3),
    line("M12 58L15 55M23 55L26 52", ink, 3),
    line("M8 70Q25 68 35 60T54 55", "#311e28", 3.3),
    line("M29 47L38 49M64 34L69 41", red ? "#ffbebb" : "#d8dc90", 2.7)
  ].join("");
}

function fireBoar() {
  return [
    gradient("blaze", "#fff246", "#ff5608"),
    gradient("hide", "#af4841", "#51212b"),
    path("M10 52Q5 37 13 18L19 32Q27 25 23 9L34 21L48 3L47 19Q60 14 61 8L64 24Q78 25 78 13Q91 25 84 43L93 36L85 58Z", "url(#blaze)", 2.7),
    path("M13 49Q16 26 22 44L33 23L36 33L52 20L51 32L71 26L68 38L81 33L77 52Z", "#ea3025", 0),
    path("M14 61Q17 36 43 31Q78 25 91 59L94 78L74 88L54 87L33 84L21 80Z", "url(#hide)", 3.5),
    path("M57 48L83 39L74 59Z", "#833133", 2.7),
    path("M29 59L61 52Q50 67 29 63Z", "#fff9d9", 2.6),
    oval(42, 59, 2, 3.5, ink),
    line("M25 56Q37 48 58 52", "#431225", 4),
    path("M4 52Q24 52 29 81L19 84L8 78Z", "#a4574e"),
    oval(13, 71, 9, 14, "#d78980", 2.6),
    line("M9 66L11 72M15 69L17 74", "#551c2b", 2.8),
    path("M55 84Q36 81 26 67Q26 94 46 93Z", "#fff5be", 3),
    line("M35 40L46 37M72 70L78 66", "#ca6350", 3)
  ].join("");
}

function rottenCap() {
  return [
    gradient("cap", "#58d7c3", "#194760"),
    gradient("body", "#8582a3", "#fffbff"),
    path("M9 53Q2 35 14 21L21 21L30 11L38 12Q85 6 95 47L90 63L72 65L43 50Z", "url(#cap)", 3.7),
    path("M11 35L17 17L24 22L28 8L34 13L41 7L49 13L31 22L23 34Z", "#fff4d6", 2.4),
    line("M49 18Q74 19 83 35", "#95f3ce", 4),
    path("M79 35L87 41L86 55L81 49L74 53Z", "#99c22f", 1.8),
    oval(48, 51, 37, 14, "#403447", 3),
    path("M28 41Q54 33 69 44Q78 48 82 71Q85 93 50 94Q10 94 10 76Q9 63 28 41Z", "url(#body)", 3.3),
    path("M18 69L29 72L25 80L18 78Z M65 69L71 64L74 76L65 86L59 79Z", "#a4a2b5", 0),
    oval(57, 55, 4.5, 5, white, 2.5), oval(30, 58, 4, 5, ink),
    path("M31 26L48 27L42 61L24 59Z", "#ffe7b4", 2.5),
    line("M34 32L43 33L34 39L40 42L31 46L39 50L32 54", "#bc3022", 2.6),
    line("M28 61L28 65", "#8f1817", 3)
  ].join("");
}

const art = {
  echopus, duskmander, fairy, lupin,
  sporewood: () => wood(true),
  myewood: () => wood(false),
  jr_necki: necki,
  curse_eye: curseEye,
  jr_boogie: boogie,
  dark_golem: golem,
  red_drake: () => drake(true),
  copper_drake: () => drake(false),
  fire_boar: fireBoar,
  rotten_cap: rottenCap
};

export type Monster = keyof typeof art;

export function monsterSvg(key: Monster): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 100 100"
    stroke="${ink}" stroke-linecap="round" stroke-linejoin="round">${art[key]()}</svg>`;
}
