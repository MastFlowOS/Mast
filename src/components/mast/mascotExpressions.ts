import * as THREE from "three";

export const MASCOT_EXPRESSIONS = [
  "default",
  "happy",
  "excited",
  "curious",
  "confused",
  "thinking",
  "sad",
  "tired",
  "wow",
  "love",
  "angry",
] as const;

export type MascotExpression = (typeof MASCOT_EXPRESSIONS)[number];

export type MascotExpressionMeta = {
  id: MascotExpression;
  index: number;
  label: string;
  shortHint: string;
};

export const MASCOT_EXPRESSION_META: readonly MascotExpressionMeta[] = [
  { id: "default", index: 0, label: "Default", shortHint: "Steady warm glow" },
  { id: "happy", index: 1, label: "Happy", shortHint: "Smiling arches + blush" },
  { id: "excited", index: 2, label: "Excited", shortHint: "Starry joy + bursts" },
  { id: "curious", index: 3, label: "Curious", shortHint: "Wide/squint gaze + ?" },
  { id: "confused", index: 4, label: "Confused", shortHint: "Squint + O eye + ??" },
  { id: "thinking", index: 5, label: "Thinking", shortHint: "Open side gaze + dots" },
  { id: "sad", index: 6, label: "Sad", shortHint: "Droopy eyes + tears" },
  { id: "tired", index: 7, label: "Tired", shortHint: "Heavy half-moons + Zzz" },
  { id: "wow", index: 8, label: "Wow", shortHint: "Big starry eyes + sparkles" },
  { id: "love", index: 9, label: "Love", shortHint: "Heart eyes + blush + ♥" },
  { id: "angry", index: 10, label: "Angry", shortHint: "Fierce > < + vein mark" },
] as const;

export function getExpressionIndex(expr: MascotExpression): number {
  const idx = MASCOT_EXPRESSIONS.indexOf(expr);
  return idx >= 0 ? idx : 0;
}

export type VisorShaderUniforms = {
  uExprFrom: { value: number };
  uExprTo: { value: number };
  uExprMix: { value: number };
  uBlink: { value: number };
  uTime: { value: number };
  uEyeLook: { value: THREE.Vector2 };
};

export function createVisorShaderUniforms(): VisorShaderUniforms {
  return {
    uExprFrom: { value: 0 },
    uExprTo: { value: 0 },
    uExprMix: { value: 1.0 },
    uBlink: { value: 0.0 },
    uTime: { value: 0.0 },
    uEyeLook: { value: new THREE.Vector2(0, 0) },
  };
}

// Shared GLSL SDF expression evaluator used by both Visor_Display (LED cores) and Visor_Glass (wide curved glass scatter)
const VISOR_SHARED_SDF_GLSL = /* glsl */ `
uniform int uExprFrom;
uniform int uExprTo;
uniform float uExprMix;
uniform float uBlink;
uniform float uTime;
uniform vec2 uEyeLook;

float visorDot2(vec2 v) {
  return dot(v, v);
}

mat2 visorRot2(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

float visorSmin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

float visorSmax(float a, float b, float k) {
  return -visorSmin(-a, -b, k);
}

float sdVisorCapsule(vec2 p, float halfH, float r) {
  p.y -= clamp(p.y, -halfH, halfH);
  return length(p) - r;
}

float sdVisorSegment(vec2 p, vec2 a, vec2 b, float r) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

float sdVisorRing(vec2 p, float r, float thick) {
  return abs(length(p) - r) - thick;
}

float sdVisorArcUp(vec2 p, float halfAng, float ra, float rb) {
  vec2 sc = vec2(sin(halfAng), cos(halfAng));
  p.x = abs(p.x);
  return ((sc.y * p.x > sc.x * p.y) ? length(p - sc * ra) : abs(length(p) - ra)) - rb;
}

float sdVisorHeartIQ(vec2 p) {
  p.x = abs(p.x);
  if (p.y + p.x > 1.0) {
    return sqrt(visorDot2(p - vec2(0.25, 0.75))) - 0.35355339;
  }
  return sqrt(min(visorDot2(p - vec2(0.0, 1.0)), visorDot2(p - 0.5 * max(p.x + p.y, 0.0)))) * sign(p.x - p.y);
}

float visorSparkleMask(vec2 p, float outerR) {
  float dH = length(vec2(p.x * 0.36, p.y * 1.85)) - outerR * 0.36;
  float dV = length(vec2(p.x * 1.85, p.y * 0.36)) - outerR * 0.36;
  return 1.0 - smoothstep(-0.002, 0.003, min(dH, dV));
}

struct EyeSample {
  float dist;
  float glowScale;
  float angryMix;
  float loveMix;
  float blush;
  float starGlint;
  float tearGlow;
  float catchDark;
};

// Evaluates a single eye (side = -1 for left eye, +1 for right eye) without any abs(p.x) fold at x=0
// so light emitted from left + right eyes adds seamlessly across the bridge with zero center crease.
EyeSample evalVisorEyeSide(int exprId, vec2 p, float side, float t) {
  EyeSample res;
  res.dist = 1.0;
  res.glowScale = 1.0;
  res.angryMix = 0.0;
  res.loveMix = 0.0;
  res.blush = 0.0;
  res.starGlint = 0.0;
  res.tearGlow = 0.0;
  res.catchDark = 0.0;

  vec2 q = p - vec2(side * 0.104, 0.004);
  vec2 qSymSide = vec2(q.x * side, q.y);
  float cheekDist = length((qSymSide - vec2(0.042, -0.060)) * vec2(0.95, 1.45));
  float softCheek = exp(-cheekDist * cheekDist * 1900.0);

  if (exprId == 0) {
    res.dist = sdVisorCapsule(q, 0.034, 0.039);
  } else if (exprId == 1) {
    vec2 qa = vec2(q.x, q.y + 0.020);
    res.dist = sdVisorArcUp(qa, 1.15, 0.042, 0.0150);
    res.glowScale = 1.10;
    res.blush = softCheek * 0.65;
  } else if (exprId == 2) {
    float bounce = abs(sin(t * 6.5)) * 0.006;
    vec2 qa = vec2(q.x, (q.y + 0.024 - bounce) / 1.22);
    res.dist = sdVisorArcUp(qa, 1.22, 0.044, 0.0148);
    res.glowScale = 1.26;
    res.blush = softCheek * 0.78;
    res.starGlint = visorSparkleMask(q - vec2(0.0, -0.014 + bounce), 0.020) * 0.85;
  } else if (exprId == 3) {
    if (side < 0.0) {
      vec2 qBig = q - vec2(0.006, 0.014);
      res.dist = sdVisorCapsule(qBig, 0.007, 0.047);
      float pupil = 1.0 - smoothstep(0.011, 0.014, length(qBig - vec2(0.008, 0.010)));
      res.catchDark = pupil * 0.55;
      res.starGlint = visorSparkleMask(qBig - vec2(-0.012, 0.016), 0.015);
    } else {
      vec2 qSquint = visorRot2(-0.18) * (q - vec2(0.004, -0.010));
      res.dist = sdVisorCapsule(vec2(qSquint.x * 0.85, qSquint.y * 1.45), 0.004, 0.024) * 0.78;
    }
    res.glowScale = 1.10;
  } else if (exprId == 4) {
    if (side < 0.0) {
      vec2 qBar = visorRot2(0.24) * (q - vec2(0.0, -0.008));
      res.dist = sdVisorSegment(qBar, vec2(-0.032, 0.0), vec2(0.032, 0.0), 0.0115);
    } else {
      vec2 qRing = q - vec2(0.0, 0.012);
      res.dist = sdVisorRing(qRing, 0.033, 0.0115);
    }
    res.glowScale = 1.12;
  } else if (exprId == 5) {
    float drift = sin(t * 1.35) * 0.009;
    vec2 gaze = vec2(0.022 + drift, 0.012);
    if (side < 0.0) {
      vec2 lPos = q - gaze - vec2(0.0, -0.003);
      float dLeftRaw = sdVisorCapsule(lPos, 0.016, 0.034);
      res.dist = visorSmax(dLeftRaw, lPos.y - 0.016, 0.008);
    } else {
      vec2 rPos = q - gaze - vec2(0.0, 0.008);
      res.dist = sdVisorCapsule(rPos, 0.025, 0.039);
    }
    res.glowScale = 1.06;
  } else if (exprId == 6) {
    vec2 qs = qSymSide - vec2(0.0, -0.015);
    float body = sdVisorCapsule(qs, 0.024, 0.039);
    float steepLid = qs.y + 0.74 * qs.x - 0.004;
    res.dist = visorSmax(body, steepLid, 0.010);
    res.glowScale = 0.88;
    float tearD = length(vec2((qs.x - 0.022) * 0.85, qs.y + 0.030));
    float tearPulse = 0.78 + 0.22 * sin(t * 3.8);
    res.tearGlow = exp(-tearD * tearD * 2200.0) * tearPulse;
  } else if (exprId == 7) {
    float heavy = 0.004 * sin(t * 1.7);
    vec2 qs = qSymSide - vec2(0.0, -0.012 - heavy);
    float bowl = sdVisorCapsule(qs * vec2(0.84, 1.0), 0.018, 0.041);
    float flatLid = qs.y - 0.004;
    res.dist = visorSmax(bowl, flatLid, 0.008);
    res.glowScale = 0.85;
  } else if (exprId == 8) {
    float pulse = 1.0 + 0.028 * sin(t * 5.2);
    res.dist = sdVisorCapsule(qSymSide / pulse, 0.005, 0.052) * pulse;
    res.starGlint = visorSparkleMask(qSymSide - vec2(-0.006, 0.006), 0.034) * (0.9 + 0.2 * sin(t * 8.0));
    res.glowScale = 1.25;
  } else if (exprId == 9) {
    float beat = 1.0 + 0.052 * abs(sin(t * 3.6));
    float scale = 0.072 * beat;
    vec2 qh = vec2(qSymSide.x, qSymSide.y + 0.036 * beat) / scale;
    res.dist = sdVisorHeartIQ(qh) * scale;
    res.loveMix = 1.0;
    res.glowScale = 1.18;
    res.blush = softCheek * 0.90;
    res.starGlint = visorSparkleMask(qSymSide - vec2(-0.016, 0.020), 0.014) * 0.85;
  } else {
    vec2 apex = vec2(-0.029, -0.002);
    vec2 topOuter = vec2(0.036, 0.035);
    vec2 botOuter = vec2(0.036, -0.035);
    float segTop = sdVisorSegment(qSymSide, apex, topOuter, 0.0142);
    float segBot = sdVisorSegment(qSymSide, apex, botOuter, 0.0142);
    res.dist = visorSmin(segTop, segBot, 0.005);
    res.glowScale = 1.20;
    res.angryMix = 1.0;
  }

  return res;
}

EyeSample sampleSideBlendedEye(vec2 p, float side) {
  vec2 pLook = p - uEyeLook;
  float openY = mix(1.0, 0.065, clamp(uBlink, 0.0, 1.0));
  vec2 pBlink = vec2(pLook.x, (pLook.y - 0.004) / openY + 0.004);
  float blinkComp = sqrt(openY);

  EyeSample sFrom = evalVisorEyeSide(uExprFrom, pBlink, side, uTime);
  EyeSample sTo = evalVisorEyeSide(uExprTo, pBlink, side, uTime);

  float m = smoothstep(0.0, 1.0, clamp(uExprMix, 0.0, 1.0));
  EyeSample outS;
  outS.dist = mix(sFrom.dist, sTo.dist, m) * blinkComp;
  outS.glowScale = mix(sFrom.glowScale, sTo.glowScale, m);
  outS.angryMix = mix(sFrom.angryMix, sTo.angryMix, m);
  outS.loveMix = mix(sFrom.loveMix, sTo.loveMix, m);
  outS.blush = mix(sFrom.blush, sTo.blush, m) * openY;
  outS.starGlint = mix(sFrom.starGlint, sTo.starGlint, m);
  outS.tearGlow = mix(sFrom.tearGlow, sTo.tearGlow, m) * openY;
  outS.catchDark = mix(sFrom.catchDark, sTo.catchDark, m);
  return outS;
}

EyeSample sampleBlendedVisorEye(vec2 p) {
  EyeSample sL = sampleSideBlendedEye(p, -1.0);
  EyeSample sR = sampleSideBlendedEye(p, +1.0);
  EyeSample outS = sL;
  if (sR.dist < sL.dist) {
    outS = sR;
  }
  outS.blush = max(sL.blush, sR.blush);
  outS.tearGlow = max(sL.tearGlow, sR.tearGlow);
  return outS;
}
`;

const VISOR_VERTEX_SHADER = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>

varying vec2 vUv;

void main() {
  vUv = uv;
  #include <skinbase_vertex>
  #include <begin_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
}
`;

// Renders ONLY the crisp luminous eye light cores + razor-tight 1.5cm inner corona in additive blending
// so the outer glow never clips against the 0.42x0.22 overlay quad; wide curved glass scatter is rendered
// across the full Visor_Glass dome behind it.
const VISOR_FRAGMENT_SHADER = /* glsl */ `
${VISOR_SHARED_SDF_GLSL}

varying vec2 vUv;

void main() {
  vec2 p = vec2((vUv.x - 0.5) * 0.420, (0.5 - vUv.y) * 0.220);

  // Soft elliptical safety bound (zero rectangular edge fade anywhere near corners)
  float ellipR = length(vec2(p.x / 0.205, p.y / 0.106));
  float domeBound = 1.0 - smoothstep(0.82, 0.99, ellipR);

  EyeSample sL = sampleSideBlendedEye(p, -1.0);
  EyeSample sR = sampleSideBlendedEye(p, +1.0);
  EyeSample s = sL;
  if (sR.dist < sL.dist) {
    s = sR;
  }
  s.blush = max(sL.blush, sR.blush);
  s.tearGlow = max(sL.tearGlow, sR.tearGlow);
  float d = s.dist;

  float coreMask = 1.0 - smoothstep(-0.0020, 0.0020, d);
  // Steep glowing optical filament gradient: hot incandescent white-cream center -> saturated gold-amber bezel
  float innerDepth = smoothstep(0.0, -0.020, d);
  float hotHeart = pow(smoothstep(-0.004, -0.036, d), 1.35);

  vec3 normalRim = vec3(1.0, 0.42, 0.03);
  vec3 normalMid = vec3(1.0, 0.78, 0.22);
  vec3 normalHot = vec3(1.0, 0.99, 0.92);

  vec3 angryRim = vec3(1.0, 0.14, 0.01);
  vec3 angryMid = vec3(1.0, 0.56, 0.08);

  vec3 loveRim = vec3(1.0, 0.20, 0.40);
  vec3 loveMid = vec3(1.0, 0.78, 0.76);

  vec3 rimCol = mix(mix(normalRim, angryRim, s.angryMix), loveRim, s.loveMix);
  vec3 midCol = mix(mix(normalMid, angryMid, s.angryMix), loveMid, s.loveMix);
  vec3 hotCol = mix(normalHot, vec3(1.0, 0.94, 0.90), s.loveMix * 0.45);

  vec3 eyeFill = mix(rimCol, midCol, innerDepth);
  eyeFill = mix(eyeFill, hotCol, hotHeart * 0.85);
  eyeFill *= (1.0 - s.catchDark);
  eyeFill = mix(eyeFill, vec3(1.0, 0.995, 0.95) * 1.35, clamp(s.starGlint, 0.0, 1.0) * coreMask);

  // Additive tight inner corona from each eye individually (strictly zero by d = 0.016m)
  float cL = pow(clamp(1.0 - max(sL.dist, 0.0) / 0.016, 0.0, 1.0), 2.75);
  float cR = pow(clamp(1.0 - max(sR.dist, 0.0) / 0.016, 0.0, 1.0), 2.75);
  float tightCorona = min(1.0, cL + cR) * 0.88 * domeBound;
  vec3 coronaCol = mix(vec3(1.0, 0.44, 0.04), vec3(1.0, 0.18, 0.02), s.angryMix);
  coronaCol = mix(coronaCol, vec3(1.0, 0.28, 0.46), s.loveMix);

  vec3 blushCol = vec3(1.0, 0.30, 0.42) * (s.blush * 0.65 * domeBound);
  vec3 tearCol = vec3(0.56, 0.88, 1.0) * (s.tearGlow * 1.15 * domeBound);

  float blinkGain = 1.0 - 0.55 * clamp(uBlink, 0.0, 1.0);
  vec3 radiance =
    eyeFill * (coreMask * 1.85 * s.glowScale * blinkGain)
    + coronaCol * (tightCorona * s.glowScale * blinkGain)
    + blushCol
    + tearCol;

  // Discard empty fragments early so zero quad plane is ever blended outside tight corona
  if (max(radiance.r, max(radiance.g, radiance.b)) < 0.002) {
    discard;
  }

  gl_FragColor = vec4(radiance, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createVisorDisplayMaterial(
  sharedUniforms?: VisorShaderUniforms,
): THREE.ShaderMaterial {
  const uniforms = sharedUniforms ?? createVisorShaderUniforms();
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VISOR_VERTEX_SHADER,
    fragmentShader: VISOR_FRAGMENT_SHADER,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.FrontSide,
    toneMapped: true,
  });
}

/**
 * Upgrades the full curved Visor_Glass material so emitted eye light radiates smoothly across
 * the dark glass dome via additive left+right eye inverse-square glow (zero center crease, zero rectangles).
 */
export function upgradeVisorGlassMaterial(
  pbr: THREE.MeshPhysicalMaterial,
  sharedUniforms: VisorShaderUniforms,
): void {
  pbr.color.setRGB(0.0005, 0.0005, 0.0012);
  pbr.metalness = 0.0;
  pbr.roughness = 0.018;
  pbr.clearcoat = 0.82;
  pbr.clearcoatRoughness = 0.018;
  pbr.specularIntensity = 0.58;
  pbr.envMapIntensity = 0.36;

  pbr.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, sharedUniforms);

    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vVisorLocalPos;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvVisorLocalPos = position;");

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <emissivemap_pars_fragment>",
        `#include <emissivemap_pars_fragment>
varying vec3 vVisorLocalPos;
${VISOR_SHARED_SDF_GLSL}

float evalGlassEyeScatter(float d, float vDot) {
  float closeFade = smoothstep(0.068, 0.004, d);
  float invSq = (1.0 / (1.0 + pow(d / 0.0135, 2.55))) * closeFade;
  float wideFade = smoothstep(0.112, 0.010, d);
  float wideScatter = exp(-d * 30.0) * 0.28 * wideFade;
  float rimCaustic = pow(1.0 - vDot, 2.4) * exp(-d * 24.0) * wideFade * 0.22;
  return invSq * 0.66 + wideScatter + rimCaustic;
}`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
vec2 pvGlass = vec2(vVisorLocalPos.x, vVisorLocalPos.y - 0.5899);
EyeSample glassL = sampleSideBlendedEye(pvGlass, -1.0);
EyeSample glassR = sampleSideBlendedEye(pvGlass, +1.0);
float gdL = max(glassL.dist, 0.0);
float gdR = max(glassR.dist, 0.0);

float vDotGlass = clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0);
float glowL = evalGlassEyeScatter(gdL, vDotGlass);
float glowR = evalGlassEyeScatter(gdR, vDotGlass);
float combinedGlow = glowL + glowR;

float closePeak = max(
  smoothstep(0.032, 0.0, gdL),
  smoothstep(0.032, 0.0, gdR)
);
float angryMixG = mix(glassL.angryMix, glassR.angryMix, 0.5);
float loveMixG = mix(glassL.loveMix, glassR.loveMix, 0.5);
float glowScaleG = mix(glassL.glowScale, glassR.glowScale, 0.5);

vec3 glowAmber = mix(vec3(1.0, 0.36, 0.02), vec3(1.0, 0.16, 0.015), angryMixG);
glowAmber = mix(glowAmber, vec3(1.0, 0.24, 0.44), loveMixG);
vec3 glowWarm = mix(glowAmber, vec3(1.0, 0.78, 0.26), closePeak * 0.85);

float blinkDim = 1.0 - 0.85 * clamp(uBlink, 0.0, 1.0);
totalEmissiveRadiance +=
  glowWarm * (combinedGlow * glowScaleG * blinkDim)
  + vec3(1.0, 0.28, 0.42) * (max(glassL.blush, glassR.blush) * 0.26)
  + vec3(0.45, 0.82, 1.0) * (max(glassL.tearGlow, glassR.tearGlow) * 0.46);
`,
      );
  };
  pbr.customProgramCacheKey = () => "mast-visor-glass-glow-v2";
  pbr.needsUpdate = true;
}

// -----------------------------------------------------------------------------
// 3D Floating Expression Accents (positioned IN FRONT of helmet wings: z >= 0.28!)
// -----------------------------------------------------------------------------

function makeSpriteTexture(
  draw: (ctx: CanvasRenderingContext2D, s: number) => void,
): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    draw(ctx, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createGlowSprite(
  tex: THREE.CanvasTexture,
  scale: number,
  x: number,
  y: number,
  z: number,
): THREE.Sprite {
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    toneMapped: false,
  });
  const sp = new THREE.Sprite(mat);
  sp.position.set(x, y, z);
  sp.scale.set(scale, scale, 1);
  sp.renderOrder = 4;
  return sp;
}

export type ExpressionAccentsHandle = {
  group: THREE.Group;
  update: (expression: MascotExpression, elapsed: number, dt: number, visible: boolean) => void;
  dispose: () => void;
};

export function createExpressionAccentsGroup(): ExpressionAccentsHandle {
  const group = new THREE.Group();
  const textures: THREE.CanvasTexture[] = [];
  const materials: THREE.SpriteMaterial[] = [];

  const registerSprite = (sp: THREE.Sprite) => {
    group.add(sp);
    materials.push(sp.material);
    return sp;
  };

  // All accents placed at z = +0.28..+0.34 so they stay IN FRONT of wings & horns!
  // 1. Gold Burst Rays (EXCITED)
  const burstTex = makeSpriteTexture((ctx, s) => {
    ctx.save();
    ctx.translate(s * 0.5, s * 0.5);
    ctx.shadowColor = "rgba(255, 175, 45, 0.95)";
    ctx.shadowBlur = 24;
    ctx.strokeStyle = "#ffe082";
    ctx.lineCap = "round";
    ctx.lineWidth = 20;
    ctx.beginPath();
    ctx.moveTo(-36, 48);
    ctx.lineTo(-10, -78);
    ctx.moveTo(14, 58);
    ctx.lineTo(54, -46);
    ctx.moveTo(-66, 12);
    ctx.lineTo(-82, -52);
    ctx.stroke();
    ctx.restore();
  });
  textures.push(burstTex);
  const excitedR = registerSprite(createGlowSprite(burstTex, 0.2, 0.36, 0.87, 0.3));
  const excitedL = registerSprite(createGlowSprite(burstTex, 0.16, -0.35, 0.86, 0.3));

  // 2. Question Mark (CURIOUS & CONFUSED)
  const questionTex = makeSpriteTexture((ctx, s) => {
    ctx.save();
    ctx.shadowColor = "rgba(255, 175, 45, 0.95)";
    ctx.shadowBlur = 24;
    ctx.fillStyle = "#ffe28a";
    ctx.font = "900 176px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("?", s * 0.5, s * 0.52);
    ctx.restore();
  });
  textures.push(questionTex);
  const curiousQ = registerSprite(createGlowSprite(questionTex, 0.2, 0.35, 0.88, 0.32));
  const confusedQ1 = registerSprite(createGlowSprite(questionTex, 0.18, 0.31, 0.88, 0.32));
  const confusedQ2 = registerSprite(createGlowSprite(questionTex, 0.15, 0.42, 0.84, 0.3));

  // 3. Glowing Thought Dots (THINKING)
  const dotTex = makeSpriteTexture((ctx, s) => {
    ctx.save();
    ctx.shadowColor = "rgba(255, 185, 55, 0.95)";
    ctx.shadowBlur = 24;
    ctx.fillStyle = "#ffe596";
    ctx.beginPath();
    ctx.arc(s * 0.5, s * 0.5, s * 0.28, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });
  textures.push(dotTex);
  const thinkDots = [
    registerSprite(createGlowSprite(dotTex, 0.075, 0.27, 0.81, 0.32)),
    registerSprite(createGlowSprite(dotTex, 0.095, 0.34, 0.88, 0.32)),
    registerSprite(createGlowSprite(dotTex, 0.12, 0.42, 0.96, 0.32)),
  ];

  // 4. Sleepy Lavender-Blue "Z" (TIRED)
  const zTex = makeSpriteTexture((ctx, s) => {
    ctx.save();
    ctx.shadowColor = "rgba(129, 140, 248, 0.95)";
    ctx.shadowBlur = 24;
    ctx.fillStyle = "#bac5ff";
    ctx.font = "900 164px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("Z", s * 0.5, s * 0.52);
    ctx.restore();
  });
  textures.push(zTex);
  const tiredZs = [
    registerSprite(createGlowSprite(zTex, 0.11, 0.28, 0.82, 0.32)),
    registerSprite(createGlowSprite(zTex, 0.14, 0.35, 0.9, 0.32)),
    registerSprite(createGlowSprite(zTex, 0.17, 0.42, 0.98, 0.32)),
  ];

  // 5. 4-Point Sparkle Star (WOW & LOVE)
  const starTex = makeSpriteTexture((ctx, s) => {
    ctx.save();
    ctx.translate(s * 0.5, s * 0.5);
    ctx.shadowColor = "rgba(255, 185, 55, 0.95)";
    ctx.shadowBlur = 24;
    ctx.fillStyle = "#ffe596";
    ctx.beginPath();
    const outer = 92;
    const inner = 22;
    for (let i = 0; i < 8; i++) {
      const r = i % 2 === 0 ? outer : inner;
      const a = (i * Math.PI) / 4;
      const px = Math.cos(a) * r;
      const py = Math.sin(a) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  });
  textures.push(starTex);
  const wowStars = [
    registerSprite(createGlowSprite(starTex, 0.16, -0.35, 0.87, 0.32)),
    registerSprite(createGlowSprite(starTex, 0.18, 0.36, 0.89, 0.32)),
    registerSprite(createGlowSprite(starTex, 0.11, -0.23, 0.96, 0.3)),
    registerSprite(createGlowSprite(starTex, 0.12, 0.25, 0.97, 0.3)),
  ];

  // 6. Coral-Pink Glowing Heart (LOVE)
  const heartTex = makeSpriteTexture((ctx, s) => {
    ctx.save();
    ctx.translate(s * 0.5, s * 0.54);
    ctx.shadowColor = "rgba(255, 92, 128, 0.92)";
    ctx.shadowBlur = 26;
    const grad = ctx.createLinearGradient(0, -76, 0, 72);
    grad.addColorStop(0, "#ff99b0");
    grad.addColorStop(1, "#ff4772");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(0, 68);
    ctx.bezierCurveTo(-18, 52, -88, 12, -88, -32);
    ctx.bezierCurveTo(-88, -74, -36, -86, 0, -48);
    ctx.bezierCurveTo(36, -86, 88, -74, 88, -32);
    ctx.bezierCurveTo(88, 12, 18, 52, 0, 68);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  });
  textures.push(heartTex);
  const loveHeart = registerSprite(createGlowSprite(heartTex, 0.19, 0.35, 0.88, 0.32));
  const loveSparkleL = registerSprite(createGlowSprite(starTex, 0.13, -0.34, 0.87, 0.32));
  const loveSparkleR = registerSprite(createGlowSprite(starTex, 0.1, 0.23, 0.96, 0.3));

  // 7. Crimson-Orange Anger Vein Mark (ANGRY)
  const angryTex = makeSpriteTexture((ctx, s) => {
    ctx.save();
    ctx.translate(s * 0.5, s * 0.5);
    ctx.shadowColor = "rgba(255, 62, 36, 0.95)";
    ctx.shadowBlur = 22;
    ctx.strokeStyle = "#ff4d36";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 18;
    for (let k = 0; k < 4; k++) {
      ctx.save();
      ctx.rotate((k * Math.PI) / 2);
      ctx.beginPath();
      ctx.moveTo(22, 62);
      ctx.quadraticCurveTo(22, 22, 62, 22);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  });
  textures.push(angryTex);
  const angryMark = registerSprite(createGlowSprite(angryTex, 0.18, 0.35, 0.88, 0.32));

  const fadeTo = (sp: THREE.Sprite, targetOpacity: number, dt: number) => {
    const step = Math.min(dt * 8.5, 1.0);
    sp.material.opacity += (targetOpacity - sp.material.opacity) * step;
    sp.visible = sp.material.opacity > 0.015;
  };

  const update = (expression: MascotExpression, elapsed: number, dt: number, visible: boolean) => {
    const active = (match: boolean) => (visible && match ? 1.0 : 0.0);

    // Excited bursts
    const exAlpha = active(expression === "excited");
    fadeTo(excitedR, exAlpha, dt);
    fadeTo(excitedL, exAlpha, dt);
    const pop = 1.0 + Math.sin(elapsed * 8.0) * 0.12;
    excitedR.scale.set(0.2 * pop, 0.2 * pop, 1);
    excitedL.scale.set(0.15 * pop, 0.15 * pop, 1);
    excitedL.material.rotation = 0.7;

    // Curious ?
    fadeTo(curiousQ, active(expression === "curious"), dt);
    curiousQ.position.y = 0.88 + Math.sin(elapsed * 2.8) * 0.022;
    curiousQ.material.rotation = -0.14 + Math.sin(elapsed * 2.1) * 0.06;

    // Confused ??
    const confAlpha = active(expression === "confused");
    fadeTo(confusedQ1, confAlpha, dt);
    fadeTo(confusedQ2, confAlpha, dt);
    confusedQ1.position.y = 0.88 + Math.sin(elapsed * 2.6) * 0.018;
    confusedQ2.position.y = 0.84 + Math.sin(elapsed * 2.6 + 1.0) * 0.018;
    confusedQ1.material.rotation = -0.12;
    confusedQ2.material.rotation = 0.18;

    // Thinking pulsing dots (• • •)
    thinkDots.forEach((sp, idx) => {
      if (!visible || expression !== "thinking") {
        fadeTo(sp, 0, dt);
        return;
      }
      const wave = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(elapsed * 4.5 - idx * 1.1));
      fadeTo(sp, wave, dt);
      const baseSc = 0.075 + idx * 0.022;
      const sc = baseSc * (0.85 + 0.25 * wave);
      sp.scale.set(sc, sc, 1);
    });

    // Tired rising Zzz
    tiredZs.forEach((sp, idx) => {
      if (!visible || expression !== "tired") {
        fadeTo(sp, 0, dt);
        return;
      }
      const phase = (elapsed * 0.42 + idx * 0.33) % 1.0;
      const waveFade = Math.sin(phase * Math.PI);
      fadeTo(sp, Math.pow(waveFade, 0.65), dt);
      sp.position.set(
        0.27 + phase * 0.15 + Math.sin(elapsed * 2.0 + idx) * 0.012,
        0.81 + phase * 0.22,
        0.32,
      );
      const sc = 0.1 + phase * 0.07;
      sp.scale.set(sc, sc, 1);
    });

    // Wow twinkling 4-point sparkles
    wowStars.forEach((sp, idx) => {
      const target = active(expression === "wow");
      const twinkle = 0.68 + 0.32 * Math.sin(elapsed * 5.2 + idx * 1.6);
      fadeTo(sp, target * twinkle, dt);
      const base = idx < 2 ? 0.17 : 0.11;
      const sc = base * (0.85 + 0.25 * Math.sin(elapsed * 5.2 + idx * 1.6));
      sp.scale.set(sc, sc, 1);
    });

    // Love coral heart + sparkles
    const loveAlpha = active(expression === "love");
    fadeTo(loveHeart, loveAlpha, dt);
    fadeTo(loveSparkleL, loveAlpha * (0.7 + 0.3 * Math.sin(elapsed * 4.5)), dt);
    fadeTo(loveSparkleR, loveAlpha * (0.7 + 0.3 * Math.cos(elapsed * 4.5)), dt);
    loveHeart.position.y = 0.88 + Math.sin(elapsed * 2.6) * 0.022;
    const hPulse = 0.18 * (1.0 + 0.06 * Math.sin(elapsed * 5.0));
    loveHeart.scale.set(hPulse, hPulse, 1);
    loveHeart.material.rotation = Math.sin(elapsed * 2.2) * 0.08;

    // Angry crimson vein mark
    fadeTo(angryMark, active(expression === "angry"), dt);
    const aPulse = 0.18 * (1.0 + 0.1 * Math.abs(Math.sin(elapsed * 9.0)));
    angryMark.scale.set(aPulse, aPulse, 1);
    angryMark.material.rotation = 0.22;
  };

  const dispose = () => {
    materials.forEach((m) => m.dispose());
    textures.forEach((t) => t.dispose());
  };

  return { group, update, dispose };
}
