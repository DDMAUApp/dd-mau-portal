// TvBackgroundLayer — the art behind the picture on an image-mode TV, and the
// editor's swatch previews. Field + labels: data/tvBackgrounds.js.
//
// Drawn with CSS gradients and inline SVG, no image files. These run on
// Raspberry Pis that have run out of memory after months of uptime, so:
//   • static by default: painted once, then nothing happens
//   • motion is a per-TV opt-in with a fixed handful of elements, CSS
//     transform animation only: no JS timers, filters, blur or layout work
//   • the scatter is computed once and is the same every render
//   • 'black' renders nothing at all, leaving the TV as it always was
//
// The art is spread evenly so it reads on the sides of a portrait picture and
// above/below a wide one. Andrew 2026-11-04 asked for more, and more realistic.
import { memo } from 'react';

const VIEW = '0 0 1600 900';
const LEAF = 'M50 2 L58 20 L68 14 L64 38 L78 28 L82 38 L96 36 L90 52 L98 58 L74 76 L78 88 L54 84 L53 112 L47 112 L46 84 L22 88 L26 76 L2 58 L10 52 L4 36 L18 38 L22 28 L36 38 L32 14 L42 20 Z';
const OVAL = 'M50 0 C72 14 88 38 82 62 C78 80 64 92 50 100 C36 92 22 80 18 62 C12 38 28 14 50 0 Z';
const MAPLE_VEINS = 'M50 112 V8 M50 78 L8 56 M50 78 L92 56 M50 58 L22 24 M50 58 L78 24';
const OVAL_VEINS = 'M50 112 V6 M50 74 L24 56 M50 74 L76 56 M50 54 L24 34 M50 54 L76 34 M50 34 L34 18 M50 34 L66 18';
const LEAF_COLORS = ['#d9702a', '#c2501f', '#e0a030', '#a63c1a', '#e88a2c', '#8f4a1c'];

// Small seeded generator: same picture on every TV and every render.
function seeded(seed) {
    let s = seed;
    return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
}
function scatter(cols, rows, seed, skip) {
    const r = seeded(seed), out = [];
    for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
            const a = r(), b = r(), c = r(), d = r(), e = r();
            if (e < skip) continue;
            out.push({ x: ((col + 0.15 + a * 0.7) / cols) * 1600, y: ((row + 0.15 + b * 0.7) / rows) * 900, r: c, s: d });
        }
    }
    return out;
}

// Depth is what makes these read as real: many small dim ones far away, fewer
// large crisp ones up close. Static, so each is painted once and never again.
const leafLayer = (cols, rows, seed, skip, minS, maxS, minO, maxO) => scatter(cols, rows, seed, skip).map((p, i) => ({
    x: p.x, y: p.y, rot: Math.round(p.r * 360), scale: minS + p.s * (maxS - minS),
    // A leaf lying at an angle looks narrower.
    squash: 0.62 + ((i * 37) % 39) / 100,
    shape: i % 3 === 2 ? 'oval' : 'maple',
    tone: i % LEAF_TONES.length,
    opacity: minO + p.r * (maxO - minO),
}));
const LEAF_TONES = [['#f0a02c', '#c9471b'], ['#d9401f', '#8e1f12'], ['#f2c14a', '#d9781f'], ['#b5521c', '#6e2c10'], ['#e8772a', '#a8321a'], ['#c98a2b', '#7d4a17']];
const LEAVES = [
    ...leafLayer(18, 10, 11, 0.08, 0.2, 0.34, 0.5, 0.68),
    ...leafLayer(12, 7, 17, 0.08, 0.48, 0.78, 0.8, 0.95),
    ...leafLayer(7, 4, 23, 0.12, 1.0, 1.5, 1, 1),
];
const flakeLayer = (cols, rows, seed, minR, maxR, minO, maxO) => scatter(cols, rows, seed, 0.08).map((p) => ({
    x: p.x, y: p.y, r: minR + p.s * (maxR - minR), opacity: minO + p.r * (maxO - minO),
}));
const FLAKES_FAR = flakeLayer(30, 16, 29, 1.2, 2.8, 0.45, 0.8);
const FLAKES_MID = flakeLayer(18, 10, 31, 4, 8, 0.6, 0.95);
const FLAKES_NEAR = flakeLayer(8, 5, 37, 12, 24, 0.45, 0.8);

// Sky clouds: three overlapping soft ellipses each. A gradient that fades out
// looks soft without using blur. Percentages, so the swatch matches the TV.
const CLOUD_SPOTS = [[13, 20, 1], [84, 15, 1.1], [24, 60, 0.85], [90, 52, 1], [52, 9, 0.8], [5, 82, 0.8], [71, 84, 0.9]];
const puff = (w, h, x, y, a) =>
    `radial-gradient(ellipse ${w}% ${h}% at ${x}% ${y}%, rgba(255,255,255,${a}) 0%, rgba(255,255,255,${a * 0.75}) 45%, rgba(255,255,255,0) 100%)`;
const SKY_IMAGE = [
    ...CLOUD_SPOTS.flatMap(([x, y, k]) => [
        puff(9 * k, 7 * k, x, y, 0.85),
        puff(6 * k, 6 * k, x - 6 * k, y + 1.5 * k, 0.7),
        puff(6.5 * k, 5 * k, x + 6 * k, y + 1.5 * k, 0.7),
    ]),
    'linear-gradient(180deg, #2b78cc 0%, #5ba6e6 55%, #bfe0f8 100%)',
].join(',');

const fill = { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' };
const BACKDROP = {
    fall: { background: 'radial-gradient(ellipse 80% 70% at 30% 35%, #6d4522 0%, rgba(109,69,34,0) 100%), radial-gradient(ellipse 70% 70% at 80% 75%, #5c3a1c 0%, rgba(92,58,28,0) 100%), linear-gradient(170deg, #3f2813 0%, #2e1c0d 100%)' },
    snow: { background: 'linear-gradient(180deg, #2c4158 0%, #4d6a86 45%, #8ea7bc 72%, #c9d7e2 100%)' },
    sky:  { backgroundImage: SKY_IMAGE },
    'xmas-lights':    { background: 'radial-gradient(ellipse 75% 70% at 50% 50%, #143d24 0%, #0a2214 60%, #040d07 100%)' },
    'xmas-night':     { background: 'linear-gradient(180deg, #071330 0%, #12285a 50%, #2a4a7e 78%, #4d6c9a 100%)' },
    'xmas-ornaments': { background: 'radial-gradient(ellipse 70% 70% at 50% 40%, #b3141f 0%, #7d0a12 70%, #520509 100%)' },
    'xmas-plaid':     { background: '#9e1520' },
};

function FallArt() {
    return (
        <svg viewBox={VIEW} preserveAspectRatio="xMidYMid slice" style={fill} aria-hidden="true">
            <defs>
                {LEAF_TONES.map(([from, to], i) => (
                    <linearGradient key={i} id={`tv-leaf-${i}`} x1="0" y1="0" x2="0.4" y2="1">
                        <stop offset="0" stopColor={from} />
                        <stop offset="1" stopColor={to} />
                    </linearGradient>
                ))}
                <g id="tv-leaf-maple">
                    <path d={LEAF} />
                    <path d={MAPLE_VEINS} fill="none" stroke="#4a1a08" strokeOpacity="0.5" strokeWidth="1.4" />
                </g>
                <g id="tv-leaf-oval">
                    <path d={OVAL} />
                    <path d={OVAL_VEINS} fill="none" stroke="#4a1a08" strokeOpacity="0.5" strokeWidth="1.4" />
                </g>
            </defs>
            {LEAVES.map((l, i) => {
                const place = `translate(${l.x.toFixed(1)} ${l.y.toFixed(1)}) rotate(${l.rot}) scale(${(l.scale * l.squash).toFixed(2)} ${l.scale.toFixed(2)}) translate(-50 -50)`;
                return (
                    <g key={i} opacity={l.opacity.toFixed(2)}>
                        {/* The big ones get a shadow on the ground. A dark copy, not a filter. */}
                        {l.scale >= 1 && <use href={`#tv-leaf-${l.shape}`} fill="#140a04" opacity="0.4"
                            transform={`translate(5 8) ${place}`} />}
                        <use href={`#tv-leaf-${l.shape}`} fill={`url(#tv-leaf-${l.tone})`} transform={place} />
                    </g>
                );
            })}
        </svg>
    );
}

function SnowArt() {
    return (
        <svg viewBox={VIEW} preserveAspectRatio="xMidYMid slice" style={fill} aria-hidden="true">
            <defs>
                <radialGradient id="tv-flake">
                    <stop offset="0" stopColor="#fff" stopOpacity="1" />
                    <stop offset="0.55" stopColor="#fff" stopOpacity="0.75" />
                    <stop offset="1" stopColor="#fff" stopOpacity="0" />
                </radialGradient>
                <linearGradient id="tv-bank" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="#ffffff" />
                    <stop offset="1" stopColor="#c6d6e4" />
                </linearGradient>
            </defs>
            {/* Distant pines in the haze, then the drifts. */}
            <path d="M0 800 L40 690 L80 780 L120 660 L170 785 L215 700 L260 790 L320 650 L380 790 L430 710 L480 795 L1120 795 L1170 705 L1220 790 L1280 655 L1340 788 L1390 695 L1440 785 L1500 665 L1555 785 L1600 700 V900 H0 Z" fill="#3c566e" opacity="0.55" />
            <path d="M0 900 V820 Q240 770 560 815 T1120 800 T1600 785 V900 Z" fill="url(#tv-bank)" opacity="0.92" />
            <path d="M0 900 V868 Q380 830 800 866 T1600 846 V900 Z" fill="#f4f8fb" />
            {FLAKES_FAR.map((f, i) => (
                <circle key={i} cx={f.x.toFixed(1)} cy={f.y.toFixed(1)} r={f.r.toFixed(1)} fill="#fff" opacity={f.opacity.toFixed(2)} />
            ))}
            {FLAKES_MID.map((f, i) => (
                <circle key={i} cx={f.x.toFixed(1)} cy={f.y.toFixed(1)} r={f.r.toFixed(1)} fill="url(#tv-flake)" opacity={f.opacity.toFixed(2)} />
            ))}
            {FLAKES_NEAR.map((f, i) => (
                <circle key={i} cx={f.x.toFixed(1)} cy={f.y.toFixed(1)} r={f.r.toFixed(1)} fill="url(#tv-flake)" opacity={f.opacity.toFixed(2)} />
            ))}
        </svg>
    );
}

// ── Christmas ────────────────────────────────────────────────────────────
// Andrew 2026-11-30: "add a christmas themed background … one that maybe put
// christmas lights around the whole tv". Same rules as above: static SVG,
// painted once; the only motion is a handful of compositor-only layers.

// Lights: one string of C9 bulbs all the way around the screen. The frame is
// drawn in the full screen (preserveAspectRatio none) so it always hugs the
// edges; MenuDisplay shrinks the picture (bgFrameInset) so no bulb covers it.
// Andrew: "more real and less of a haze around it". So the light lives IN the
// glass (bright core, shaded sides, a sharp highlight), with only a tight
// glow, and twinkling brightens the bulb itself, not the air around it.
const XW = 1600, XH = 900, EDGE = 24;
const BULB_TONES = [ // [hot core, light, mid, dark]
    ['#fff1ec', '#ff7a7a', '#e01818', '#7a0505'], ['#f1fff2', '#8cf5a0', '#17a23d', '#05501a'], ['#fffbe8', '#ffe88a', '#f0b400', '#8a5c00'],
    ['#eef6ff', '#9fd0ff', '#1f6fe0', '#082f73'], ['#fff3e8', '#ffbe8a', '#f06a00', '#7f3000'], ['#fff0f8', '#ffaedb', '#e02f8f', '#740d45']];
const BULB_D = 'M-6.5 11 C-12.5 17 -12.5 28 -5 38.5 C-2.5 42 2.5 42 5 38.5 C12.5 28 12.5 17 6.5 11 Z';
function lightString(step) {
    const nx = Math.round((XW - 2 * EDGE) / step), ny = Math.round((XH - 2 * EDGE) / step);
    const sx = (XW - 2 * EDGE) / nx, sy = (XH - 2 * EDGE) / ny, pts = [];
    for (let i = 0; i < nx; i++) pts.push([EDGE + i * sx, EDGE, 0]);             // top, hanging down
    for (let i = 0; i < ny; i++) pts.push([XW - EDGE, EDGE + i * sy, 90]);       // right, pointing left
    for (let i = 0; i < nx; i++) pts.push([XW - EDGE - i * sx, XH - EDGE, 180]); // bottom, pointing up
    for (let i = 0; i < ny; i++) pts.push([EDGE, XH - EDGE - i * sy, -90]);      // left, pointing right
    return pts.map(([x, y, dir], i) => {
        const rot = dir + ((i * 53) % 25) - 12;                  // a little crooked, like a real string
        const rad = (rot * Math.PI) / 180;
        return { x, y, dir, rot, tone: i % BULB_TONES.length, cx: x - 26 * Math.sin(rad), cy: y + 26 * Math.cos(rad) };
    });
}
const BULBS = lightString(66);
const WIRE = (() => {
    let d = `M${BULBS[0].x} ${BULBS[0].y}`;
    BULBS.forEach((b, i) => {
        const n = BULBS[(i + 1) % BULBS.length], rad = (b.dir * Math.PI) / 180;
        const mx = (b.x + n.x) / 2 - 9 * Math.sin(rad), my = (b.y + n.y) / 2 + 9 * Math.cos(rad);   // sags a little
        d += ` Q${mx.toFixed(1)} ${my.toFixed(1)} ${n.x.toFixed(1)} ${n.y.toFixed(1)}`;
    });
    return d;
})();

function BulbDefs({ hot = false }) {
    return BULB_TONES.map(([core, light, mid, dark], i) => (
        <g key={i}>
            <linearGradient id={`tv-bulb${hot ? 'h' : ''}-${i}`} x1="0" y1="0" x2="1" y2="0">
                <stop offset="0" stopColor={hot ? core : light} />
                <stop offset="0.42" stopColor={hot ? light : mid} />
                <stop offset="1" stopColor={hot ? mid : dark} />
            </linearGradient>
            {!hot && (
                <radialGradient id={`tv-glow-${i}`}>
                    <stop offset="0" stopColor={light} stopOpacity="0.55" />
                    <stop offset="0.45" stopColor={mid} stopOpacity="0.18" />
                    <stop offset="1" stopColor={mid} stopOpacity="0" />
                </radialGradient>
            )}
        </g>
    ));
}

function LightsArt() {
    return (
        <svg viewBox={`0 0 ${XW} ${XH}`} preserveAspectRatio="none" style={fill} aria-hidden="true">
            <defs>
                <BulbDefs />
                <linearGradient id="tv-socket" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0" stopColor="#2f6b40" />
                    <stop offset="0.5" stopColor="#174a27" />
                    <stop offset="1" stopColor="#0a2914" />
                </linearGradient>
            </defs>
            {/* Light falling on the wall right next to each bulb: small, not a haze. */}
            {BULBS.map((b, i) => (
                <circle key={i} cx={b.cx.toFixed(1)} cy={b.cy.toFixed(1)} r="24" fill={`url(#tv-glow-${b.tone})`} />
            ))}
            {/* Two-strand twisted green wire. */}
            <path d={WIRE} fill="none" stroke="#0a2414" strokeWidth="3.6" strokeLinecap="round" />
            <path d={WIRE} fill="none" stroke="#3d7a4c" strokeWidth="1.3" strokeDasharray="5 6" strokeOpacity="0.8" />
            {BULBS.map((b, i) => (
                <g key={i} transform={`translate(${b.x.toFixed(1)} ${b.y.toFixed(1)}) rotate(${b.rot})`}>
                    <path d={BULB_D} fill={`url(#tv-bulb-${b.tone})`} />
                    {/* the lit filament area inside the glass */}
                    <ellipse cx="0" cy="25" rx="3.6" ry="8.5" fill={BULB_TONES[b.tone][0]} opacity="0.75" />
                    {/* sharp reflection on the glass */}
                    <path d="M-6.2 17 C-8.4 22 -8 28 -4.6 33" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" strokeOpacity="0.75" />
                    <rect x="-6.5" y="-2" width="13" height="14" rx="2.2" fill="url(#tv-socket)" />
                    <path d="M-6.5 2.5 H6.5 M-6.5 5.5 H6.5 M-6.5 8.5 H6.5" stroke="#06200e" strokeWidth="0.9" strokeOpacity="0.8" />
                </g>
            ))}
        </svg>
    );
}

// Twinkle: three full-screen layers, each holding a brighter copy of every
// third bulb, fading in and out out of step. Opacity on its own layer is done
// by the compositor: each SVG is painted once and never again.
const TWINKLE_SECONDS = [2.6, 3.4, 2.1];
function Twinkle({ speed }) {
    const f = { medium: 0.6, fast: 0.35 }[speed] || 1;   // a blink, not a strobe
    return (
        <>
            <style>{TWINKLE_CSS}</style>
            {TWINKLE_SECONDS.map((sec, k) => (
                <div key={k} className="tv-bg-twinkle" data-tv-bg-mover="" style={{
                    animationDuration: `${(sec * f).toFixed(2)}s`, animationDelay: `${-k * 0.7}s`,
                }}>
                    <svg viewBox={`0 0 ${XW} ${XH}`} preserveAspectRatio="none" style={fill} aria-hidden="true">
                        <defs><BulbDefs hot /></defs>
                        {BULBS.filter((_, i) => i % 3 === k).map((b, i) => (
                            <g key={i} transform={`translate(${b.x.toFixed(1)} ${b.y.toFixed(1)}) rotate(${b.rot})`}>
                                <path d={BULB_D} fill={`url(#tv-bulbh-${b.tone})`} />
                                <path d="M-6.2 17 C-8.4 22 -8 28 -4.6 33" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" />
                            </g>
                        ))}
                    </svg>
                </div>
            ))}
        </>
    );
}
const TWINKLE_CSS = `
@keyframes tv-bg-twinkle { 0%, 100% { opacity: 0; } 50% { opacity: 0.9; } }
.tv-bg-twinkle { position: absolute; inset: 0; will-change: opacity; animation-name: tv-bg-twinkle; animation-timing-function: ease-in-out; animation-iteration-count: infinite; }
@media (prefers-reduced-motion: reduce) { .tv-bg-twinkle { display: none; } }
`;

// Christmas night: a starry sky with a moon, a far-off tree line, snowy hills
// and decorated pines on both sides (the middle is behind the picture).
// Falling snow is the motion. Andrew: "make the trees look more detailed".
const STARS = scatter(30, 8, 43, 0.12).map(p => ({ x: p.x, y: p.y * 0.66, r: 0.6 + p.s * 1.6, o: 0.4 + p.r * 0.6 }));
const SPARKLE_STARS = scatter(9, 3, 53, 0.35).map(p => ({ x: p.x, y: p.y * 0.5, r: 5 + p.s * 6 }));
const TREES = [[118, 872, 470], [272, 878, 320], [392, 882, 220], [1486, 870, 490], [1336, 876, 330], [1216, 882, 215]];
const ORN_TONES = [['#ffb3b3', '#d61c1c', '#6e0505'], ['#fff0a8', '#e0a800', '#6e4f00'], ['#bfe1ff', '#2a76d6', '#0b2f66'], ['#ffffff', '#d8dee6', '#7d8896'], ['#ffd0f0', '#c2188f', '#5a0942']];
const FOREST_LINE = (() => {
    const r = seeded(59);
    let d = 'M0 900 V760', x = 0;
    while (x < 1600) {
        const w = 10 + r() * 12, h = 18 + r() * 34, base = 768 + Math.sin(x / 210) * 16;
        d += ` L${x.toFixed(0)} ${base.toFixed(0)} L${(x + w / 2).toFixed(0)} ${(base - h).toFixed(0)} L${(x + w).toFixed(0)} ${base.toFixed(0)}`;
        x += w * 0.8;
    }
    return d + ' V900 Z';
})();
const SNOW_GLINTS = scatter(40, 4, 61, 0.2).map(p => ({ x: p.x, y: 836 + p.y * 0.07, r: 0.7 + p.s * 1.3 }));
function starPath(cx, cy, r) {
    let d = '';
    for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5, rr = i % 2 ? r * 0.45 : r;
        d += `${i ? 'L' : 'M'}${(cx + rr * Math.cos(a)).toFixed(1)} ${(cy + rr * Math.sin(a)).toFixed(1)} `;
    }
    return d + 'Z';
}
const sparkle = (x, y, r) => `M${x} ${y - r} L${x + r * 0.18} ${y - r * 0.18} L${x + r} ${y} L${x + r * 0.18} ${y + r * 0.18} L${x} ${y + r} L${x - r * 0.18} ${y + r * 0.18} L${x - r} ${y} L${x - r * 0.18} ${y - r * 0.18} Z`;

// One layer of branches: a cone whose bottom edge droops into separate
// branch tips, like a real spruce.
function tierPath(x, top, bot, hw, teeth, r) {
    const h = bot - top;
    let d = `M${x.toFixed(1)} ${top.toFixed(1)} Q${(x + hw * 0.4).toFixed(1)} ${(top + h * 0.5).toFixed(1)} ${(x + hw).toFixed(1)} ${bot.toFixed(1)}`;
    for (let j = 1; j <= teeth; j++) {
        const nx = x + hw - (2 * hw * (j - 0.5)) / teeth, tx = x + hw - (2 * hw * j) / teeth;
        d += ` Q${nx.toFixed(1)} ${(bot - h * (0.1 + r() * 0.08)).toFixed(1)} ${tx.toFixed(1)} ${(bot + h * (r() * 0.07 - 0.02)).toFixed(1)}`;
    }
    return d + ` Q${(x - hw * 0.4).toFixed(1)} ${(top + h * 0.5).toFixed(1)} ${x.toFixed(1)} ${top.toFixed(1)} Z`;
}
const TIERS = [[0.42, 0.05, 0.37, 10], [0.58, 0.22, 0.31, 9], [0.73, 0.39, 0.25, 7], [0.87, 0.56, 0.18, 6], [1, 0.72, 0.11, 4]];   // apex, bottom, half-width (× h), tips
function Pine({ x, base, h, seed }) {
    const r = seeded(seed * 97 + 5);
    const tiers = TIERS.map(([apex, bot, hw, teeth]) => {
        const top = base - h * apex, b = base - h * bot, w = hw * h;
        return { top, bot: b, w, d: tierPath(x, top, b, w, teeth, r), teeth };
    });
    const needles = [], snow = [], lights = [], balls = [];
    tiers.forEach((t, ti) => {
        const th = t.bot - t.top;
        for (let k = 0; k < 16; k++) {                       // needle strokes, angled down and out
            const fy = 0.25 + r() * 0.7, side = r() < 0.5 ? -1 : 1, fx = r() * 0.85;
            const px = x + side * fx * t.w * fy, py = t.top + th * fy;
            const len = h * (0.018 + r() * 0.02);
            needles.push({ x1: px, y1: py, x2: px + side * len, y2: py + len * 0.7, light: side < 0 });
        }
        for (let j = 0; j < t.teeth; j++) {                  // snow resting on the branch tips
            if (r() < 0.35) continue;
            const tx = x + t.w - (2 * t.w * (j + 0.6)) / t.teeth;
            snow.push({ x: tx, y: t.bot - th * 0.1, rx: (t.w / t.teeth) * (0.62 + r() * 0.3), ry: h * (0.0045 + r() * 0.0035) });
        }
        if (ti < 4) {                                        // a swoop of tiny warm lights
            for (let k = 0; k <= 8; k++) {
                const u = k / 8, ly = t.top + th * (0.55 + 0.25 * Math.sin(u * Math.PI));
                const half = t.w * ((ly - t.top) / th) * 0.92;
                lights.push({ x: x - half + 2 * half * u, y: ly });
            }
            for (let k = 0; k < 3 - Math.floor(ti / 2); k++) {
                const fy = 0.5 + r() * 0.4, half = t.w * fy * 0.75;
                balls.push({ x: x - half + 2 * half * r(), y: t.top + th * fy, tone: Math.floor(r() * ORN_TONES.length) });
            }
        }
    });
    const lw = Math.max(1, h * 0.0035);
    return (
        <g>
            <rect x={x - h * 0.035} y={base - h * 0.09} width={h * 0.07} height={h * 0.09} fill="url(#tv-trunk)" />
            {tiers.map((t, i) => (
                <g key={i}>
                    <path d={t.d} fill="url(#tv-pine)" />
                    <path d={t.d} fill="url(#tv-pine-shade)" />
                </g>
            ))}
            {needles.map((n, i) => (
                <line key={i} x1={n.x1.toFixed(1)} y1={n.y1.toFixed(1)} x2={n.x2.toFixed(1)} y2={n.y2.toFixed(1)}
                    stroke={n.light ? '#3f9e5c' : '#08301a'} strokeWidth={lw} strokeLinecap="round" strokeOpacity="0.85" />
            ))}
            {snow.map((s, i) => (
                <g key={i}>
                    <ellipse cx={s.x.toFixed(1)} cy={(s.y + s.ry * 0.6).toFixed(1)} rx={s.rx.toFixed(1)} ry={s.ry.toFixed(1)} fill="#a9bfd6" />
                    <ellipse cx={s.x.toFixed(1)} cy={s.y.toFixed(1)} rx={s.rx.toFixed(1)} ry={s.ry.toFixed(1)} fill="#f7fbff" />
                </g>
            ))}
            {lights.map((l, i) => (
                <g key={i}>
                    <circle cx={l.x.toFixed(1)} cy={l.y.toFixed(1)} r={(h * 0.011).toFixed(1)} fill="#ffe9a8" opacity="0.28" />
                    <circle cx={l.x.toFixed(1)} cy={l.y.toFixed(1)} r={(h * 0.0055).toFixed(1)} fill="#fff6d6" />
                </g>
            ))}
            {balls.map((b, i) => {
                const br = h * 0.019;
                return (
                    <g key={i}>
                        <circle cx={b.x.toFixed(1)} cy={b.y.toFixed(1)} r={br.toFixed(1)} fill={`url(#tv-nb-${b.tone})`} />
                        <circle cx={(b.x - br * 0.35).toFixed(1)} cy={(b.y - br * 0.35).toFixed(1)} r={(br * 0.28).toFixed(1)} fill="#fff" opacity="0.8" />
                    </g>
                );
            })}
            <path d={starPath(x, base - h - h * 0.02, h * 0.07)} fill="url(#tv-star)" stroke="#a87400" strokeWidth={lw} />
        </g>
    );
}
function NightArt() {
    return (
        <svg viewBox={VIEW} preserveAspectRatio="xMidYMid slice" style={fill} aria-hidden="true">
            <defs>
                <linearGradient id="tv-pine" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0" stopColor="#2a8a4c" />
                    <stop offset="0.5" stopColor="#17633a" />
                    <stop offset="1" stopColor="#0a3620" />
                </linearGradient>
                <linearGradient id="tv-pine-shade" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="#000" stopOpacity="0" />
                    <stop offset="0.7" stopColor="#000" stopOpacity="0.08" />
                    <stop offset="1" stopColor="#000" stopOpacity="0.38" />
                </linearGradient>
                <linearGradient id="tv-trunk" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0" stopColor="#6b4423" />
                    <stop offset="1" stopColor="#2e1a0b" />
                </linearGradient>
                <radialGradient id="tv-star" cx="0.4" cy="0.35" r="0.7">
                    <stop offset="0" stopColor="#fff7c2" />
                    <stop offset="0.5" stopColor="#ffd23f" />
                    <stop offset="1" stopColor="#d99a00" />
                </radialGradient>
                {ORN_TONES.map(([hi, mid, lo], i) => (
                    <radialGradient key={i} id={`tv-nb-${i}`} cx="0.35" cy="0.3" r="0.8">
                        <stop offset="0" stopColor={hi} />
                        <stop offset="0.5" stopColor={mid} />
                        <stop offset="1" stopColor={lo} />
                    </radialGradient>
                ))}
                <radialGradient id="tv-moon" cx="0.42" cy="0.4" r="0.65">
                    <stop offset="0" stopColor="#fffbea" />
                    <stop offset="0.8" stopColor="#f6ecc8" />
                    <stop offset="1" stopColor="#e3d6a8" />
                </radialGradient>
                <radialGradient id="tv-moon-glow">
                    <stop offset="0.45" stopColor="#fff6d8" stopOpacity="0.18" />
                    <stop offset="1" stopColor="#fff6d8" stopOpacity="0" />
                </radialGradient>
                <linearGradient id="tv-hill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="#d9e5f1" />
                    <stop offset="1" stopColor="#8fa8c4" />
                </linearGradient>
                <linearGradient id="tv-night-bank" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="#ffffff" />
                    <stop offset="1" stopColor="#c9d8e8" />
                </linearGradient>
            </defs>
            {STARS.map((st, i) => <circle key={i} cx={st.x.toFixed(1)} cy={st.y.toFixed(1)} r={st.r.toFixed(1)} fill="#fff" opacity={st.o.toFixed(2)} />)}
            {SPARKLE_STARS.map((st, i) => <path key={i} d={sparkle(st.x, st.y, st.r)} fill="#fff" opacity="0.9" />)}
            <circle cx="1440" cy="128" r="80" fill="url(#tv-moon-glow)" />
            <circle cx="1440" cy="128" r="44" fill="url(#tv-moon)" />
            <circle cx="1428" cy="116" r="8" fill="#e2d4a4" opacity="0.6" />
            <circle cx="1452" cy="140" r="5" fill="#e2d4a4" opacity="0.55" />
            <circle cx="1446" cy="108" r="3.5" fill="#e2d4a4" opacity="0.5" />
            <circle cx="1424" cy="146" r="3" fill="#e2d4a4" opacity="0.45" />
            {/* far-off tree line, then snowy hills */}
            <path d={FOREST_LINE} fill="#152a4d" />
            <path d="M0 900 V808 Q220 772 520 798 T1080 790 T1600 778 V900 Z" fill="url(#tv-hill)" />
            <path d="M0 900 V840 Q300 806 640 834 T1250 826 T1600 818 V900 Z" fill="url(#tv-night-bank)" />
            {TREES.map(([x, base, h], i) => <Pine key={i} x={x} base={base} h={h} seed={i} />)}
            <path d="M0 900 V878 Q400 856 820 876 T1600 868 V900 Z" fill="#f6f9fc" />
            <path d="M0 900 V892 Q500 880 1000 892 T1600 886 V900 Z" fill="#dbe6f1" />
            {SNOW_GLINTS.map((g, i) => <circle key={i} cx={g.x.toFixed(1)} cy={g.y.toFixed(1)} r={g.r.toFixed(1)} fill="#fff" />)}
        </svg>
    );
}

// Ornaments: a pine garland across the top with glass baubles hanging down
// both sides, on deep red with a little gold sparkle.
const SPARKLES = scatter(16, 9, 47, 0.25).map(p => ({ x: p.x, y: p.y, r: 2 + p.s * 5, o: 0.18 + p.r * 0.3 }));
const garlandY = (x) => 34 + 70 * Math.abs(Math.sin((Math.PI * x) / 800));
const GARLAND = Array.from({ length: 92 }, (_, i) => {
    const x = (i / 91) * 1600;
    return { x, y: garlandY(x) + ((i * 29) % 13) - 6, r: 24 + ((i * 17) % 11), c: ['#0f4d2a', '#16693a', '#0b3d21', '#1d7a45'][i % 4] };
});
const BAUBLES = [[72, 120, 40, 0], [176, 250, 50, 1], [286, 160, 36, 2], [398, 300, 44, 3], [1528, 200, 46, 1], [1420, 105, 38, 0], [1310, 280, 52, 2], [1202, 170, 36, 3]];
const BAUBLE_TONES = [['#fff1b8', '#d4a017', '#7a5800'], ['#ffffff', '#c9d3de', '#6d7b8a'], ['#b8f5c8', '#1f8a46', '#0b4021'], ['#ffffff', '#e8eef5', '#9fb0c2']];
function OrnamentsArt() {
    return (
        <svg viewBox={VIEW} preserveAspectRatio="xMidYMid slice" style={fill} aria-hidden="true">
            <defs>
                {BAUBLE_TONES.map(([hi, mid, lo], i) => (
                    <radialGradient key={i} id={`tv-orn-${i}`} cx="0.35" cy="0.3" r="0.85">
                        <stop offset="0" stopColor={hi} />
                        <stop offset="0.45" stopColor={mid} />
                        <stop offset="1" stopColor={lo} />
                    </radialGradient>
                ))}
                <linearGradient id="tv-orn-cap" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0" stopColor="#8a6a1c" />
                    <stop offset="0.5" stopColor="#f3d27a" />
                    <stop offset="1" stopColor="#8a6a1c" />
                </linearGradient>
            </defs>
            {SPARKLES.map((p, i) => (
                <path key={i} d={`M${p.x} ${p.y - p.r * 2} L${p.x + p.r * 0.4} ${p.y} L${p.x} ${p.y + p.r * 2} L${p.x - p.r * 0.4} ${p.y} Z M${p.x - p.r * 2} ${p.y} L${p.x} ${p.y - p.r * 0.4} L${p.x + p.r * 2} ${p.y} L${p.x} ${p.y + p.r * 0.4} Z`}
                    fill="#f3d27a" opacity={p.o.toFixed(2)} />
            ))}
            {BAUBLES.map(([x, len, r, tone], i) => {
                const top = garlandY(x), cy = top + len + r;
                return (
                    <g key={i}>
                        <line x1={x} y1={top} x2={x} y2={cy - r - r * 0.2} stroke="#e2c26a" strokeWidth="2.2" />
                        <circle cx={x + 4} cy={cy + 6} r={r} fill="#2a0306" opacity="0.35" />
                        <circle cx={x} cy={cy} r={r} fill={`url(#tv-orn-${tone})`} />
                        <path d={`M${x - r} ${cy} Q${x} ${cy + r * 0.32} ${x + r} ${cy}`} fill="none" stroke="#b3141f" strokeWidth={r * 0.14} strokeOpacity="0.55" />
                        <rect x={x - r * 0.24} y={cy - r - r * 0.2} width={r * 0.48} height={r * 0.26} rx={r * 0.05} fill="url(#tv-orn-cap)" />
                        <ellipse cx={x - r * 0.36} cy={cy - r * 0.34} rx={r * 0.16} ry={r * 0.28} fill="#fff" opacity="0.55" transform={`rotate(-30 ${x - r * 0.36} ${cy - r * 0.34})`} />
                    </g>
                );
            })}
            {GARLAND.map((g, i) => <circle key={i} cx={g.x.toFixed(1)} cy={g.y.toFixed(1)} r={g.r} fill={g.c} />)}
            {GARLAND.filter((_, i) => i % 6 === 3).map((g, i) => (
                <circle key={i} cx={g.x.toFixed(1)} cy={(g.y + 8).toFixed(1)} r="7" fill={['#ffd23f', '#ff3b3b', '#ffffff'][i % 3]} />
            ))}
        </svg>
    );
}

// Plaid: red and green tartan with a thin gold line, as an SVG pattern so the
// checks are the same size on the TV and in the editor's small swatch.
function PlaidArt() {
    return (
        <svg viewBox={VIEW} preserveAspectRatio="xMidYMid slice" style={fill} aria-hidden="true">
            <defs>
                <pattern id="tv-plaid" width="180" height="180" patternUnits="userSpaceOnUse">
                    <rect width="180" height="180" fill="#9e1520" />
                    <rect x="0" width="64" height="180" fill="#0f3d25" opacity="0.72" />
                    <rect x="112" width="14" height="180" fill="#0f3d25" opacity="0.6" />
                    <rect x="88" width="3" height="180" fill="#e9c46a" opacity="0.75" />
                    <rect y="0" width="180" height="64" fill="#0f3d25" opacity="0.55" />
                    <rect y="112" width="180" height="14" fill="#0f3d25" opacity="0.5" />
                    <rect y="88" width="180" height="3" fill="#e9c46a" opacity="0.7" />
                    <rect width="64" height="64" fill="#000" opacity="0.18" />
                </pattern>
            </defs>
            <rect width="1600" height="900" fill="url(#tv-plaid)" />
        </svg>
    );
}

// Motion: mostly on the sides, because the middle sits behind the picture. The
// keyframes end off-screen so the loop is invisible. A negative delay spreads
// them out from the first frame, with no JS involved.
const MOVER_COLUMNS = [3, 9, 15, 21, 27, 31, 69, 73, 79, 85, 91, 97];
export const MOTION_COUNTS = { fall: 14, snow: 20, 'xmas-night': 20, 'xmas-lights': TWINKLE_SECONDS.length };
const MOTION_CSS = `
@keyframes tv-bg-fall { from { transform: translate3d(0,-14vh,0) rotate(0deg); } to { transform: translate3d(3vw,114vh,0) rotate(300deg); } }
@keyframes tv-bg-snow { from { transform: translate3d(0,-8vh,0); } to { transform: translate3d(-2vw,108vh,0); } }
.tv-bg-mover { position: absolute; top: 0; will-change: transform; animation-timing-function: linear; animation-iteration-count: infinite; }
@media (prefers-reduced-motion: reduce) { .tv-bg-mover { display: none; } }
`;

const SPEED_FACTOR = { medium: 0.5, fast: 0.25 };   // medium 27–45 s, fast 14–23 s

function Movers({ kind, speed }) {
    const n = MOTION_COUNTS[kind] || 0;
    const items = [];
    for (let i = 0; i < n; i++) {
        const k = (i * 7) % 5;                      // 0..4, repeatable variety
        const dur = (55 + k * 9) * (SPEED_FACTOR[speed] || 1);   // slow 55–91 s top to bottom
        const size = kind === 'fall' ? 3 + k * 0.7 : 0.8 + k * 0.5;   // vmin
        items.push(
            <div key={i} className="tv-bg-mover" data-tv-bg-mover="" style={{
                left: `${MOVER_COLUMNS[(i * 5) % MOVER_COLUMNS.length]}%`,
                width: `${size}vmin`,
                height: `${size}vmin`,
                opacity: kind === 'fall' ? 0.85 : 0.75,
                animationName: kind === 'fall' ? 'tv-bg-fall' : 'tv-bg-snow',
                animationDuration: `${dur}s`,
                animationDelay: `${-((i + 0.5) / n) * dur}s`,
            }}>
                {kind === 'fall' ? (
                    <svg viewBox="0 0 100 114" style={{ width: '100%', height: '100%', display: 'block' }} aria-hidden="true">
                        <path d={LEAF} fill={LEAF_COLORS[i % LEAF_COLORS.length]} />
                        <path d={MAPLE_VEINS} fill="none" stroke="#4a1a08" strokeOpacity="0.5" strokeWidth="1.6" />
                    </svg>
                ) : (
                    <div style={{ width: '100%', height: '100%', borderRadius: '50%', background: 'radial-gradient(circle, #fff 0%, rgba(255,255,255,.75) 55%, rgba(255,255,255,0) 100%)' }} />
                )}
            </div>,
        );
    }
    return (
        <>
            <style>{MOTION_CSS}</style>
            {items}
        </>
    );
}

// Takes primitives (not the config object) so memo holds across the 30-second
// clock re-renders of the page around it.
function TvBackgroundLayer({ kind, color, motion = false, speed }) {
    if (kind !== 'color' && !BACKDROP[kind]) return null;   // black / unknown: nothing
    const style = kind === 'color' ? { backgroundColor: color } : BACKDROP[kind];
    return (
        <div data-tv-background={kind} aria-hidden="true"
            style={{ position: 'absolute', inset: 0, zIndex: 0, overflow: 'hidden', pointerEvents: 'none', contain: 'strict', ...style }}>
            {kind === 'fall' && <FallArt />}
            {kind === 'snow' && <SnowArt />}
            {kind === 'xmas-lights' && <LightsArt />}
            {kind === 'xmas-night' && <NightArt />}
            {kind === 'xmas-ornaments' && <OrnamentsArt />}
            {kind === 'xmas-plaid' && <PlaidArt />}
            {motion && kind === 'xmas-lights' && <Twinkle speed={speed} />}
            {motion && (kind === 'fall' || kind === 'snow' || kind === 'xmas-night') && <Movers kind={kind} speed={speed} />}
        </div>
    );
}

export default memo(TvBackgroundLayer);
