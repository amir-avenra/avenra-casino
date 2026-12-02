      "use strict";
      /* ================= PENALTY SCENE ENGINE =================
         One <canvas> draws the whole penalty: the stadium photo, a
         pseudo-3D ball (real flight + gravity + bounce + spin), a net
         that really ripples (wave-equation grid), and a goalkeeper
         rebuilt as a jointed puppet from the keeper sprite (head,
         trunk, two arms, two shins) so the dive is a real dive: crouch,
         push-off, arms reaching for the ball, body rotating to the
         side, a fall, a slide, dust, then getting back up.

         Everything is DETERMINISTIC from the server result (the zones
         and goal/save) plus a seed (match id + kick number), so both
         players see the identical picture. The engine never decides
         the result - it only plays what the server already decided. */
      var PenScene = (function () {
        var IMG_W = 768, IMG_H = 1365;
        var GOAL_Z = 11;                 // metres from the spot to the goal line
        var BALL_R = 0.11, BALL_BOOST = 1.25;
        var ZX = [-2.35, 0, 2.35], ZY_TOP = 1.78, ZY_BOT = 0.55;
        var KS = 0.68;                   // keeper sprite scale at the goal line
        var KROOT = [160, 215];          // keeper pivot (hips) in sprite pixels
        var STAND_Y = 665 - (335 - 215) * KS;  // keeper hip height standing on the line
        var KX0 = 384;
        var NET = { x0: 104, y0: 306, x1: 664, y1: 650, cell: 12 };

        function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
        function lerp(a, b, t) { return a + (b - a) * t; }
        function sstep(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
        function mulberry(a) {
          return function () {
            a |= 0; a = a + 0x6D2B79F5 | 0;
            var t = Math.imul(a ^ a >>> 15, 1 | a);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
          };
        }
        function hashStr(s) {
          var h = 2166136261;
          s = String(s);
          for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
          return h >>> 0;
        }

        // pinhole projection calibrated to the stadium photo
        function proj(X, Y, Z) {
          var s = 1168 / (3.245 + Z);
          var k = 1 + 0.87 * clamp(Z / 11, 0, 1.15);
          return { x: 384 + X * s, y: 513 + 1.853 * s - Y * s * k, s: s, k: k };
        }
        function zoneTarget(z, rng, jit) {
          var col = z % 3, row = (z / 3) | 0;
          var j = jit == null ? 1 : jit;
          return {
            X: ZX[col] + (rng() * 2 - 1) * 0.55 * j * (col === 1 ? 0.7 : 1),
            Y: (row === 0 ? ZY_TOP : ZY_BOT) + (rng() * 2 - 1) * 0.3 * j,
          };
        }

        /* ---------------- keeper rig ---------------- */
        function mirrorPoly(p) { return p.map(function (q) { return [320 - q[0], q[1]]; }); }
        var POLY_ARM_R = [[216, 78], [250, 60], [332, 90], [332, 232], [262, 232], [222, 170], [214, 152]];
        var POLY_ARM_L = mirrorPoly(POLY_ARM_R);
        var POLY_TRUNK = [[100, 62], [220, 62], [217, 96], [215, 150], [224, 172], [238, 205], [240, 250],
                          [80, 250], [82, 205], [96, 172], [105, 150], [103, 96]];
        var POLY_HEAD = [[96, -8], [226, -8], [226, 70], [96, 70]];
        var POLY_SHIN_L = [[74, 228], [144, 228], [144, 340], [66, 340]];
        var POLY_SHIN_R = mirrorPoly(POLY_SHIN_L);
        var PIV_SH_L = [100, 100], PIV_SH_R = [220, 100], PIV_NECK = [160, 66];
        var PIV_KNEE_L = [108, 236], PIV_KNEE_R = [212, 236];
        var GLOVE_L = [30, 190], GLOVE_R = [290, 190];

        function polyPath(ctx, p) {
          ctx.beginPath();
          ctx.moveTo(p[0][0], p[0][1]);
          for (var i = 1; i < p.length; i++) ctx.lineTo(p[i][0], p[i][1]);
          ctx.closePath();
        }
        function drawPart(ctx, img, poly, piv, ang, stretchY) {
          ctx.save();
          if (ang || stretchY) {
            ctx.translate(piv[0], piv[1]);
            if (ang) ctx.rotate(ang);
            if (stretchY) ctx.scale(1, 1 + stretchY);
            ctx.translate(-piv[0], -piv[1]);
          }
          polyPath(ctx, poly);
          ctx.clip();
          ctx.drawImage(img, 0, 0);
          ctx.restore();
        }
        // K: {x,y,rot,sx,sy,aL,aR,kL,kR,ext,head}  aL>0 / aR<0 raise the arms
        function drawKeeper(ctx, img, K, alpha) {
          ctx.save();
          if (alpha != null && alpha < 1) ctx.globalAlpha = alpha;
          ctx.translate(K.x, K.y);
          ctx.rotate(K.rot);
          ctx.scale(KS * K.sx, KS * K.sy);
          ctx.translate(-KROOT[0], -KROOT[1]);
          drawPart(ctx, img, POLY_ARM_L, PIV_SH_L, K.aL, 0);
          drawPart(ctx, img, POLY_ARM_R, PIV_SH_R, K.aR, 0);
          drawPart(ctx, img, POLY_SHIN_L, PIV_KNEE_L, K.kL, K.ext);
          drawPart(ctx, img, POLY_SHIN_R, PIV_KNEE_R, K.kR, K.ext);
          drawPart(ctx, img, POLY_TRUNK, null, 0, 0);
          drawPart(ctx, img, POLY_HEAD, PIV_NECK, K.head, 0);
          ctx.restore();
        }
        function toWorld(K, lx, ly) {
          var x = (lx - KROOT[0]) * KS * K.sx, y = (ly - KROOT[1]) * KS * K.sy;
          var c = Math.cos(K.rot), s = Math.sin(K.rot);
          return [K.x + x * c - y * s, K.y + x * s + y * c];
        }
        function gloveLocal(side, a) { // sprite-space glove position after turning the arm by a
          var pv = side < 0 ? PIV_SH_L : PIV_SH_R, gl = side < 0 ? GLOVE_L : GLOVE_R;
          var dx = gl[0] - pv[0], dy = gl[1] - pv[1], c = Math.cos(a), s = Math.sin(a);
          return [pv[0] + dx * c - dy * s, pv[1] + dx * s + dy * c];
        }
        function gloveWorld(K, side) {
          var a = side < 0 ? K.aL : K.aR;
          var g = gloveLocal(side, a);
          return toWorld(K, g[0], g[1]);
        }
        function newPose() {
          return { x: KX0, y: STAND_Y, rot: 0, sx: 1, sy: 1, aL: 0, aR: 0, kL: 0, kR: 0, ext: 0, head: 0 };
        }
        function copyPose(p) { var o = {}; for (var k in p) o[k] = p[k]; return o; }
        function mixPose(a, b, t) {
          var o = {};
          for (var k in a) o[k] = lerp(a[k], b[k], t);
          return o;
        }
        var R_UP_IN = 2.62;   // radians the left arm turns to point up and slightly inward

        // the pose the keeper reaches at the moment the ball arrives
        function divePose(zone, tx, ty) {
          var col = zone % 3, row = (zone / 3) | 0, top = row === 0;
          var P = newPose(), hands;
          var dir = col === 0 ? -1 : col === 2 ? 1 : 0;
          if (dir !== 0) {
            P.rot = dir * (top ? 0.86 : 1.36);
            var nearA = 2.28, farA = top ? 2.0 : 1.75;
            if (dir < 0) { P.aL = nearA; P.aR = -farA; } else { P.aR = -nearA; P.aL = farA; }
            P.kL = -dir * 0.42; P.kR = -dir * 0.78;
            P.head = -P.rot * 0.45;
            P.sy = 1.07; P.sx = 0.97;
            hands = [dir < 0 ? gloveWorld(P, -1) : gloveWorld(P, 1)];
          } else if (top) {
            P.aL = R_UP_IN; P.aR = -R_UP_IN;
            P.ext = 0.16; P.sy = 1.05; P.sx = 0.98; P.kL = 0.1; P.kR = -0.1;
            hands = [gloveWorld(P, -1), gloveWorld(P, 1)];
          } else {
            P.aL = -0.95; P.aR = 0.95; P.sy = 0.9; P.sx = 1.06;
            P.kL = -0.3; P.kR = 0.3;
            hands = [gloveWorld(P, -1), gloveWorld(P, 1)];
          }
          var hx = 0, hy = 0;
          for (var i = 0; i < hands.length; i++) { hx += hands[i][0]; hy += hands[i][1]; }
          hx /= hands.length; hy /= hands.length;
          P.x = tx - (hx - P.x); P.y = ty - (hy - P.y);
          if (dir === 0 && !top) P.y = Math.max(P.y, STAND_Y + 2);
          return P;
        }
        function groundY(rot, sy) {   // hip height when the keeper lies / stands on the ground
          return STAND_Y + 56 * Math.min(1, Math.abs(rot) / 1.35) + (sy < 1 ? 4 : 0);
        }

        /* ---------------- ball ---------------- */
        var DODECA = (function () {  // the 12 pentagon centres of a football
          var p = (1 + Math.sqrt(5)) / 2, v = [], i, a;
          var base = [[0, 1, p], [0, -1, p], [0, 1, -p], [0, -1, -p]];
          for (i = 0; i < 4; i++) {
            a = base[i];
            v.push([a[0], a[1], a[2]], [a[1], a[2], a[0]], [a[2], a[0], a[1]]);
          }
          return v.map(function (q) { var l = Math.hypot(q[0], q[1], q[2]); return [q[0] / l, q[1] / l, q[2] / l]; });
        })();
        function matMul(A, B) {
          var o = [], i, j, k;
          for (i = 0; i < 3; i++) for (j = 0; j < 3; j++) {
            var s = 0; for (k = 0; k < 3; k++) s += A[i * 3 + k] * B[k * 3 + j];
            o[i * 3 + j] = s;
          }
          return o;
        }
        function rotAxis(ax, ay, az, ang) {
          var l = Math.hypot(ax, ay, az) || 1; ax /= l; ay /= l; az /= l;
          var c = Math.cos(ang), s = Math.sin(ang), t = 1 - c;
          return [t * ax * ax + c, t * ax * ay - s * az, t * ax * az + s * ay,
                  t * ax * ay + s * az, t * ay * ay + c, t * ay * az - s * ax,
                  t * ax * az - s * ay, t * ay * az + s * ax, t * az * az + c];
        }
        function drawBall(ctx, x, y, r, R, sqx, sqy, sqa, alpha) {
          ctx.save();
          if (alpha != null && alpha < 1) ctx.globalAlpha *= alpha;
          ctx.translate(x, y);
          if (sqa) ctx.rotate(sqa);
          if (sqx !== 1 || sqy !== 1) ctx.scale(sqx, sqy);
          if (sqa) ctx.rotate(-sqa);
          var g = ctx.createRadialGradient(-r * 0.35, -r * 0.4, r * 0.1, 0, 0, r);
          g.addColorStop(0, '#ffffff'); g.addColorStop(0.55, '#eef0f2'); g.addColorStop(1, '#a9afb8');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(0, 0, r, 0, 6.2832); ctx.fill();
          ctx.save();
          ctx.beginPath(); ctx.arc(0, 0, r, 0, 6.2832); ctx.clip();
          ctx.fillStyle = '#1a1d24';
          for (var i = 0; i < DODECA.length; i++) {
            var v = DODECA[i];
            var vx = R[0] * v[0] + R[1] * v[1] + R[2] * v[2];
            var vy = R[3] * v[0] + R[4] * v[1] + R[5] * v[2];
            var vz = R[6] * v[0] + R[7] * v[1] + R[8] * v[2];
            if (vz < -0.12) continue;
            var px = vx * r * 0.86, py = vy * r * 0.86;
            var rr = r * 0.34, fore = clamp(vz + 0.25, 0.15, 1);
            var ang = Math.atan2(py, px);
            ctx.save();
            ctx.translate(px, py); ctx.rotate(ang);
            ctx.scale(fore, 1);
            ctx.beginPath();
            for (var k = 0; k < 5; k++) {
              var a = k * 1.2566 + 0.3;
              var qx = Math.cos(a) * rr, qy = Math.sin(a) * rr;
              if (k) ctx.lineTo(qx, qy); else ctx.moveTo(qx, qy);
            }
            ctx.closePath(); ctx.fill();
            ctx.restore();
          }
          // shading over the patches so it reads as a sphere
          var sh = ctx.createRadialGradient(-r * 0.35, -r * 0.4, r * 0.2, 0, 0, r * 1.05);
          sh.addColorStop(0, 'rgba(255,255,255,0.18)'); sh.addColorStop(0.6, 'rgba(0,0,0,0)'); sh.addColorStop(1, 'rgba(8,12,24,0.5)');
          ctx.fillStyle = sh; ctx.fillRect(-r, -r, r * 2, r * 2);
          ctx.restore();
          ctx.restore();
        }

        /* ---------------- scene factory ---------------- */
        function create(canvas, opts) {
          opts = opts || {};
          var ctx = canvas.getContext('2d');
          var S = {
            ready: false, running: false, manual: false, timeScale: 1,
            W: 0, H: 0, dpr: 1, vs: 1, ox: 0, oy: 0,
            t: 0, anim: null, lean: 0, leanTarget: 0, idleT: 0,
            parts: [], flashes: [], netOn: false, netT: 0,
            cam: { z: 1, tz: 1, fx: 384, fy: 520, shx: 0, shy: 0, shake: 0 },
            flash: 0, vig: 0.15, lastTs: 0, frame: 0,
            keeper: newPose(), keeperAlpha: 1,
            ball: null, spotBall: true,
            onEvent: opts.onEvent || function () {},
          };
          var imgBg = new Image(), imgKeeper = new Image();
          var loaded = 0;
          function done() { if (++loaded === 2) { S.ready = true; } }
          imgBg.onload = done; imgKeeper.onload = done;
          imgBg.onerror = done; imgKeeper.onerror = done; // a missing image must not freeze the scene: the procedural ball still flies
          imgBg.src = opts.stadium || 'penalty-stadium.jpg';
          imgKeeper.src = opts.keeper || 'penalty-keeper.webp';

          // living stands: the looping video is shown only above the bar and
          // beside the goal, with soft edges (the net itself stays the photo).
          var vid = null, vcv = null, vctx = null;
          if (opts.video !== false) {
            try {
              vid = document.createElement('video');
              vid.muted = true; vid.loop = true; vid.playsInline = true; vid.setAttribute('playsinline', '');
              vid.preload = 'auto'; vid.src = opts.videoSrc || 'penalty-stadium.mp4';
              vcv = document.createElement('canvas'); vcv.width = 384; vcv.height = 330;
              vctx = vcv.getContext('2d');
              var tp = function () { var p = vid.play(); if (p && p.catch) p.catch(function () {}); };
              tp(); S.kickVideo = tp;
            } catch (e) { vid = null; }
          }

          // net wave grid
          var NCX = Math.ceil((NET.x1 - NET.x0) / NET.cell), NCY = Math.ceil((NET.y1 - NET.y0) / NET.cell);
          var nh = new Float32Array(NCX * NCY), nv = new Float32Array(NCX * NCY);
          var nimp = { x: 384, y: 480 };

          function rngFor(seed) { return mulberry(hashStr(seed)); }

          S.resize = function () {
            var r = canvas.getBoundingClientRect();
            var W = Math.max(50, Math.round(r.width)), H = Math.max(50, Math.round(r.height));
            var dpr = Math.min(2, window.devicePixelRatio || 1);
            S.W = W; S.H = H; S.dpr = dpr;
            canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
            var s = Math.min(W / 700, H / 1000);
            S.vs = s;
            S.ox = W / 2 - 384 * s;
            S.oy = H / 2 - 735 * s;   // image y=735 sits in the middle of the view
            S.dirty = true;
          };
          // image-space -> canvas css px (camera not included)
          S.toCss = function (x, y) { return { x: S.ox + x * S.vs, y: S.oy + y * S.vs }; };
          S.zoneRect = function (z) {
            var col = z % 3, row = (z / 3) | 0, cw = 2.44 * 82;
            var x0 = 384 + (col - 1.5) * cw, x1 = x0 + cw;
            var y0 = row === 0 ? 291 : 478, y1 = row === 0 ? 478 : 665;
            var a = S.toCss(x0, y0), b = S.toCss(x1, y1);
            return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
          };
          S.goalRect = function () {
            var a = S.toCss(84, 291), b = S.toCss(684, 665);
            return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
          };

          /* ---- particles ---- */
          function spark(o) { S.parts.push(o); }
          function dust(x, y, n, power, dir) {
            for (var i = 0; i < n; i++) {
              spark({ k: 'dust', x: x + (Math.random() - 0.5) * 30, y: y - Math.random() * 6,
                vx: (dir || 0) * power * 20 + (Math.random() - 0.5) * power * 70, vy: -Math.random() * power * 40 - 10,
                g: 60, life: 0.7 + Math.random() * 0.5, max: 1.2, size: 8 + Math.random() * 14, col: '190,176,140' });
            }
          }
          function grass(x, y, n, power) {
            for (var i = 0; i < n; i++) {
              spark({ k: 'grass', x: x + (Math.random() - 0.5) * 40, y: y,
                vx: (Math.random() - 0.5) * 220 * power, vy: -(80 + Math.random() * 220) * power,
                g: 900, life: 0.7 + Math.random() * 0.4, max: 1.1, size: 3 + Math.random() * 3,
                rot: Math.random() * 6, vr: (Math.random() - 0.5) * 18, col: Math.random() < 0.5 ? '70,150,60' : '40,110,40' });
            }
          }
          function sparks(x, y, n) {
            for (var i = 0; i < n; i++) {
              var a = Math.random() * 6.28, sp = 120 + Math.random() * 260;
              spark({ k: 'spark', x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, g: 400,
                life: 0.35 + Math.random() * 0.3, max: 0.65, size: 2.4, col: '255,235,170' });
            }
          }
          function confetti(n) {
            var cols = ['#facc15', '#4ade80', '#38bdf8', '#f472b6', '#fb923c', '#ffffff'];
            for (var i = 0; i < n; i++) {
              spark({ k: 'conf', x: 40 + Math.random() * 690, y: 140 + Math.random() * 80,
                vx: (Math.random() - 0.5) * 90, vy: 40 + Math.random() * 110, g: 150,
                life: 2.2 + Math.random() * 1.4, max: 3.6, size: 5 + Math.random() * 5,
                rot: Math.random() * 6, vr: (Math.random() - 0.5) * 12, col: cols[(Math.random() * cols.length) | 0],
                sway: Math.random() * 6 });
            }
          }
          S.confetti = confetti;
          function camFlash(n) {
            for (var i = 0; i < n; i++) {
              S.flashes.push({ x: 20 + Math.random() * 728, y: 190 + Math.random() * 360, life: 0, max: 0.09 + Math.random() * 0.12,
                delay: Math.random() * 0.9, s: 8 + Math.random() * 14 });
            }
          }
          S.camFlash = camFlash;

          /* ---- net ---- */
          function netHit(x, y, amp) {
            nimp.x = x; nimp.y = y;
            var cx = (x - NET.x0) / NET.cell, cy = (y - NET.y0) / NET.cell;
            for (var j = 0; j < NCY; j++) for (var i = 0; i < NCX; i++) {
              var d2 = (i - cx) * (i - cx) + (j - cy) * (j - cy);
              nv[j * NCX + i] += amp * Math.exp(-d2 / 14);
            }
            S.netOn = true;
          }
          function netStep(dt) {
            var n = Math.max(1, Math.round(dt * 60)), e = 0, i, j;
            for (var s = 0; s < n; s++) {
              for (j = 1; j < NCY - 1; j++) for (i = 1; i < NCX - 1; i++) {
                var id = j * NCX + i;
                var lap = nh[id - 1] + nh[id + 1] + nh[id - NCX] + nh[id + NCX] - 4 * nh[id];
                nv[id] = (nv[id] + 0.22 * lap) * 0.972;
              }
              for (j = 1; j < NCY - 1; j++) for (i = 1; i < NCX - 1; i++) {
                var k = j * NCX + i; nh[k] += nv[k] * 0.8 * (1 - 0.0);
                nh[k] *= 0.9985;
              }
            }
            for (i = 0; i < nh.length; i++) e += Math.abs(nh[i]) + Math.abs(nv[i]);
            if (e < 0.4) { S.netOn = false; nh.fill(0); nv.fill(0); }
          }
          function drawNet() {
            if (!S.netOn) return;
            var c = NET.cell;
            for (var j = 1; j < NCY - 1; j++) {
              for (var i = 1; i < NCX - 1; i++) {
                var h = nh[j * NCX + i];
                if (h > -0.35 && h < 0.35) continue;
                var x = NET.x0 + i * c, y = NET.y0 + j * c;
                var dx = x + c / 2 - nimp.x, dy = y + c / 2 - nimp.y;
                var d = Math.hypot(dx, dy) + 70;
                var ox = dx / d * h * 1.6, oy = dy / d * h * 1.6 + h * 0.5;
                ctx.drawImage(imgBg, x - ox, y - oy, c, c, x, y, c, c);
              }
            }
          }

          /* ---- reset ---- */
          S.reset = function () {
            S.anim = null; S.keeper = newPose(); S.keeperAlpha = 1;
            S.ball = null; S.spotBall = true; S.parts.length = 0; S.flashes.length = 0;
            nh.fill(0); nv.fill(0); S.netOn = false;
            S.cam.tz = 1; S.cam.z = 1; S.cam.shake = 0; S.flash = 0; S.vig = 0.15;
            S.t = 0;
          };
          S.setLean = function (zone) {
            if (zone == null || zone < 0) { S.leanTarget = 0; S.leanZone = -1; return; }
            S.leanZone = zone;
            var col = zone % 3, row = (zone / 3) | 0;
            S.leanTarget = col === 0 ? -1 : col === 2 ? 1 : 0;
            S.leanRow = row;
            S.leanMid = col === 1 ? (row === 0 ? 1 : -1) : 0;
          };
          S.isBusy = function () { return !!S.anim; };

          /* ---------------- the kick ---------------- */
          S.play = function (lk, o) {
            o = o || {};
            var rng = rngFor((o.seed != null ? o.seed : 'k') + ':' + lk.shotZone + ':' + lk.diveZone);
            var goal = !!lk.goal, save = !goal;
            var top = lk.shotZone < 3, col = lk.shotZone % 3;
            var T = (top ? 0.62 : 0.55) + rng() * 0.04;
            var PRE = o.pre != null ? o.pre : 0.7;
            var tgt = zoneTarget(lk.shotZone, rng, 1);
            var wood = null;
            if (goal && top) {
              var p = rng();
              if (col !== 1 && p < 0.16) { wood = 'post'; tgt.X = (col === 0 ? -1 : 1) * 3.52; tgt.Y = 1.7 + rng() * 0.4; }
              else if (p < 0.26) { wood = 'bar'; tgt.Y = 2.33; }
            }
            var curl = (rng() * 2 - 1) * 0.3;
            var A = {
              t: 0, PRE: PRE, T: T, tc: PRE + T, tgt: tgt, goal: goal, save: save, wood: wood, curl: curl,
              rng: rng, shotZone: lk.shotZone, diveZone: lk.diveZone, phase: 'pre', fired: {},
              slowFrom: PRE + T - 0.28, slowTo: PRE + T + 0.5, resetAt: o.resetAt || 2.55, endAt: o.endAt || 3.55,
              hold: false, parry: false, ballState: null, ballAlpha: 1, throwT: -1,
              R: [1, 0, 0, 0, 1, 0, 0, 0, 1], spin: [0, 0, 0], trail: [],
              kLand: false, kv: [0, 0], kPos: null, kPose: null, kStart: null, kEnd: null, dir: 0,
              boot: -1,
            };
            // keeper's own target: the ball itself on a save, his zone's centre otherwise
            var kt;
            var kcol = lk.diveZone % 3;
            if (save) kt = proj(tgt.X, tgt.Y, GOAL_Z);
            else {
              var kg = zoneTarget(lk.diveZone, rng, 0.45);
              kt = proj(kg.X, kg.Y, GOAL_Z);
            }
            A.kEnd = divePose(lk.diveZone, kt.x, kt.y);
            // never let the keeper go through the ground
            A.kEnd.y = Math.min(A.kEnd.y, groundY(A.kEnd.rot, A.kEnd.sy));
            A.kStart = newPose();
            A.kStart.x = S.keeper.x; A.kStart.y = S.keeper.y; // starts from where he stands
            A.dir = kcol === 0 ? -1 : kcol === 2 ? 1 : 0;
            A.kReact = 0.07; A.kDur = Math.max(0.3, A.tc - A.kReact - PRE);
            A.catchIt = save && (lk.shotZone >= 3 && col === 1 ? true : rng() < 0.45);
            S.anim = A; S.t = 0; S.spotBall = true; S.ball = null;
            // keep the spin the ball will have
            A.spin = [(top ? -1 : -0.4) * 26, (rng() * 2 - 1) * 9 + curl * 20, (rng() * 2 - 1) * 8];
            S.cam.tz = 1.05; S.cam.fx = 384; S.cam.fy = 560;
            S.leanTarget = 0;
            S.onEvent('start', { goal: goal, top: top, col: col });
            if (o.fast) S.advance(PRE - 0.001, true);
          };

          // ball position while still on the grass/in the air toward the goal
          function flightBall(A, tf) {
            var u = clamp(tf / A.T, 0, 1);
            var uz = u * (1.1 - 0.1 * u);
            var X = A.tgt.X * u + A.curl * Math.sin(Math.PI * u) * (A.shotZone % 3 === 1 ? 0.4 : 1) * 1.4;
            var arc = A.shotZone < 3 ? 0.55 : 0.1;
            var Y = BALL_R + (A.tgt.Y - BALL_R) * u + arc * 4 * u * (1 - u);
            // ground-ball: skims the turf in the first metres
            if (A.shotZone >= 3) Y = BALL_R + (A.tgt.Y - BALL_R) * Math.pow(u, 1.6) + arc * 4 * u * (1 - u);
            return { X: X, Y: Y, Z: GOAL_Z * uz };
          }

          function ballBoot(A, t) { // 0..1 progress of the boot swing around the strike
            return clamp((t - (A.PRE - 0.17)) / 0.2, 0, 1.4);
          }

          S.advance = function (dt, quiet) {
            var A = S.anim;
            S.idleT += dt;
            S.leanCur = (S.leanCur || 0) + ((S.leanTarget || 0) - (S.leanCur || 0)) * Math.min(1, dt * 9);
            if (A) {
              // time scale (slow-mo around the save/goal)
              var sc = 1;
              if (A.t > A.slowFrom - 0.1) {
                sc = 1 - 0.6 * (sstep((A.t - (A.slowFrom - 0.1)) / 0.1) - sstep((A.t - A.slowTo) / 0.2));
              }
              var step = dt * sc * S.timeScale;
              A.t += step;
              S.t = A.t;
              updateAnim(A, step);
            }
            // particles
            for (var i = S.parts.length - 1; i >= 0; i--) {
              var p = S.parts[i];
              p.life -= dt;
              if (p.life <= 0) { S.parts.splice(i, 1); continue; }
              p.vy += p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt;
              if (p.k === 'dust') { p.vx *= 0.96; p.size += 10 * dt; }
              if (p.k === 'conf') { p.x += Math.sin((p.max - p.life) * 3 + p.sway) * 30 * dt; p.vy = Math.min(p.vy, 90); }
              if (p.vr) p.rot += p.vr * dt;
            }
            for (i = S.flashes.length - 1; i >= 0; i--) {
              var f = S.flashes[i];
              if (f.delay > 0) { f.delay -= dt; continue; }
              f.life += dt; if (f.life > f.max) S.flashes.splice(i, 1);
            }
            if (S.netOn) netStep(dt);
            // camera
            var cm = S.cam;
            cm.z += (cm.tz - cm.z) * Math.min(1, dt * 5);
            if (cm.shake > 0.05) {
              cm.shx = (Math.random() * 2 - 1) * cm.shake; cm.shy = (Math.random() * 2 - 1) * cm.shake;
              cm.shake *= Math.pow(0.02, dt);
            } else { cm.shake = 0; cm.shx = cm.shy = 0; }
            S.flash = Math.max(0, S.flash - dt * 1.6);
            var slow = A && A.t > A.slowFrom && A.t < A.slowTo + 0.2;
            S.vig += ((slow ? 0.42 : 0.15) - S.vig) * Math.min(1, dt * 6);
            if (!A) idleKeeper();
          };

          function idleKeeper() {
            var K = S.keeper, t = S.idleT;
            var rest = newPose();
            var l = S.leanCur || 0;
            rest.x = KX0 + Math.sin(t * 1.6) * 3 + l * 14;
            rest.y = STAND_Y + Math.abs(Math.sin(t * 3.2)) * -2.5 + 0;
            rest.rot = Math.sin(t * 1.6) * 0.025 + l * 0.12;
            rest.aL = Math.sin(t * 2.4) * 0.07 + (l < 0 ? -l * 0.5 : 0) + (S.leanMid > 0 && S.leanZone >= 0 ? 0.35 : 0);
            rest.aR = -Math.sin(t * 2.4 + 1) * 0.07 - (l > 0 ? l * 0.5 : 0) - (S.leanMid > 0 && S.leanZone >= 0 ? 0.35 : 0);
            rest.sy = 1 + Math.sin(t * 3.2) * 0.012;
            rest.sx = 1 - Math.sin(t * 3.2) * 0.008;
            rest.head = -rest.rot * 0.5 + Math.sin(t * 0.9) * 0.03;
            if (S.leanMid < 0 && S.leanZone >= 0) { rest.sy = 0.95; rest.y += 6; }
            // ease the stored pose toward the idle pose (he walks back after a kick)
            S.keeper = mixPose(K, rest, Math.min(1, 0.25));
          }

          function updateAnim(A, dt) {
            var t = A.t, i;
            var ev = function (name, data) { if (!A.fired[name]) { A.fired[name] = true; S.onEvent(name, data || {}); } };
            // ---- camera plan
            if (t < A.PRE) { S.cam.tz = 1.0 + 0.06 * sstep(t / A.PRE); S.cam.fx = 384; S.cam.fy = 540; }
            else if (t < A.tc + 0.05) { S.cam.tz = 1.1; S.cam.fx = 384 + A.tgt.X * 20; S.cam.fy = 520; }
            if (t > A.resetAt) S.cam.tz = 1.0;

            // ---- strike
            if (t >= A.PRE && !A.fired.strike) {
              ev('strike', { power: A.shotZone < 3 ? 0.95 : 1 });
              var sp = proj(0, 0, 0);
              grass(sp.x, sp.y - 6, 14, 1); dust(sp.x, sp.y, 5, 0.7, 0);
              A.struck = true; A.phase = 'flight'; S.spotBall = false; S.cam.shake = 2.5;
              camFlash(6);
            }
            if (t >= A.PRE - 0.18 && !A.fired.step) ev('step', {});
            // ---- keeper
            updateKeeper(A, dt, ev);
            // ---- ball
            if (A.struck) updateBall(A, dt, ev);
            // crowd photographers
            if (A.goal && A.fired.result && A.t - A.resultAt < 2 && Math.random() < dt * 14) camFlash(1);
            // ---- reset phase
            if (t >= A.resetAt) {
              var r = sstep((t - A.resetAt) / 0.8);
              S.keeper = mixPose(A.kHold || S.keeper, restPose(), r);
              if (A.fired.thrown !== true && A.hold && !A.fired.thrown) { A.fired.thrown = true; A.throwT = t; var h = gloveWorld(S.keeper, A.dir > 0 ? 1 : -1); A.throwFrom = { x: h[0], y: h[1] }; A.hold = false; A.thrown = true; S.onEvent('throw', {}); }
            } else { A.kHold = copyPose(S.keeper); }
            if (t >= A.endAt) { S.anim = null; S.keeper = newPose(); S.ball = null; S.spotBall = true; S.cam.tz = 1; S.onEvent('end', {}); }
          }
          function restPose() { var r = newPose(); return r; }

          function updateKeeper(A, dt, ev) {
            var t = A.t, K = S.keeper;
            var tr = A.PRE + A.kReact;
            var E = A.kEnd, B = A.kStart;
            if (t < tr) {   // ready, a little crouch as the run-up ends
              var pre = sstep((t - (A.PRE - 0.3)) / 0.3);
              var k0 = mixPose(B, B, 0);
              k0.sy = lerp(1, 0.94, pre); k0.sx = lerp(1, 1.03, pre); k0.y = B.y + 4 * pre;
              k0.aL = lerp(B.aL, 0.12, pre); k0.aR = lerp(B.aR, -0.12, pre);
              S.keeper = k0; A.kAirborne = false;
              return;
            }
            var u = clamp((t - tr) / A.kDur, 0, 1);
            if (t - tr < A.kDur && !A.kLand) {
              // ---- on the way: crouch -> push -> reach
              var eP = 1 - Math.pow(1 - u, 1.7);
              eP = eP * 0.87 + 0.13 * u;
              var eR = sstep(u * 1.15), eA = sstep(u * 1.6), eL = sstep(u * 1.3);
              var P = {};
              P.x = lerp(B.x, E.x, eP);
              var hump = E.rot === 0 && E.aL > 0 ? 0 : (Math.abs(E.rot) > 1 ? 16 : 52);
              P.y = lerp(B.y + 4, E.y, eP) - hump * 4 * u * (1 - u);
              if (Math.abs(E.rot) < 0.2 && E.aL > 1) P.y = lerp(B.y + 4, E.y, sstep(u * 1.1)) ;
              P.rot = lerp(0, E.rot, eR);
              P.aL = lerp(0.12, E.aL, eA); P.aR = lerp(-0.12, E.aR, eA);
              P.kL = lerp(0, E.kL, eL); P.kR = lerp(0, E.kR, eL);
              var push = Math.sin(clamp(u * 3.2, 0, 1) * Math.PI);
              P.ext = lerp(0, E.ext, eL) + 0.1 * push;
              P.sy = lerp(0.94, E.sy, sstep(u * 1.4)) + (u < 0.12 ? -0.05 * (1 - u / 0.12) : 0);
              P.sx = lerp(1.03, E.sx, sstep(u * 1.4));
              P.head = lerp(0, E.head, eR);
              S.keeper = P;
              A.kAirborne = true;
              A.kv = [(E.x - B.x) * 0.2 / A.kDur, (E.y - B.y) * 0.1 / A.kDur];
              if (A.dir === 0 && E.aL > 1) A.kv = [0, -40];
              return;
            }
            if (!A.kLand) { A.kLand = 'air'; A.tAir = t; }
            // ---- after the reach: ballistic fall, then slide + settle
            if (A.kLand === 'air' || A.kLand === true) {
              var P2 = S.keeper;
              var dtk = dt;
              if (A.kLand === 'air') {
                var gY = groundY(E.rot, E.sy);
                A.kv[1] += 1250 * dtk;
                P2.x += A.kv[0] * dtk; P2.y += A.kv[1] * dtk;
                // relax: arms come down a little, body rotates on toward the ground
                var rel = sstep((t - A.tAir) / 0.5);
                P2.rot = lerp(E.rot, Math.abs(E.rot) > 0.5 ? E.rot * 1.1 : 0, sstep((t - A.tAir) / 0.35));
                P2.sy = lerp(E.sy, 1, rel); P2.sx = lerp(E.sx, 1, rel);
                if (P2.y >= gY) {
                  P2.y = gY; A.kLand = true; A.tLand = t;
                  var hard = clamp(Math.abs(A.kv[1]) / 700, 0.35, 1.2);
                  A.kv[0] *= 0.55; A.kv[1] = 0;
                  S.cam.shake = Math.max(S.cam.shake, 3.2 * hard);
                  dust(P2.x, 668, 12, hard, A.dir);
                  ev('land', { hard: hard });
                  A.kSquash = hard;
                }
              } else {
                A.kv[0] *= Math.exp(-5 * dtk);
                P2.x += A.kv[0] * dtk;
                var ph = t - A.tLand;
                var sq = A.kSquash || 0.5;
                // squash on impact then settle
                P2.sy = lerp(E.sy, 1, 0.5) * (1 - 0.1 * sq * Math.exp(-ph * 9) * Math.cos(ph * 20));
                if (A.catchIt || !A.save) {
                  P2.aL = lerp(P2.aL, A.dir > 0 ? 0.5 : (A.dir < 0 ? 1.7 : 0.8), 0.04);
                }
              }
              S.keeper = P2;
            }
          }

          function updateBall(A, dt, ev) {
            var t = A.t, tf = t - A.PRE, b = A.ball;
            if (!A.ballState) A.ballState = 'flight';
            if (A.ballState === 'flight') {
              var pos = flightBall(A, tf);
              var prev = A.lastPos || pos;
              var vdt = Math.max(1e-4, dt);
              A.vel = [(pos.X - prev.X) / vdt, (pos.Y - prev.Y) / vdt, (pos.Z - prev.Z) / vdt];
              A.lastPos = pos;
              A.b = { X: pos.X, Y: pos.Y, Z: pos.Z };
              // spin
              var w = Math.hypot(A.spin[0], A.spin[1], A.spin[2]);
              if (w > 0) A.R = matMul(rotAxis(A.spin[0], A.spin[1], A.spin[2], w * dt), A.R);
              A.trail.push({ X: pos.X, Y: pos.Y, Z: pos.Z });
              if (A.trail.length > 7) A.trail.shift();
              if (tf >= A.T) {
                // arrival at the goal plane
                A.b = { X: A.tgt.X, Y: A.tgt.Y, Z: GOAL_Z };
                A.resultAt = t;
                var vx = A.vel[0], vy = A.vel[1], vz = A.vel[2];
                if (vz < 8) { vz = GOAL_Z / A.T; }
                if (A.goal) {
                  ev('result', { goal: true });
                  if (A.wood) {
                    ev('post', { wood: A.wood });
                    var pp = proj(A.tgt.X, A.tgt.Y, GOAL_Z);
                    sparks(pp.x, pp.y, 10); S.cam.shake = 4;
                    if (A.wood === 'post') vx = -Math.sign(A.tgt.X) * Math.abs(vx) * 0.5 - Math.sign(A.tgt.X) * 3;
                    else vy = -Math.abs(vy) * 0.6 - 3;
                    vz *= 0.45;
                    A.ballState = 'net'; A.vel = [vx, vy, vz]; A.delayNet = 0.06; A.woodHit = true;
                  } else {
                    A.vel = [vx * 0.4, vy * 0.3, vz * 0.42];
                    A.ballState = 'net'; A.delayNet = 0;
                    netImpact(A, ev, 1);
                  }
                  S.flash = 0.35; S.cam.tz = 1.17; S.cam.fx = proj(A.tgt.X, A.tgt.Y, GOAL_Z).x; S.cam.fy = 470;
                  S.cam.shake = Math.max(S.cam.shake, 3.5);
                  confetti(46); camFlash(10);
                } else {
                  ev('result', { goal: false });
                  ev('glove', { catchIt: A.catchIt });
                  S.cam.tz = 1.15; var pc = proj(A.tgt.X, A.tgt.Y, GOAL_Z); S.cam.fx = pc.x; S.cam.fy = pc.y;
                  S.cam.shake = Math.max(S.cam.shake, 3);
                  sparks(pc.x, pc.y, 6); camFlash(4);
                  if (A.catchIt) { A.ballState = 'held'; A.hold = true; A.dir = A.dir || (A.tgt.X >= 0 ? 1 : -1); }
                  else {
                    var dd = A.dir || (A.rng() < 0.5 ? -1 : 1);
                    A.ballState = 'free';
                    A.vel = [dd * (3.2 + A.rng() * 2.2), 2.6 + A.rng() * 2.4, -(4.5 + A.rng() * 3.5)];
                    A.spin = [6 + A.rng() * 10, dd * 12, 0];
                  }
                }
              }
            } else if (A.ballState === 'net' || A.ballState === 'free') {
              if (A.delayNet > 0) {
                A.delayNet -= dt;
                if (A.delayNet <= 0 && A.woodHit) { netImpact(A, ev, 0.8); A.woodHit = false; }
              }
              var v = A.vel, bb = A.b, g = 9.8;
              var inNet = A.ballState === 'net';
              // semi-implicit integration in small steps
              var n = Math.max(1, Math.ceil(dt / 0.008)), h = dt / n;
              for (var q = 0; q < n; q++) {
                v[1] -= g * h;
                if (inNet) { var dr = Math.exp(-2.4 * h); v[0] *= dr; v[2] *= Math.exp(-3.4 * h); }
                bb.X += v[0] * h; bb.Y += v[1] * h; bb.Z += v[2] * h;
                if (inNet && bb.Z > 12.8) { bb.Z = 12.8; v[2] = -Math.abs(v[2]) * 0.18; }
                if (inNet && bb.Z < GOAL_Z + 0.05 && v[2] < 0) { bb.Z = GOAL_Z + 0.05; v[2] = 0.1; }
                if (inNet && Math.abs(bb.X) > 3.5) { bb.X = Math.sign(bb.X) * 3.5; v[0] *= -0.2; }
                if (bb.Y < BALL_R) {
                  bb.Y = BALL_R;
                  if (Math.abs(v[1]) > 1.2) { v[1] = -v[1] * 0.45; v[0] *= 0.8; v[2] *= 0.8; if (!A.fired['bounce' + A.bn] && Math.abs(v[1]) > 1.6) { S.onEvent('bounce', { v: Math.abs(v[1]) }); } }
                  else { v[1] = 0; var fr = Math.exp(-2.5 * h); v[0] *= fr; v[2] *= fr; }
                }
                if (!inNet && bb.Z < 0.5) { bb.Z = 0.5; v[2] = Math.abs(v[2]) * 0.3; }
              }
              var w2 = Math.hypot(v[0], v[2]) * 3;
              if (w2 > 0.2) A.R = matMul(rotAxis(v[2], 0, -v[0], w2 * dt), A.R);
              A.trail.push({ X: bb.X, Y: bb.Y, Z: bb.Z }); if (A.trail.length > 5) A.trail.shift();
            } else if (A.ballState === 'held') {
              // glued to the glove
              var near = A.dir > 0 ? 1 : A.dir < 0 ? -1 : 0;
              var K = S.keeper, hp;
              if (near === 0) { var h1 = gloveWorld(K, -1), h2 = gloveWorld(K, 1); hp = [(h1[0] + h2[0]) / 2, (h1[1] + h2[1]) / 2]; }
              else hp = gloveWorld(K, near);
              A.heldPos = { x: hp[0], y: hp[1] };
            }
            if (A.thrown) {
              var pr = clamp((t - A.throwT) / 0.7, 0, 1);
              var sp = proj(0, BALL_R, 0);
              var e = 1 - Math.pow(1 - pr, 2);
              A.ballState = 'thrown';
              A.heldPos = { x: lerp(A.throwFrom.x, sp.x, e), y: lerp(A.throwFrom.y, sp.y, e) - Math.sin(pr * Math.PI) * 260 };
              A.heldScale = lerp(0.2, 1, e);
              A.R = matMul(rotAxis(0, 1, 0.3, dt * 9), A.R);
              if (pr >= 1) { A.ballState = 'rest'; A.thrown = false; S.onEvent('roll', {}); }
            }
            // fade the ball at the very end of a goal / parry, show the new one at the spot
            if (t > A.resetAt + 0.2 && (A.ballState === 'net' || A.ballState === 'free')) A.ballAlpha = clamp(1 - (t - A.resetAt - 0.2) / 0.3, 0, 1);
          }
          function netImpact(A, ev, k) {
            var pp = proj(A.b.X, A.b.Y, GOAL_Z);
            netHit(pp.x, pp.y, 11 * k);
            ev('net', { pan: clamp(A.b.X / 3.5, -1, 1), wood: !!A.wood });
          }

          /* ---------------- drawing ---------------- */
          function bgCover() {
            var W = S.W, H = S.H;
            var s = Math.max(W / IMG_W, H / IMG_H);
            var dw = IMG_W * s, dh = IMG_H * s;
            ctx.drawImage(imgBg, (W - dw) / 2, (H - dh) / 2 - 0, dw, dh);
            ctx.fillStyle = 'rgba(2,8,22,0.45)'; ctx.fillRect(0, 0, W, H);
          }
          function drawStands() {
            if (!vid || vid.readyState < 2) return;
            // half-resolution window: image x 0..768, y 130..460 -> 384 x 165 ... keep it simple: 384x330 for y 130..790
            try {
              vctx.clearRect(0, 0, 384, 330);
              vctx.drawImage(vid, 0, 130 * 432 / 768 * 1.0 * 1365 / 766 * 0 + 0, 432, 766, 0, -65, 384, 680); // video frame scaled to the same space (half-res), shifted
            } catch (e) { return; }
          }
          S.draw = function () {
            if (!S.ready) return;
            var W = S.W, H = S.H, dpr = S.dpr, cm = S.cam;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, W, H);
            bgCover();
            ctx.save();
            // base view, then camera
            ctx.translate(S.ox, S.oy); ctx.scale(S.vs, S.vs);
            ctx.translate(cm.fx, cm.fy); ctx.scale(cm.z, cm.z); ctx.translate(-cm.fx, -cm.fy);
            ctx.translate(cm.shx, cm.shy);
            ctx.drawImage(imgBg, 0, 0);
            if (vid && vid.readyState >= 2 && S.stands !== false) drawVideo();
            drawNet();
            // spot highlight ring
            var A = S.anim;
            // keeper + ball ordering
            var K = S.keeper;
            drawKeeperShadow(K);
            var ballBehind = A && A.b && (A.ballState === 'net') && A.b.Z > GOAL_Z - 0.01;
            if (ballBehind) drawBallAll(A);
            drawKeeper(ctx, imgKeeper, K, S.keeperAlpha);
            if (!ballBehind) drawBallAll(A);
            drawBoot(A);
            drawParts();
            drawFlashes();
            ctx.restore();
            // screen-space overlays
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            var vg = ctx.createRadialGradient(W / 2, H * 0.5, Math.min(W, H) * 0.35, W / 2, H * 0.5, Math.max(W, H) * 0.78);
            vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,4,12,' + S.vig.toFixed(3) + ')');
            ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
            if (S.flash > 0.01) { ctx.fillStyle = 'rgba(255,255,240,' + (S.flash * 0.45).toFixed(3) + ')'; ctx.fillRect(0, 0, W, H); }
          };
          function drawVideo() {
            // crowd above the bar and the two side strips, softly blended
            var vw = vid.videoWidth || 432, vh = vid.videoHeight || 766;
            ctx.save();
            ctx.globalAlpha = 0.9;
            var r1 = new Path2D(); r1.rect(0, 120, 768, 166); // above the crossbar (stands + roof)
            var r2 = new Path2D(); r2.rect(0, 286, 82, 360);   // left of the goal
            var r3 = new Path2D(); r3.rect(688, 286, 80, 360); // right of the goal
            ctx.clip(r1);
            ctx.drawImage(vid, 0, 0, vw, vh, 0, 0, IMG_W, IMG_H);
            ctx.restore();
            ctx.save(); ctx.globalAlpha = 0.9; ctx.clip(r2); ctx.drawImage(vid, 0, 0, vw, vh, 0, 0, IMG_W, IMG_H); ctx.restore();
            ctx.save(); ctx.globalAlpha = 0.9; ctx.clip(r3); ctx.drawImage(vid, 0, 0, vw, vh, 0, 0, IMG_W, IMG_H); ctx.restore();
          }
          function drawKeeperShadow(K) {
            var h = clamp((665 - 20 - K.y) / 140, 0, 1);
            var lie = Math.min(1, Math.abs(K.rot) / 1.3);
            var w = lerp(58, 108, lie) * (1 - h * 0.25), hh = lerp(11, 12, lie);
            ctx.save();
            ctx.translate(K.x + Math.sin(K.rot) * 0 + 8, 668);
            ctx.scale(1, hh / w);
            var g = ctx.createRadialGradient(0, 0, 0, 0, 0, w);
            g.addColorStop(0, 'rgba(0,0,0,' + (0.5 - 0.3 * h).toFixed(3) + ')'); g.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, w, 0, 6.2832); ctx.fill();
            ctx.restore();
          }
          function ballScreen(b) {
            var p = proj(b.X, b.Y, b.Z);
            return { x: p.x, y: p.y, r: BALL_R * p.s * BALL_BOOST, s: p.s, k: p.k };
          }
          function ballShadow(b, p) {
            var gx = proj(b.X, 0, b.Z);
            var h = clamp(b.Y / 3, 0, 1);
            ctx.save();
            ctx.translate(gx.x + p.r * 0.2, gx.y + 1);
            ctx.scale(1, 0.28);
            ctx.fillStyle = 'rgba(0,0,0,' + (0.42 * (1 - h * 0.75)).toFixed(3) + ')';
            ctx.beginPath(); ctx.arc(0, 0, p.r * (1.05 + h * 0.4), 0, 6.2832); ctx.fill();
            ctx.restore();
          }
          function drawBallAll(A) {
            if (!A || S.spotBall || !A.struck) {
              // idle ball on the spot
              var sp = ballScreen({ X: 0, Y: BALL_R, Z: 0 });
              var R0 = (A && A.R) || [1, 0, 0, 0, 1, 0, 0, 0, 1];
              ballShadow({ X: 0, Y: BALL_R, Z: 0 }, sp);
              var sq = A && A.t > A.PRE - 0.02 && A.t < A.PRE + 0.06 ? 0.8 : 1;
              if (!A || !A.struck) { drawBall(ctx, sp.x, sp.y, sp.r, R0, 1, 1, 0, 1); }
              return;
            }
            if (A.ballState === 'held' || A.ballState === 'thrown') {
              if (!A.heldPos) return;
              var hr = BALL_R * proj(0, 0, GOAL_Z).s * BALL_BOOST * (A.ballState === 'thrown' ? (0.9 + (A.heldScale || 0) * 2.8) : 1.05);
              if (A.ballState === 'thrown') { ctx.save(); ctx.globalAlpha = 0.25; ctx.fillStyle = '#000'; ctx.restore(); }
              drawBall(ctx, A.heldPos.x, A.heldPos.y, hr, A.R, 1, 1, 0, 1);
              return;
            }
            if (A.ballState === 'rest') {
              var rs = ballScreen({ X: 0, Y: BALL_R, Z: 0 });
              ballShadow({ X: 0, Y: BALL_R, Z: 0 }, rs);
              drawBall(ctx, rs.x, rs.y, rs.r, A.R, 1, 1, 0, 1);
              return;
            }
            if (!A.b) return;
            var p = ballScreen(A.b);
            ballShadow(A.b, p);
            // motion streak: older trail points as stretched fading ghosts
            var tr = A.trail;
            if (A.ballState === 'flight' && tr.length > 2) {
              for (var i = 0; i < tr.length - 1; i++) {
                var tp = ballScreen(tr[i]);
                ctx.save();
                ctx.globalAlpha = 0.07 + 0.13 * (i / tr.length);
                ctx.fillStyle = '#fff';
                ctx.beginPath(); ctx.arc(tp.x, tp.y, tp.r * (0.55 + 0.4 * (i / tr.length)), 0, 6.2832); ctx.fill();
                ctx.restore();
              }
            }
            // squash at the strike
            var sqx = 1, sqy = 1;
            if (A.ballState === 'flight' && A.t - A.PRE < 0.07) { var qq = 1 - (A.t - A.PRE) / 0.07; sqx = 1 - 0.18 * qq; sqy = 1 + 0.12 * qq; }
            drawBall(ctx, p.x, p.y, p.r, A.R, sqx, sqy, 0, A.ballAlpha);
          }
          function drawBoot(A) {
            if (!A) return;
            var pr = (A.t - (A.PRE - 0.14)) / 0.3;
            if (pr < 0 || pr > 1) return;
            var sp = proj(0, 0, 0);
            ctx.save();
            // the striker's boot swinging through the ball (a silhouette with motion ghosts)
            for (var g = 3; g >= 0; g--) {
              var q = clamp(pr - g * 0.045, 0, 1);
              var ex = lerp(-150, 70, sstep(q * 1.2)), ey = lerp(60, -4, sstep(q * 1.2)) - Math.sin(q * Math.PI) * 18;
              var rot = lerp(-0.5, 0.35, q);
              ctx.save();
              ctx.translate(sp.x + ex - 8, sp.y + 6 + ey);
              ctx.rotate(rot);
              ctx.globalAlpha = (g === 0 ? 0.92 : 0.16) * (pr > 0.75 ? 1 - (pr - 0.75) / 0.25 : 1);
              ctx.fillStyle = '#0d1016';
              ctx.beginPath(); ctx.ellipse(0, 0, 64, 21, 0, 0, 6.2832); ctx.fill();
              ctx.fillStyle = '#f4f4f4';
              ctx.beginPath(); ctx.ellipse(8, 3, 42, 6, 0, 0, 6.2832); ctx.fill();
              ctx.fillStyle = '#e6c63a';
              ctx.beginPath(); ctx.ellipse(-30, -4, 14, 7, 0, 0, 6.2832); ctx.fill();
              ctx.restore();
            }
            ctx.restore();
          }
          function drawParts() {
            for (var i = 0; i < S.parts.length; i++) {
              var p = S.parts[i], a = clamp(p.life / (p.max * 0.5), 0, 1);
              if (p.k === 'dust') {
                var gr = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.size);
                gr.addColorStop(0, 'rgba(' + p.col + ',' + (0.38 * a).toFixed(3) + ')'); gr.addColorStop(1, 'rgba(' + p.col + ',0)');
                ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, 6.2832); ctx.fill();
              } else if (p.k === 'grass' || p.k === 'conf') {
                ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot || 0);
                ctx.globalAlpha = p.k === 'conf' ? clamp(p.life / 0.6, 0, 1) : a;
                ctx.fillStyle = p.k === 'conf' ? p.col : 'rgb(' + p.col + ')';
                ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.66);
                ctx.restore();
              } else if (p.k === 'spark') {
                ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = 'rgb(' + p.col + ')'; ctx.lineWidth = 2;
                ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - p.vx * 0.04, p.y - p.vy * 0.04); ctx.stroke(); ctx.restore();
              }
            }
          }
          function drawFlashes() {
            for (var i = 0; i < S.flashes.length; i++) {
              var f = S.flashes[i]; if (f.delay > 0) continue;
              var a = 1 - f.life / f.max;
              var gr = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.s * 2);
              gr.addColorStop(0, 'rgba(255,255,255,' + a.toFixed(3) + ')'); gr.addColorStop(0.3, 'rgba(255,240,200,' + (a * 0.5).toFixed(3) + ')'); gr.addColorStop(1, 'rgba(255,240,200,0)');
              ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(f.x, f.y, f.s * 2, 0, 6.2832); ctx.fill();
            }
          }

          /* ---------------- loop ---------------- */
          S.start = function () {
            if (S.running) return;
            S.running = true; S.lastTs = 0;
            var loop = function (ts) {
              if (!S.running) return;
              requestAnimationFrame(loop);
              if (!S.lastTs) S.lastTs = ts;
              var dt = Math.min(0.05, (ts - S.lastTs) / 1000);
              if (canvas.offsetParent === null) { S.lastTs = ts; return; }
              S.frame++;
              var active = !!S.anim || S.parts.length || S.netOn || S.flashes.length;
              if (!active && S.frame % 2) { return; }          // 30fps when idle
              S.lastTs = ts;
              if (!S.manual) S.advance(dt);
              if (S.dirty) { S.dirty = false; }
              S.draw();
            };
            requestAnimationFrame(loop);
            if (window.ResizeObserver) {
              S._ro = new ResizeObserver(function () { S.resize(); }); S._ro.observe(canvas);
            }
            window.addEventListener('resize', S.resize);
            S.resize();
          };
          S.stop = function () { S.running = false; };
          S.destroy = function () { S.stop(); if (S._ro) S._ro.disconnect(); window.removeEventListener('resize', S.resize); };
          S.debug = function () { return { anim: S.anim, keeper: S.keeper, cam: S.cam }; };
          return S;
        }

        return { create: create, proj: proj, hashStr: hashStr };
      })();
