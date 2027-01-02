// Original 16px portraits. Each non-space cell is an opaque pixel.
// The dark keyline is generated around the silhouette for light and dark themes.
const ink: Record<string, string> = {
  "#":"21182e", w:"fff8df", x:"b1cfec", y:"ffda49", o:"ff8c25", r:"eb414a", b:"822939",
  p:"ff9cb5", c:"6af0e1", t:"179c92", d:"18516a", g:"69c339", l:"c6f34c", f:"216141",
  u:"c397fa", v:"8361da", a:"4c3999", s:"827f97", h:"444355", n:"865136", k:"573332",
  m:"d48244", j:"f8be74", e:"354228"
};

const drake = [
  "         jj  n",
  "    gggggn  nn",
  "  jggllggggnn ",
  "   gggggggge n",
  "  gg#ww#gfgggn",
  " ggg#ww#eeegg ",
  "ggggg##gggyggn",
  "g#ggggggyggggn",
  "ffffffgggggee ",
  "   w#ww##weggn",
  "    brrr#weggn",
  " gggggggggge  ",
  "   fffffeee   "
].join("\n");

const art = {
  echopus: `     ryr
      r
   ggllggg
  glglglggg
 ggvgvgvgvgg
  uuvvvvvuv
  #ww#v#ww#
  #xw#v#xw#
   uuvvvaa
    vvvva
  vv va avv
 lv va   av l
  a  l    aa`,
  duskmander: `            yo
           or
   ss      on
 ssxsssh  nn
s#yh#wy#ssh
s#oh#yo#hhhn
h##hh##hhsshn
hhhhhhhhhh#on
 #######nn# n
   yo   oo
  on   yoo`,
  sporewood: `      ll
    oooo  g
   oyyworrr
  orrrrrrb o
  bbjmn  oyo
 rr gnknnrrr
oyrrnknkngn
bbnnnkkknkn
 gnn#ww#nnk
 nkn#yw#knkg
 gknn##nknkn
 knngnknknng
 nnk kk knnk`,
  myewood: `     cctt
   cctttttt
 ttcttcttttt
ttttttttdttdd
 tddtdtdddk
 d knnnkkkn
   nnmnnknkt
  tn#ww#knkn
  kn#yw#knng
  nkn##nknkt
 gknnnnnnnnk
 nknnnkkknnnd
 nk kk  kknk`,
  fairy: `           jj
         jj mj
   yy   jjmm j
  yyyj jjmjjmm
 ywyyj jmjmmn
 j#j#p mmnn
  jjp m jjjm
  yyjo jmmjm
   oooy jmm
   jrr   m
  jp jp
  m  m`,
  jr_necki: `    llgg
  ggggggg
 gw#gg#wgg
 gw#gg#wgg
 ggllllggg
   rp  gg
   r  gg    g
     gg   glg
    glg  glg
    gllgglg
     ggggg`,
  curse_eye: `           gg
    ggg   glg
  ggllgg  lg f
 ggggggggggg
 gg#ww#gggg
 gg#r##gggg
ggggggggfg
 w#ww#wwfg
  #rrr##fg
  #brr#wg g
  w##wwwg g
  gggggg  g
 gg  gg  gg`,
  jr_boogie: `    wwwxxx
wy wwxwwwxx yw
 yowwwwwwwxoy
  oww#ww#wwy
 oowwowwowwo
 yowwpwwpwwoy
yw wwwwxwwx yy
   owwwwwxo
    xxwxx
    o  o`,
  lupin: `     nn
   nmmnnn
mmnmmmmmmnmm
mjnjjjjjjnjm
mmj#jjj#jjmm
 nj#jjj#jjn
  jjjnnjjj
  jwjwwjwj  y
   jjjjjj  yy
   nmjn  yyy
  nmjjmnoyo
  mmnnmm`,
  dark_golem: `   ggllgggg
  gggggggfg
  fsffhfffh
  xssshhshh
  sh#ss##hh
  shry#yrhh
 ss##hhh##hs
 shhsshhhshh
 shhh###shhh
  ssssssshh
 hhshhhshhhhs
 xshsssshshhh
 shhh  hhhshh`,
  red_drake: drake.replace(/[glfe]/g, c => ({g:"r", l:"p", f:"b", e:"k"})[c]!),
  copper_drake: drake.replace(/[glfe]/g, c => ({g:"m", l:"j", f:"n", e:"k"})[c]!),
  fire_boar: `      y   y
    y yo  oy
   yoyyooooo
   ororroro
  rbbbbbbbn
  bbbrrbbbbbn
 bb##bbb##bbn
 bbww#b#wwbbn
  bbbbnnbbbn
 ppppbnnwwbn
 p#p#pnwwnn
 ppppnnnn`,
  rotten_cap: `    cctttt
  cccctttttt
 cttcccttddd
 ttddjjjttddt
 ddddj#jddddd
  nnwjrjwwnn
  xwwj#jwwxx
 wx#wwjw#wxx
 ww#wwww#wxx
 xwww##wwwxx
  xxxwwxxxx
   sssssss`
};

export type Monster = keyof typeof art;

export function monsterSvg(key: Monster): string {
  const rows = art[key].split("\n");
  const left = Math.floor((16 - Math.max(...rows.map(row => row.length))) / 2);
  const top = Math.floor((16 - rows.length) / 2);
  const cells = new Map<number, string>();
  rows.forEach((row, y) => [...row].forEach((pixel, x) => {
    if (pixel === " ") return;
    const pos = (y + top) * 16 + x + left;
    for (const offset of [-16, -1, 1, 16]) if (!cells.has(pos + offset)) cells.set(pos + offset, "#");
    cells.set(pos, pixel);
  }));
  const rects = Array.from(cells, ([i, pixel]) =>
    `<rect x="${i % 16}" y="${Math.floor(i / 16)}" width="1" height="1" fill="#${ink[pixel]}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 16 16">${rects.join("")}</svg>`;
}
