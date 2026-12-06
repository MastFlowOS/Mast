import * as THREE from "three";

export type WritingBeat = "inactive" | "summon" | "writing" | "finish" | "done";

export const WRITING_LINE_SPANS = [
  { t0: 0.0, t1: 0.21, yNorm: 0.85 },
  { t0: 0.24, t1: 0.45, yNorm: 0.3 },
  { t0: 0.48, t1: 0.69, yNorm: -0.25 },
  { t0: 0.73, t1: 0.9, yNorm: -0.78 },
] as const;

function smootherstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Evaluates normalized cursive pen position on the parchment over loop phase u in [0, 1].
 * Matches build_writing.py's eval_writing_cursor trajectory 1:1 so hand motion & ink align.
 */
export function evalWritingCursor(uInput: number): {
  lx: number;
  ly: number;
  lift: number;
  scribble: number;
  isDrawing: boolean;
} {
  const u = ((uInput % 1) + 1) % 1;
  for (let i = 0; i < WRITING_LINE_SPANS.length; i += 1) {
    const { t0, t1, yNorm } = WRITING_LINE_SPANS[i];
    if (u >= t0 && u <= t1) {
      const lu = (u - t0) / (t1 - t0);
      const lx = -0.82 + 1.64 * lu;
      const scribble =
        Math.sin(Math.PI * 2 * (16 * u)) * 0.65 + Math.sin(Math.PI * 2 * (28 * u)) * 0.35;
      return { lx, ly: yNorm, lift: 0, scribble, isDrawing: true };
    }
    if (i < WRITING_LINE_SPANS.length - 1) {
      const next = WRITING_LINE_SPANS[i + 1];
      if (u > t1 && u < next.t0) {
        const cu = smootherstep(0, 1, (u - t1) / (next.t0 - t1));
        return {
          lx: 0.82 * (1 - cu) + -0.82 * cu,
          ly: yNorm * (1 - cu) + next.yNorm * cu,
          lift: Math.sin(cu * Math.PI),
          scribble: 0,
          isDrawing: false,
        };
      }
    }
  }
  const ru = smootherstep(0, 1, (u - 0.9) / 0.1);
  return {
    lx: 0.82 * (1 - ru) + -0.82 * ru,
    ly: -0.78 * (1 - ru) + 0.85 * ru,
    lift: Math.sin(ru * Math.PI) * 1.15,
    scribble: 0,
    isDrawing: false,
  };
}

const PAPER_W = 0.24;
const PAPER_H = 0.24;

function evalParchmentCurveZ(localX: number, localY: number): number {
  const nx = localX / (PAPER_W * 0.5);
  const ny = localY / (PAPER_H * 0.5);
  // Gentle arched parchment bow + subtle curled top & bottom scroll edges
  const bow = Math.cos(nx * Math.PI * 0.46) * 0.012;
  const edgeCurl = ny * ny * ny * 0.008 + Math.max(0, Math.abs(ny) - 0.78) * 0.025;
  return bow + edgeCurl;
}

type SmokePuff = {
  mesh: THREE.Mesh;
  active: boolean;
  age: number;
  life: number;
  vel: THREE.Vector3;
  rotVel: THREE.Vector3;
  maxScale: number;
};

type InkMote = {
  mesh: THREE.Mesh;
  active: boolean;
  age: number;
  life: number;
  vel: THREE.Vector3;
  baseScale: number;
};

/**
 * Generates an aged warm brown parchment sheet base canvas once at startup, then supports fast
 * progressive dark-sepia cursive ink stroke rendering synced to the active pen nib position.
 */
function createParchmentCanvasController() {
  const width = 512;
  const height = 640;

  const baseCanvas = document.createElement("canvas");
  baseCanvas.width = width;
  baseCanvas.height = height;
  const bCtx = baseCanvas.getContext("2d");

  if (bCtx) {
    // Rich warm tea-stained honey-brown parchment radial vignette
    const grad = bCtx.createRadialGradient(
      width * 0.5,
      height * 0.48,
      width * 0.12,
      width * 0.5,
      height * 0.5,
      height * 0.64,
    );
    grad.addColorStop(0.0, "#dfb77e");
    grad.addColorStop(0.55, "#c59052");
    grad.addColorStop(0.84, "#9a6430");
    grad.addColorStop(1.0, "#6d4119");
    bCtx.fillStyle = grad;
    bCtx.fillRect(0, 0, width, height);

    // Subtle organic paper grain & warm mottling
    for (let i = 0; i < 1900; i += 1) {
      const px = (i * 89 + (i % 13) * 19) % width;
      const py = (i * 157 + (i % 7) * 31) % height;
      const r = 1 + (i % 3);
      bCtx.fillStyle = i % 3 === 0 ? "rgba(255, 244, 220, 0.06)" : "rgba(72, 38, 12, 0.07)";
      bCtx.fillRect(px, py, r, r);
    }

    // Burnt aged border shadow + thin double sepia frame line
    bCtx.strokeStyle = "rgba(74, 41, 16, 0.42)";
    bCtx.lineWidth = 4;
    bCtx.strokeRect(22, 22, width - 44, height - 44);
    bCtx.strokeStyle = "rgba(92, 54, 22, 0.25)";
    bCtx.lineWidth = 1.5;
    bCtx.strokeRect(30, 30, width - 60, height - 60);

    // Subtle ruled parchment letter guides
    bCtx.strokeStyle = "rgba(86, 48, 18, 0.13)";
    bCtx.lineWidth = 1.5;
    const ruleYs = [172, 272, 372, 472, 548];
    for (const ry of ruleYs) {
      bCtx.beginPath();
      bCtx.moveTo(58, ry);
      bCtx.lineTo(width - 58, ry);
      bCtx.stroke();
    }

    // Small warm gold embossed "M" seal header at top center
    bCtx.save();
    bCtx.translate(width * 0.5, 86);
    bCtx.fillStyle = "rgba(182, 122, 34, 0.22)";
    bCtx.beginPath();
    bCtx.arc(0, 0, 28, 0, Math.PI * 2);
    bCtx.fill();
    bCtx.strokeStyle = "rgba(128, 78, 22, 0.55)";
    bCtx.lineWidth = 2.5;
    bCtx.stroke();
    bCtx.fillStyle = "rgba(88, 48, 14, 0.72)";
    bCtx.font = "bold 30px Georgia, serif";
    bCtx.textAlign = "center";
    bCtx.textBaseline = "middle";
    bCtx.fillText("M", 0, 2);
    bCtx.restore();
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;

  // Clean weathered kraft paper backing canvas (zero mirrored ink when parchment faces Mast!)
  const backCanvas = document.createElement("canvas");
  backCanvas.width = 256;
  backCanvas.height = 320;
  const bkCtx = backCanvas.getContext("2d");
  if (bkCtx) {
    const bkGrad = bkCtx.createRadialGradient(128, 155, 24, 128, 160, 200);
    bkGrad.addColorStop(0.0, "#c8965a");
    bkGrad.addColorStop(0.62, "#ad783f");
    bkGrad.addColorStop(1.0, "#75471e");
    bkCtx.fillStyle = bkGrad;
    bkCtx.fillRect(0, 0, 256, 320);
    for (let i = 0; i < 650; i += 1) {
      const px = (i * 53 + (i % 11) * 17) % 256;
      const py = (i * 97 + (i % 7) * 23) % 320;
      bkCtx.fillStyle = i % 3 === 0 ? "rgba(255,240,210,0.05)" : "rgba(62,32,10,0.07)";
      bkCtx.fillRect(px, py, 2, 2);
    }
    bkCtx.strokeStyle = "rgba(74, 41, 16, 0.32)";
    bkCtx.lineWidth = 3;
    bkCtx.strokeRect(10, 10, 236, 300);
  }
  const backTexture = new THREE.CanvasTexture(backCanvas);
  backTexture.colorSpace = THREE.SRGBColorSpace;
  backTexture.needsUpdate = true;

  // Pre-generate cursive stroke segments along the 4 lines matching WRITING_LINE_SPANS
  type CursiveStroke = {
    tStart: number;
    tEnd: number;
    pts: [number, number][];
    lineWidth: number;
  };
  const strokes: CursiveStroke[] = [];
  const lineBaselineYs = [166, 266, 366, 518];

  WRITING_LINE_SPANS.forEach((span, lineIdx) => {
    const baseY = lineBaselineYs[lineIdx];
    const xStart = 72;
    const xEnd = lineIdx === 3 ? 388 : 438;
    const steps = lineIdx === 3 ? 38 : 64;
    const pts: [number, number][] = [];

    for (let s = 0; s <= steps; s += 1) {
      const f = s / steps;
      const x = xStart + (xEnd - xStart) * f;
      // Add subtle word breaks so lines look like realistic handwritten cursive phrases
      const wordGap =
        lineIdx < 3 && (Math.abs(f - 0.31) < 0.025 || Math.abs(f - 0.66) < 0.025) ? 1 : 0;
      if (wordGap) {
        if (pts.length > 1) {
          const segStart = span.t0 + (span.t1 - span.t0) * ((s - pts.length) / steps);
          const segEnd = span.t0 + (span.t1 - span.t0) * (s / steps);
          strokes.push({
            tStart: segStart,
            tEnd: segEnd,
            pts: [...pts],
            lineWidth: lineIdx === 3 ? 6.0 : 5.0,
          });
          pts.length = 0;
        }
        continue;
      }

      const loopFreq = lineIdx === 3 ? 7.5 : 15.5;
      const ascender =
        Math.sin(f * Math.PI * 6 + lineIdx * 2.1) > 0.68 ? -18 : Math.sin(f * 27) < -0.78 ? 11 : 0;
      const waveY =
        Math.sin(f * Math.PI * loopFreq + lineIdx * 1.4) * (lineIdx === 3 ? 13 : 10.5) +
        Math.cos(f * Math.PI * (loopFreq * 1.8)) * 5.2 +
        ascender * 0.75;
      const flourishTilt = lineIdx === 3 ? -f * 14 : Math.sin(f * Math.PI) * -3;
      pts.push([x + Math.sin(f * 36) * 2.5, baseY + waveY + flourishTilt]);
    }
    if (pts.length > 1) {
      strokes.push({
        tStart: span.t0 + (span.t1 - span.t0) * (1 - pts.length / steps),
        tEnd: span.t1,
        pts,
        lineWidth: lineIdx === 3 ? 6.0 : 5.0,
      });
    }

    // Add classic cursive signature underline swoosh under Line 4!
    if (lineIdx === 3) {
      const underPts: [number, number][] = [];
      for (let k = 0; k <= 18; k += 1) {
        const f = k / 18;
        underPts.push([
          82 + f * 332,
          548 + Math.sin(f * Math.PI) * -10 + Math.sin(f * Math.PI * 2) * 3,
        ]);
      }
      strokes.push({
        tStart: 0.85,
        tEnd: 0.9,
        pts: underPts,
        lineWidth: 4.5,
      });
    }
  });

  let lastQuantized = -1;

  const drawProgress = (progress: number, isFinishHighlight = false) => {
    const q =
      Math.max(0, Math.min(200, Math.round(progress * 200))) + (isFinishHighlight ? 500 : 0);
    if (q === lastQuantized || !ctx) return;
    lastQuantized = q;

    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(baseCanvas, 0, 0);

    // Draw each cursive ink stroke up to `progress`
    let tipX = -1;
    let tipY = -1;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    for (const st of strokes) {
      if (progress <= st.tStart) continue;
      const frac = Math.min(1, (progress - st.tStart) / Math.max(1e-4, st.tEnd - st.tStart));
      const countFloat = frac * (st.pts.length - 1);
      const maxIdx = Math.floor(countFloat);
      if (maxIdx < 1 && frac < 0.05) continue;

      // Subtle warm sepia ink feather beneath sharp dark charcoal-sepia ink stroke
      for (let pass = 0; pass < 2; pass += 1) {
        ctx.beginPath();
        ctx.moveTo(st.pts[0][0], st.pts[0][1]);
        for (let j = 1; j <= maxIdx; j += 1) {
          const prev = st.pts[j - 1];
          const cur = st.pts[j];
          const midX = (prev[0] + cur[0]) * 0.5;
          const midY = (prev[1] + cur[1]) * 0.5;
          ctx.quadraticCurveTo(prev[0], prev[1], midX, midY);
        }
        if (maxIdx + 1 < st.pts.length) {
          const a = st.pts[maxIdx];
          const b = st.pts[maxIdx + 1];
          const rem = countFloat - maxIdx;
          tipX = a[0] + (b[0] - a[0]) * rem;
          tipY = a[1] + (b[1] - a[1]) * rem;
          ctx.lineTo(tipX, tipY);
        } else {
          const last = st.pts[st.pts.length - 1];
          tipX = last[0];
          tipY = last[1];
          ctx.lineTo(tipX, tipY);
        }

        if (pass === 0) {
          ctx.strokeStyle = "rgba(88, 44, 14, 0.28)";
          ctx.lineWidth = st.lineWidth + 4;
        } else {
          ctx.strokeStyle = "#221208";
          ctx.lineWidth = st.lineWidth;
        }
        ctx.stroke();
      }
    }

    // Active wet ink glint right at nib tip while writing
    if (tipX >= 0 && tipY >= 0 && progress < 0.91 && !isFinishHighlight) {
      const wetGrad = ctx.createRadialGradient(tipX, tipY, 0, tipX, tipY, 16);
      wetGrad.addColorStop(0, "rgba(255, 210, 120, 0.55)");
      wetGrad.addColorStop(0.45, "rgba(44, 22, 8, 0.35)");
      wetGrad.addColorStop(1, "rgba(44, 22, 8, 0)");
      ctx.fillStyle = wetGrad;
      ctx.beginPath();
      ctx.arc(tipX, tipY, 16, 0, Math.PI * 2);
      ctx.fill();
    }

    if (isFinishHighlight) {
      // Crisp bright gold wax stamp glow on completed letter
      ctx.save();
      ctx.translate(width - 96, height - 106);
      ctx.fillStyle = "#d97706";
      ctx.beginPath();
      ctx.arc(0, 0, 26, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#fde68a";
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.fillStyle = "#fef3c7";
      ctx.font = "bold 24px Georgia, serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("M", 0, 1);
      ctx.restore();
    }

    texture.needsUpdate = true;
  };

  drawProgress(0, false);

  return {
    texture,
    backTexture,
    drawProgress,
    reset: () => {
      lastQuantized = -1;
      drawProgress(0, false);
    },
    dispose: () => {
      texture.dispose();
      backTexture.dispose();
    },
  };
}

/**
 * Builds the 3D Grey Smoke Poof cloud, Aged Brown Parchment Paper (with live cursive ink drawing),
 * Gold-Nibbed Feather Ink Quill, and ink motes for Mast Pet's Writing animation.
 */
export function createWritingPropRig() {
  const root = new THREE.Group();
  root.visible = false;

  // 1. Grey Cartoon Smoke Poof Cloud Pool (self-lit airy slate-grey cartoon puffs)
  const smokeGroup = new THREE.Group();
  root.add(smokeGroup);

  const smokeGeo = new THREE.IcosahedronGeometry(0.068, 2);
  const smokeMats = [
    new THREE.MeshStandardMaterial({
      color: 0xd4dae3,
      emissive: 0x6b7280,
      emissiveIntensity: 0.36,
      roughness: 0.92,
      metalness: 0.0,
    }),
    new THREE.MeshStandardMaterial({
      color: 0xb0b8c5,
      emissive: 0x525a66,
      emissiveIntensity: 0.3,
      roughness: 0.94,
      metalness: 0.0,
    }),
    new THREE.MeshStandardMaterial({
      color: 0x8e96a3,
      emissive: 0x444b56,
      emissiveIntensity: 0.25,
      roughness: 0.95,
      metalness: 0.0,
    }),
  ];

  const smokePool: SmokePuff[] = [];
  for (let i = 0; i < 24; i += 1) {
    const mesh = new THREE.Mesh(smokeGeo, smokeMats[i % smokeMats.length]);
    mesh.visible = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    smokeGroup.add(mesh);
    smokePool.push({
      mesh,
      active: false,
      age: 0,
      life: 0.68,
      vel: new THREE.Vector3(),
      rotVel: new THREE.Vector3(),
      maxScale: 0.68 + (i % 5) * 0.22,
    });
  }

  // 2. Aged Brown Parchment Paper (curved 3D mesh with live progressive CanvasTexture)
  const paperGroup = new THREE.Group();
  paperGroup.visible = false;
  root.add(paperGroup);

  const parchment = createParchmentCanvasController();
  const paperGeo = new THREE.PlaneGeometry(PAPER_W, PAPER_H, 12, 16);
  const posAttr = paperGeo.attributes.position;
  for (let i = 0; i < posAttr.count; i += 1) {
    const px = posAttr.getX(i);
    const py = posAttr.getY(i);
    posAttr.setZ(i, evalParchmentCurveZ(px, py));
  }
  paperGeo.computeVertexNormals();

  const paperMat = new THREE.MeshStandardMaterial({
    map: parchment.texture,
    roughness: 0.86,
    metalness: 0.02,
    envMapIntensity: 0.28,
    side: THREE.FrontSide,
  });
  const paperMesh = new THREE.Mesh(paperGeo, paperMat);
  paperMesh.castShadow = true;
  paperMesh.receiveShadow = true;
  paperGroup.add(paperMesh);

  const paperBackMat = new THREE.MeshStandardMaterial({
    map: parchment.backTexture,
    roughness: 0.9,
    metalness: 0.01,
    envMapIntensity: 0.24,
    side: THREE.BackSide,
  });
  const paperBackMesh = new THREE.Mesh(paperGeo, paperBackMat);
  paperBackMesh.position.z = -0.0015;
  paperBackMesh.castShadow = true;
  paperBackMesh.receiveShadow = true;
  paperGroup.add(paperBackMesh);

  // 3. Gold-Nibbed Feather Ink Quill Pen (origin (0,0,0) = exact writing nib tip!)
  const quillGroup = new THREE.Group();
  quillGroup.visible = false;
  root.add(quillGroup);

  const nibGoldMat = new THREE.MeshStandardMaterial({
    color: 0xf5b942,
    roughness: 0.2,
    metalness: 0.96,
    envMapIntensity: 1.4,
  });
  const inkTipMat = new THREE.MeshStandardMaterial({
    color: 0x160c06,
    roughness: 0.25,
    metalness: 0.1,
  });
  const shaftMat = new THREE.MeshStandardMaterial({
    color: 0xf5ebd6,
    roughness: 0.55,
    metalness: 0.04,
  });
  const plumeMat = new THREE.MeshStandardMaterial({
    color: 0xfaf3e4,
    emissive: 0x6b4714,
    emissiveIntensity: 0.12,
    roughness: 0.62,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });
  const plumeTipMat = new THREE.MeshStandardMaterial({
    color: 0xe6ae49,
    roughness: 0.35,
    metalness: 0.55,
    side: THREE.DoubleSide,
  });

  // Wet ink bead at (0,0,0)
  const inkBead = new THREE.Mesh(new THREE.SphereGeometry(0.0055, 8, 8), inkTipMat);
  quillGroup.add(inkBead);

  // Pointed 24k Gold Fountain Nib extending +Y from tip (0,0,0) — compact chibi scale
  const nibCone = new THREE.Mesh(new THREE.ConeGeometry(0.0085, 0.036, 10), nibGoldMat);
  nibCone.rotation.x = Math.PI;
  nibCone.position.y = 0.018;
  nibCone.scale.set(1.0, 1.0, 0.58);
  quillGroup.add(nibCone);

  const nibCollar = new THREE.Mesh(
    new THREE.CylinderGeometry(0.008, 0.0095, 0.016, 12),
    nibGoldMat,
  );
  nibCollar.position.y = 0.04;
  quillGroup.add(nibCollar);

  // Curved cream-ivory quill shaft sweeping cleanly toward grip/left shoulder (~0.20m total, clear of visor!)
  const shaftCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0.042, 0),
    new THREE.Vector3(0.004, 0.095, 0.01),
    new THREE.Vector3(0.012, 0.145, 0.025),
    new THREE.Vector3(0.024, 0.195, 0.046),
  ]);
  const shaftGeo = new THREE.TubeGeometry(shaftCurve, 12, 0.0056, 8, false);
  const shaftMesh = new THREE.Mesh(shaftGeo, shaftMat);
  shaftMesh.castShadow = true;
  quillGroup.add(shaftMesh);

  // Sculpted feather vane plume fan attached along upper shaft (tapered, never obscures glowing eyes)
  const vaneShape = new THREE.Shape();
  vaneShape.moveTo(0, 0);
  vaneShape.bezierCurveTo(-0.026, 0.028, -0.032, 0.075, -0.009, 0.125);
  vaneShape.bezierCurveTo(0.004, 0.142, 0.016, 0.138, 0.024, 0.112);
  vaneShape.bezierCurveTo(0.034, 0.078, 0.024, 0.03, 0, 0);
  const vaneGeo = new THREE.ShapeGeometry(vaneShape, 10);
  const vaneMeshA = new THREE.Mesh(vaneGeo, plumeMat);
  vaneMeshA.position.set(0.004, 0.074, 0.009);
  vaneMeshA.rotation.set(0.24, 0.32, -0.14);
  quillGroup.add(vaneMeshA);

  const vaneMeshB = new THREE.Mesh(vaneGeo, plumeTipMat);
  vaneMeshB.position.set(0.006, 0.088, 0.013);
  vaneMeshB.rotation.set(0.28, -0.25, -0.1);
  vaneMeshB.scale.set(0.8, 0.86, 1);
  quillGroup.add(vaneMeshB);

  // 4. Tiny Gold/Ink Sparkle Motes emitted while writing & on letter completion
  const moteGroup = new THREE.Group();
  root.add(moteGroup);
  const moteGeo = new THREE.OctahedronGeometry(0.014, 0);
  const moteMat = new THREE.MeshBasicMaterial({ color: 0xfbbf24 });
  const motePool: InkMote[] = [];
  for (let i = 0; i < 12; i += 1) {
    const mesh = new THREE.Mesh(moteGeo, moteMat);
    mesh.visible = false;
    moteGroup.add(mesh);
    motePool.push({
      mesh,
      active: false,
      age: 0,
      life: 0.55,
      vel: new THREE.Vector3(),
      baseScale: 0.7 + (i % 3) * 0.28,
    });
  }

  let moteTimer = 0;
  let moteCursor = 0;
  let activePoofTriggered = false;

  const triggerSmokePoof = (centerWorld: THREE.Vector3, spreadScale = 1.0) => {
    for (let i = 0; i < smokePool.length; i += 1) {
      const p = smokePool[i];
      p.active = true;
      p.age = 0;
      p.life = (0.58 + (i % 5) * 0.07) * Math.max(0.85, spreadScale);
      p.mesh.visible = true;
      const theta = (i / smokePool.length) * Math.PI * 2 + (i % 3) * 0.35;
      const elev = ((i % 4) - 1.5) * 0.38;
      const rOff = (0.04 + (i % 3) * 0.03) * spreadScale;
      p.mesh.position.set(
        centerWorld.x + Math.cos(theta) * rOff,
        centerWorld.y + Math.sin(elev) * rOff * 0.7,
        centerWorld.z + Math.sin(theta) * rOff,
      );
      const speed = (0.58 + (i % 4) * 0.24) * spreadScale;
      p.vel.set(
        Math.cos(theta) * speed,
        0.24 + Math.abs(Math.sin(elev)) * 0.45 + (i % 3) * 0.12,
        Math.sin(theta) * speed * 0.72 + 0.14,
      );
      p.rotVel.set((i % 3) - 1, ((i * 2) % 3) - 1, ((i + 1) % 3) - 1);
      p.mesh.scale.setScalar(0.01);
    }
  };

  const spawnInkMote = (pos: THREE.Vector3, burst = false) => {
    const m = motePool[moteCursor];
    moteCursor = (moteCursor + 1) % motePool.length;
    m.active = true;
    m.age = 0;
    m.life = burst ? 0.65 : 0.42;
    m.mesh.visible = true;
    m.mesh.position.copy(pos);
    const a = Math.random() * Math.PI * 2;
    const sp = burst ? 0.55 + Math.random() * 0.45 : 0.18 + Math.random() * 0.18;
    m.vel.set(Math.cos(a) * sp, 0.32 + Math.random() * 0.35, Math.sin(a) * sp);
  };

  const reset = () => {
    activePoofTriggered = false;
    moteTimer = 0;
    paperGroup.visible = false;
    quillGroup.visible = false;
    parchment.reset();
    for (const p of smokePool) {
      p.active = false;
      p.mesh.visible = false;
    }
    for (const m of motePool) {
      m.active = false;
      m.mesh.visible = false;
    }
  };

  const paperTargetPos = new THREE.Vector3();
  const nibLocalOnPaper = new THREE.Vector3();
  const nibWorldPos = new THREE.Vector3();
  const gripTargetPos = new THREE.Vector3();
  const quillAimDir = new THREE.Vector3();
  const quillUpRef = new THREE.Vector3(0, 1, 0);
  const quillTargetQuat = new THREE.Quaternion();
  const paperTargetQuat = new THREE.Quaternion();
  const paperSelfQuat = new THREE.Quaternion();
  const paperRevealQuat = new THREE.Quaternion();
  const paperRotMat = new THREE.Matrix4();
  const paperForwardTarget = new THREE.Vector3();
  const paperUpHint = new THREE.Vector3();
  const paperRightVec = new THREE.Vector3();
  const paperUpOrtho = new THREE.Vector3();
  const paperNormalWorld = new THREE.Vector3();

  const computeFacingQuat = (
    frontDirX: number,
    frontDirY: number,
    frontDirZ: number,
    tiltRollRad: number,
    outQuat: THREE.Quaternion,
  ) => {
    paperForwardTarget.set(frontDirX, frontDirY, frontDirZ).normalize();
    paperUpHint.set(Math.sin(tiltRollRad), Math.cos(tiltRollRad), 0).normalize();
    paperRightVec.crossVectors(paperUpHint, paperForwardTarget).normalize();
    paperUpOrtho.crossVectors(paperForwardTarget, paperRightVec).normalize();
    paperRotMat.makeBasis(paperRightVec, paperUpOrtho, paperForwardTarget);
    outQuat.setFromRotationMatrix(paperRotMat);
  };

  const update = (params: {
    dt: number;
    elapsed: number;
    visible: boolean;
    beat: WritingBeat;
    summonNormTime: number;
    loopNormTime: number;
    finishNormTime: number;
    handLWorldPos: THREE.Vector3;
    handRWorldPos: THREE.Vector3;
    mascotForwardOrigin: THREE.Vector3;
  }) => {
    const {
      dt,
      elapsed,
      visible,
      beat,
      summonNormTime,
      loopNormTime,
      finishNormTime,
      handLWorldPos,
      handRWorldPos,
      mascotForwardOrigin,
    } = params;

    root.visible = visible;
    if (!visible) return;

    // 1. Trigger Grey Smoke POOF right in front of chest/hands during Summon (t >= 0.40)
    if (beat === "summon") {
      if (!activePoofTriggered && summonNormTime >= 0.4) {
        activePoofTriggered = true;
        const poofCenter = gripTargetPos.copy(handLWorldPos).add(handRWorldPos).multiplyScalar(0.5);
        poofCenter.y = Math.max(0.33, poofCenter.y - 0.06);
        poofCenter.z += 0.14;
        triggerSmokePoof(poofCenter, 1.08);
      }
    } else if (beat === "inactive") {
      activePoofTriggered = false;
    }

    // 2. Step Smoke Poof cloud puffs cleanly
    for (const p of smokePool) {
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        p.mesh.visible = false;
        continue;
      }
      const t = p.age / p.life;
      p.vel.multiplyScalar(Math.exp(-dt * 4.2));
      p.vel.y += 0.35 * dt;
      p.mesh.position.addScaledVector(p.vel, dt);
      p.mesh.rotation.x += p.rotVel.x * dt * 2.5;
      p.mesh.rotation.y += p.rotVel.y * dt * 2.5;
      const pop =
        t < 0.16 ? smootherstep(0, 0.16, t) * 1.12 : 1.12 * (1 - smootherstep(0.28, 1, t));
      p.mesh.scale.setScalar(Math.max(0.001, p.maxScale * pop));
    }

    // 3. Determine whether Parchment + Quill have popped out of the smoke yet (t >= 0.46)
    const propsAppeared =
      beat === "writing" ||
      beat === "finish" ||
      beat === "done" ||
      (beat === "summon" && summonNormTime >= 0.46);

    if (!propsAppeared) {
      paperGroup.visible = false;
      quillGroup.visible = false;
    } else {
      const popScale =
        beat === "summon"
          ? (() => {
              const s = Math.min(1, (summonNormTime - 0.46) / 0.16);
              return s < 0.65 ? (s / 0.65) * 1.14 : 1.14 - ((s - 0.65) / 0.35) * 0.14;
            })()
          : 1.0;

      // While writing, front side faces MAST (tilted desk angle UP & BACK so his visor looks down onto it!).
      // After finishing, smoothly flips around to face YOU so he proudly shows the written cursive letter!
      const revealFlip =
        beat === "done" ? 1 : beat === "finish" ? smootherstep(0.28, 0.74, finishNormTime) : 0;

      // Self-facing writing pad normal: tilted desk surface UP & BACK toward Mast's eyes (-Z/+Y)
      const swayX = Math.sin(elapsed * 2.1) * 0.018;
      const swayY = Math.cos(elapsed * 2.5) * 0.018;
      computeFacingQuat(-0.14 + swayX, 0.76 + swayY, -0.64, 0.05, paperSelfQuat);
      // Reveal normal: flips cleanly upright facing viewer (+Z) proudly in Hand_L without body clipping!
      computeFacingQuat(
        0.14,
        -0.06 + Math.sin(elapsed * 2.2) * 0.02 * revealFlip,
        0.99,
        -0.05 + Math.sin(elapsed * 2.0) * 0.025 * revealFlip,
        paperRevealQuat,
      );
      paperTargetQuat.copy(paperSelfQuat).slerp(paperRevealQuat, revealFlip);
      if (paperGroup.visible) {
        paperGroup.quaternion.slerp(paperTargetQuat, 1 - Math.exp(-dt * 22));
      } else {
        paperGroup.quaternion.copy(paperTargetQuat);
      }
      paperGroup.scale.setScalar(popScale);

      // Pin only the outer margin/corner onto Hand_L's inner palm/thumb so the fingers grip the
      // outer 2.5cm rim without swallowing or covering any of the cursive writing!
      paperRightVec.set(
        THREE.MathUtils.lerp(-PAPER_W * 0.585, PAPER_W * 0.54, revealFlip),
        THREE.MathUtils.lerp(-0.018, -PAPER_H * 0.2, revealFlip),
        THREE.MathUtils.lerp(-0.024, -0.044, revealFlip),
      );
      paperRightVec.applyQuaternion(paperTargetQuat);
      paperTargetPos.copy(handLWorldPos).sub(paperRightVec);

      if (paperGroup.visible) {
        paperGroup.position.lerp(paperTargetPos, 1 - Math.exp(-dt * 28));
      } else {
        paperGroup.position.copy(paperTargetPos);
      }
      paperGroup.visible = true;
      paperGroup.updateMatrixWorld(true);

      // Map active cursive progress onto canvas texture + exact nib world tip!
      let progress = 0;
      let finishBadge = false;
      let cursor = evalWritingCursor(0);
      if (beat === "writing") {
        progress = loopNormTime;
        cursor = evalWritingCursor(loopNormTime);
      } else if (beat === "finish") {
        if (finishNormTime < 0.3) {
          progress = 0.8 + (finishNormTime / 0.3) * 0.12;
          cursor = {
            lx: -0.2 + (finishNormTime / 0.3) * 1.05,
            ly: -0.78,
            lift: 0,
            scribble: Math.sin(finishNormTime * Math.PI * 6) * 0.5,
            isDrawing: true,
          };
        } else {
          progress = 1.0;
          finishBadge = true;
          cursor = { lx: 0.72, ly: -0.68, lift: 1.5, scribble: 0, isDrawing: false };
        }
      } else if (beat === "done") {
        progress = 1.0;
        finishBadge = true;
        cursor = { lx: 0.72, ly: -0.68, lift: 1.5, scribble: 0, isDrawing: false };
      } else {
        progress = 0;
        cursor = evalWritingCursor(0);
      }
      parchment.drawProgress(progress, finishBadge);

      // Compute exact 3D nib position right onto the curved brown parchment surface!
      const lxMeters = cursor.lx * (PAPER_W * 0.36);
      const lyMeters = cursor.ly * (PAPER_H * 0.34);
      const lzMeters = evalParchmentCurveZ(lxMeters, lyMeters) + 0.003 + cursor.lift * 0.024;
      nibLocalOnPaper.set(lxMeters, lyMeters, lzMeters);
      nibWorldPos.copy(nibLocalOnPaper).applyMatrix4(paperGroup.matrixWorld);

      if (beat === "summon") {
        const settleMix = smootherstep(0.6, 1.0, summonNormTime);
        gripTargetPos.copy(handRWorldPos);
        nibWorldPos.lerpVectors(gripTargetPos, nibWorldPos, settleMix);
      } else if (beat === "finish" && finishNormTime >= 0.3) {
        const awayMix = smootherstep(0.3, 0.85, finishNormTime);
        gripTargetPos.copy(handRWorldPos);
        nibWorldPos.lerpVectors(nibWorldPos, gripTargetPos, awayMix);
      } else if (beat === "done") {
        nibWorldPos.copy(handRWorldPos);
      }

      quillGroup.position.copy(nibWorldPos);

      // Aim quill shaft straight through Hand_R palm grip (with subtle upward-left feather tilt above palm!)
      paperNormalWorld.set(0, 0, 1).transformDirection(paperGroup.matrixWorld);
      if (beat === "done" || (beat === "finish" && finishNormTime >= 0.35)) {
        quillAimDir.set(-0.35, 0.9, 0.25);
      } else {
        quillAimDir.subVectors(handRWorldPos, nibWorldPos).addScaledVector(paperNormalWorld, 0.008);
        quillAimDir.x += cursor.scribble * 0.008 - 0.028;
        quillAimDir.z += 0.022;
      }
      if (quillAimDir.lengthSq() < 1e-4) {
        quillAimDir.set(-0.35, 0.9, 0.25);
      }
      quillAimDir.normalize();
      quillTargetQuat.setFromUnitVectors(quillUpRef, quillAimDir);
      if (quillGroup.visible) {
        quillGroup.quaternion.slerp(quillTargetQuat, 1 - Math.exp(-dt * 26));
      } else {
        quillGroup.quaternion.copy(quillTargetQuat);
      }
      quillGroup.scale.setScalar(popScale);
      quillGroup.visible = true;

      // Spawn delicate magic ink motes while nib writes on paper or celebrates finish!
      if (
        (beat === "writing" && cursor.isDrawing) ||
        (beat === "finish" && finishNormTime > 0.32 && finishNormTime < 0.5)
      ) {
        moteTimer += dt;
        const interval = beat === "finish" ? 0.04 : 0.085;
        while (moteTimer >= interval) {
          moteTimer -= interval;
          spawnInkMote(beat === "finish" ? paperGroup.position : nibWorldPos, beat === "finish");
        }
      }
    }

    // 4. Step celebratory / ink sparks
    for (const m of motePool) {
      if (!m.active) continue;
      m.age += dt;
      if (m.age >= m.life) {
        m.active = false;
        m.mesh.visible = false;
        continue;
      }
      const fade = 1 - m.age / m.life;
      m.mesh.position.addScaledVector(m.vel, dt);
      m.vel.multiplyScalar(Math.exp(-dt * 3.5));
      m.mesh.scale.setScalar(m.baseScale * fade);
      m.mesh.rotation.y += dt * 8;
    }

    void mascotForwardOrigin;
  };

  const dispose = () => {
    smokeGeo.dispose();
    smokeMats.forEach((m) => m.dispose());
    paperGeo.dispose();
    paperMat.dispose();
    paperBackMat.dispose();
    parchment.dispose();
    inkBead.geometry.dispose();
    inkTipMat.dispose();
    nibCone.geometry.dispose();
    nibCollar.geometry.dispose();
    nibGoldMat.dispose();
    shaftGeo.dispose();
    shaftMat.dispose();
    vaneGeo.dispose();
    plumeMat.dispose();
    plumeTipMat.dispose();
    moteGeo.dispose();
    moteMat.dispose();
  };

  return {
    root,
    triggerSmokePoof,
    reset,
    update,
    dispose,
  };
}

export type WritingPropRig = ReturnType<typeof createWritingPropRig>;
