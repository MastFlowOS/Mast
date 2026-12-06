import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { cn } from "@/lib/utils";
import {
  computeSignedAngleVelocity,
  createCapePhysicsController,
  type CapePhysicsController,
} from "@/components/mast/capePhysics";
import {
  createExpressionAccentsGroup,
  createVisorDisplayMaterial,
  createVisorShaderUniforms,
  getExpressionIndex,
  upgradeVisorGlassMaterial,
  type MascotExpression,
} from "@/components/mast/mascotExpressions";
import {
  createDiscoveryPropRig,
  DISCOVERY_COUNTER_WORLD_POS,
  type DiscoveryBeat,
  type DiscoveryPropRig,
} from "@/components/mast/discoveryProps";
import {
  createWritingPropRig,
  evalWritingCursor,
  type WritingBeat,
  type WritingPropRig,
} from "@/components/mast/writingProps";

export type { DiscoveryBeat, WritingBeat };
export type MascotAnimation = "idle" | "walk" | "carry" | "discovery" | "writing" | "wave";

export type MascotStats = {
  triangles: number;
  fps: number;
  loaded: boolean;
  hasBlinkMorph: boolean;
  hasCapeRig?: boolean;
  hasCarryAnim?: boolean;
  hasWalkAnim?: boolean;
  hasDiscoveryAnim?: boolean;
  hasWritingAnim?: boolean;
  hasWaveAnim?: boolean;
  error?: string;
};

export type Mascot3DViewerProps = {
  modelUrl?: string;
  mode?: "studio" | "floating";
  expression?: MascotExpression;
  animation?: MascotAnimation;
  showAccents?: boolean;
  eyeFollowCursor?: boolean;
  autoRotate?: boolean;
  idleMotion?: boolean;
  bloomStrength?: number;
  exposure?: number;
  blinkSignal?: number;
  spinSignal?: number;
  resetSignal?: number;
  discoveryScrapeSignal?: number;
  discoveryGoalSignal?: number;
  discoveryResetSignal?: number;
  discoveryCount?: number;
  discoveryGoal?: number;
  onDiscoveryGemImpact?: () => void;
  onDiscoveryPhaseChange?: (beat: DiscoveryBeat) => void;
  writingFinishSignal?: number;
  writingResetSignal?: number;
  onWritingPhaseChange?: (beat: WritingBeat) => void;
  onStats?: (stats: MascotStats) => void;
  className?: string;
};

const DEFAULT_CAMERA_POS = new THREE.Vector3(-0.71, 0.7, 2.18);
const DEFAULT_CAMERA_TARGET = new THREE.Vector3(0, 0.52, 0);
const DISCOVERY_CAMERA_POS = new THREE.Vector3(-0.52, 1.0, 3.45);
const DISCOVERY_CAMERA_TARGET = new THREE.Vector3(0.0, 0.52, 0.0);
const WRITING_CAMERA_POS = new THREE.Vector3(-0.62, 0.72, 1.96);
const WRITING_CAMERA_TARGET = new THREE.Vector3(0.02, 0.44, 0.08);

/**
 * Paints a smooth radial-feathered studio light card texture (bright luminous core fading cleanly
 * to pure black before the edges) so curved dark visor glass never shows hard rectangular panes.
 */
function createFeatheredLightCardTexture(
  coreHex: string,
  midHex: string,
  outerHex: string,
): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, size, size);
    const half = size * 0.5;
    const grad = ctx.createRadialGradient(half, half, 0, half, half, half * 0.94);
    grad.addColorStop(0.0, coreHex);
    grad.addColorStop(0.14, coreHex);
    grad.addColorStop(0.32, midHex);
    grad.addColorStop(0.56, outerHex);
    grad.addColorStop(0.8, "#120a03");
    grad.addColorStop(1.0, "#000000");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Smooth vertical band gradient so metallic horizon reflections wrap with zero hard edges. */
function createVerticalFadeTexture(peakHex: string): THREE.CanvasTexture {
  const w = 16;
  const h = 128;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0.0, "#000000");
    grad.addColorStop(0.32, peakHex);
    grad.addColorStop(0.68, peakHex);
    grad.addColorStop(1.0, "#000000");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a warm obsidian-gold studio PMREM environment map using additive feathered light domes
 * so 24k gold and obsidian shimmer richly while the front black visor shows clean curved catchlights.
 */
function buildWarmStudioEnv(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();

  // Dark enclosing shell so shadowed obsidian & visor glass remain deep jet-black
  const shell = new THREE.Mesh(
    new THREE.SphereGeometry(18, 24, 16),
    new THREE.MeshBasicMaterial({ color: 0x020101, side: THREE.BackSide, toneMapped: false }),
  );
  envScene.add(shell);

  const addSoftDome = (
    w: number,
    h: number,
    pos: [number, number, number],
    coreHex: string,
    midHex: string,
    outerHex: string,
    intensity: number,
    lookY = 0.55,
  ) => {
    const tex = createFeatheredLightCardTexture(coreHex, midHex, outerHex);
    const mat = new THREE.MeshBasicMaterial({
      map: tex,
      color: new THREE.Color(intensity, intensity, intensity),
      side: THREE.DoubleSide,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.lookAt(0, lookY, 0);
    envScene.add(mesh);
  };

  // Wide & elevated feathered studio domes keep front visor center deep black while sculpting gold & crown
  addSoftDome(5.8, 5.2, [-4.8, 3.8, 1.8], "#fffaf2", "#ffe5be", "#694118", 3.6); // High-left warm key
  addSoftDome(5.2, 4.6, [4.6, 2.2, 1.6], "#fff3df", "#ffd08a", "#52300f", 2.3); // High-right bronze fill
  addSoftDome(3.4, 6.2, [-3.4, 2.4, -2.8], "#ffe2ad", "#ffaa33", "#4a2204", 5.2); // Back-left 24k amber rim
  addSoftDome(3.4, 6.2, [3.4, 2.4, -2.8], "#ffe2ad", "#ffaa33", "#4a2204", 5.2); // Back-right 24k amber rim
  addSoftDome(6.4, 3.8, [0.0, 5.2, 1.2], "#ffffff", "#fff0d6", "#452d14", 2.8, 0.72); // Overhead brow crescent highlight
  addSoftDome(5.2, 4.2, [0.0, -3.9, 0.6], "#ffcf87", "#b8782d", "#241305", 0.88); // Low warm under-bounce (kept below visor lip)

  // Soft vertically-feathered warm gold reflection horizon
  const horizonTex = createVerticalFadeTexture("#4f3110");
  const horizonBand = new THREE.Mesh(
    new THREE.CylinderGeometry(9.0, 9.0, 2.4, 48, 1, true),
    new THREE.MeshBasicMaterial({
      map: horizonTex,
      color: new THREE.Color(0.72, 0.72, 0.72),
      side: THREE.BackSide,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  horizonBand.position.y = 0.65;
  envScene.add(horizonBand);

  const envRT = pmrem.fromScene(envScene, 0.042);

  envScene.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => {
        if (m instanceof THREE.MeshBasicMaterial && m.map) {
          m.map.dispose();
        }
        m.dispose();
      });
    }
  });
  pmrem.dispose();

  return envRT;
}

/** Smooth circular radial vignette alpha texture so the studio floor melts into darkness without hard corners. */
function createRadialAlphaTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const grad = ctx.createRadialGradient(
      size / 2,
      size / 2,
      size * 0.08,
      size / 2,
      size / 2,
      size * 0.5,
    );
    grad.addColorStop(0.0, "#ffffff");
    grad.addColorStop(0.24, "#909090");
    grad.addColorStop(0.48, "#181818");
    grad.addColorStop(0.68, "#000000");
    grad.addColorStop(1.0, "#000000");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Fallback eye shader used only if a legacy GLB lacks Head_Visor_Display.
 */
function upgradeFallbackEyeMaterial(srcMat: THREE.Material): THREE.MeshStandardMaterial {
  const mat =
    srcMat instanceof THREE.MeshStandardMaterial ? srcMat : new THREE.MeshStandardMaterial();
  mat.color.setHex(0x000000);
  mat.emissive.setRGB(1.0, 0.72, 0.22);
  mat.emissiveIntensity = 1.0;
  mat.roughness = 0.25;
  mat.metalness = 0.0;
  mat.envMapIntensity = 0.0;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <emissivemap_fragment>",
      `
      #include <emissivemap_fragment>
      float eyeDot = clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0);
      float eyeRim = 1.0 - eyeDot;
      vec3 eyeCore = vec3(1.0, 0.85, 0.36);
      vec3 eyeEdge = vec3(1.0, 0.38, 0.03);
      vec3 eyeGlow = mix(eyeCore, eyeEdge, smoothstep(0.10, 0.78, eyeRim));
      totalEmissiveRadiance = eyeGlow * 1.62;
      diffuseColor.rgb = vec3(0.0);
      `,
    );
  };
  mat.customProgramCacheKey = () => "mast-eye-fresnel-v2";
  mat.needsUpdate = true;
  return mat;
}

function getExpressionPosture(expr: MascotExpression): {
  pitchX: number;
  rollZ: number;
  bobAmp: number;
  bobFreq: number;
  baseY: number;
} {
  switch (expr) {
    case "happy":
      return { pitchX: -0.025, rollZ: 0.0, bobAmp: 0.012, bobFreq: 3.0, baseY: 0.005 };
    case "excited":
      return { pitchX: -0.05, rollZ: 0.0, bobAmp: 0.018, bobFreq: 5.5, baseY: 0.012 };
    case "curious":
      return { pitchX: -0.025, rollZ: -0.155, bobAmp: 0.006, bobFreq: 1.9, baseY: 0.003 };
    case "confused":
      return { pitchX: 0.015, rollZ: 0.14, bobAmp: 0.005, bobFreq: 1.7, baseY: 0.0 };
    case "thinking":
      return { pitchX: -0.03, rollZ: -0.095, bobAmp: 0.004, bobFreq: 1.4, baseY: 0.002 };
    case "sad":
      return { pitchX: 0.14, rollZ: 0.03, bobAmp: 0.003, bobFreq: 1.1, baseY: -0.005 };
    case "tired":
      return { pitchX: 0.16, rollZ: -0.04, bobAmp: 0.005, bobFreq: 0.9, baseY: -0.007 };
    case "wow":
      return { pitchX: -0.065, rollZ: 0.0, bobAmp: 0.009, bobFreq: 3.4, baseY: 0.009 };
    case "love":
      return { pitchX: -0.025, rollZ: 0.055, bobAmp: 0.009, bobFreq: 2.4, baseY: 0.005 };
    case "angry":
      return { pitchX: 0.11, rollZ: 0.0, bobAmp: 0.004, bobFreq: 4.5, baseY: -0.003 };
    default:
      return { pitchX: 0.0, rollZ: 0.0, bobAmp: 0.006, bobFreq: 1.9, baseY: 0.0 };
  }
}

export function Mascot3DViewer({
  modelUrl = "/models/mast-mascot.glb?v=52",
  mode = "studio",
  expression = "default",
  animation = "idle",
  showAccents = true,
  eyeFollowCursor = true,
  autoRotate = false,
  idleMotion = true,
  bloomStrength = 0,
  exposure = 1.02,
  blinkSignal = 0,
  spinSignal = 0,
  resetSignal = 0,
  discoveryScrapeSignal = 0,
  discoveryGoalSignal = 0,
  discoveryResetSignal = 0,
  discoveryCount = 0,
  discoveryGoal = 5,
  onDiscoveryGemImpact,
  onDiscoveryPhaseChange,
  writingFinishSignal = 0,
  writingResetSignal = 0,
  onWritingPhaseChange,
  onStats,
  className,
}: Mascot3DViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const counterOverlayRef = useRef<HTMLDivElement | null>(null);

  const modeRef = useRef(mode);
  const expressionRef = useRef<MascotExpression>(expression);
  const animationRef = useRef<MascotAnimation>(animation);
  const showAccentsRef = useRef(showAccents);
  const eyeFollowCursorRef = useRef(eyeFollowCursor);
  const autoRotateRef = useRef(autoRotate);
  const idleMotionRef = useRef(idleMotion);
  const bloomStrengthRef = useRef(bloomStrength);
  const exposureRef = useRef(exposure);
  const discoveryCountRef = useRef(discoveryCount);
  const discoveryGoalRef = useRef(discoveryGoal);
  const onDiscoveryGemImpactRef = useRef(onDiscoveryGemImpact);
  const onDiscoveryPhaseChangeRef = useRef(onDiscoveryPhaseChange);
  const onWritingPhaseChangeRef = useRef(onWritingPhaseChange);
  const onStatsRef = useRef(onStats);

  modeRef.current = mode;
  expressionRef.current = expression;
  animationRef.current = animation;
  showAccentsRef.current = showAccents;
  eyeFollowCursorRef.current = eyeFollowCursor;
  autoRotateRef.current = autoRotate;
  idleMotionRef.current = idleMotion;
  bloomStrengthRef.current = bloomStrength;
  exposureRef.current = exposure;
  discoveryCountRef.current = discoveryCount;
  discoveryGoalRef.current = discoveryGoal;
  onDiscoveryGemImpactRef.current = onDiscoveryGemImpact;
  onDiscoveryPhaseChangeRef.current = onDiscoveryPhaseChange;
  onWritingPhaseChangeRef.current = onWritingPhaseChange;
  onStatsRef.current = onStats;

  const liveRefs = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    bloomPass: UnrealBloomPass | null;
    studioGroup: THREE.Group;
    triggerBlink: () => void;
    triggerSpin: () => void;
    resetView: () => void;
    applyMode: (m: "studio" | "floating") => void;
    setExpression: (nextExpr: MascotExpression) => void;
    setAnimation: (nextAnim: MascotAnimation) => void;
    triggerDiscoveryScrape: () => void;
    triggerDiscoveryGoal: () => void;
    resetDiscovery: () => void;
    triggerWritingFinish: () => void;
    resetWriting: () => void;
  } | null>(null);

  useEffect(() => {
    liveRefs.current?.applyMode(mode);
  }, [mode]);

  useEffect(() => {
    liveRefs.current?.setExpression(expression);
  }, [expression]);

  useEffect(() => {
    liveRefs.current?.setAnimation(animation);
  }, [animation]);

  useEffect(() => {
    if (discoveryScrapeSignal > 0) {
      liveRefs.current?.triggerDiscoveryScrape();
    }
  }, [discoveryScrapeSignal]);

  useEffect(() => {
    if (discoveryGoalSignal > 0) {
      liveRefs.current?.triggerDiscoveryGoal();
    }
  }, [discoveryGoalSignal]);

  useEffect(() => {
    if (discoveryResetSignal > 0) {
      liveRefs.current?.resetDiscovery();
    }
  }, [discoveryResetSignal]);

  useEffect(() => {
    if (writingFinishSignal > 0) {
      liveRefs.current?.triggerWritingFinish();
    }
  }, [writingFinishSignal]);

  useEffect(() => {
    if (writingResetSignal > 0) {
      liveRefs.current?.resetWriting();
    }
  }, [writingResetSignal]);

  useEffect(() => {
    if (liveRefs.current?.bloomPass) {
      liveRefs.current.bloomPass.strength = bloomStrength;
    }
  }, [bloomStrength]);

  useEffect(() => {
    if (liveRefs.current) {
      liveRefs.current.renderer.toneMappingExposure = exposure;
    }
  }, [exposure]);

  useEffect(() => {
    if (blinkSignal > 0) {
      liveRefs.current?.triggerBlink();
    }
  }, [blinkSignal]);

  useEffect(() => {
    if (spinSignal > 0) {
      liveRefs.current?.triggerSpin();
    }
  }, [spinSignal]);

  useEffect(() => {
    if (resetSignal > 0) {
      liveRefs.current?.resetView();
    }
  }, [resetSignal]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let rafId = 0;

    const width = Math.max(container.clientWidth, 160);
    const height = Math.max(container.clientHeight, 160);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "WebGL context unavailable";
      onStatsRef.current?.({
        triangles: 0,
        fps: 0,
        loaded: false,
        hasBlinkMorph: false,
        error: msg,
      });
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.AgXToneMapping;
    renderer.toneMappingExposure = exposureRef.current;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const envRT = buildWarmStudioEnv(renderer);
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.62;

    const camera = new THREE.PerspectiveCamera(34, width / height, 0.05, 50);
    camera.position.copy(DEFAULT_CAMERA_POS);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(DEFAULT_CAMERA_TARGET);
    controls.enableDamping = true;
    controls.dampingFactor = 0.11;
    controls.rotateSpeed = 1.15;
    controls.minDistance = 1.05;
    controls.maxDistance = 4.5;
    controls.maxPolarAngle = Math.PI * 0.56;
    controls.update();

    const keyLight = new THREE.DirectionalLight(0xffe6c4, 1.85);
    keyLight.position.set(-2.2, 2.6, 2.4);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(512, 512);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 9.0;
    keyLight.shadow.camera.left = -1.6;
    keyLight.shadow.camera.right = 1.8;
    keyLight.shadow.camera.top = 1.8;
    keyLight.shadow.camera.bottom = -1.4;
    keyLight.shadow.bias = -0.0005;
    scene.add(keyLight);

    const rimLeft = new THREE.DirectionalLight(0xffae3b, 1.65);
    rimLeft.position.set(-2.0, 2.35, -2.0);
    scene.add(rimLeft);

    const rimRight = new THREE.DirectionalLight(0xffae3b, 1.65);
    rimRight.position.set(2.0, 2.35, -2.0);
    scene.add(rimRight);

    const fillLow = new THREE.DirectionalLight(0xd99642, 0.42);
    fillLow.position.set(1.8, -0.4, 1.8);
    scene.add(fillLow);

    const studioGroup = new THREE.Group();
    const alphaTex = createRadialAlphaTexture();
    const floorGeo = new THREE.CircleGeometry(4.6, 48);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x040302,
      roughness: 0.34,
      metalness: 0.04,
      envMapIntensity: 0.12,
      transparent: true,
      alphaMap: alphaTex,
      depthWrite: false,
    });
    const floorDisc = new THREE.Mesh(floorGeo, floorMat);
    floorDisc.rotation.x = -Math.PI / 2;
    floorDisc.position.y = -0.001;
    studioGroup.add(floorDisc);

    const shadowFloorGeo = new THREE.CircleGeometry(2.1, 48);
    const shadowFloorMat = new THREE.ShadowMaterial({ opacity: 0.62 });
    const shadowDisc = new THREE.Mesh(shadowFloorGeo, shadowFloorMat);
    shadowDisc.rotation.x = -Math.PI / 2;
    shadowDisc.position.y = 0.0005;
    shadowDisc.receiveShadow = true;
    studioGroup.add(shadowDisc);
    scene.add(studioGroup);

    // Lazily create postprocessing bloom FBOs only if user increases Bloom > 0 (keeps idle/default 0 offscreen FBOs!)
    let currentViewW = width;
    let currentViewH = height;
    let renderTarget: THREE.WebGLRenderTarget | null = null;
    let composer: EffectComposer | null = null;
    let bloomPass: UnrealBloomPass | null = null;

    const ensureComposer = (): EffectComposer => {
      if (composer && bloomPass) return composer;
      const pr = renderer.getPixelRatio();
      renderTarget = new THREE.WebGLRenderTarget(
        Math.max(1, Math.floor(currentViewW * pr)),
        Math.max(1, Math.floor(currentViewH * pr)),
        {
          type: THREE.HalfFloatType,
          samples: 0,
        },
      );
      composer = new EffectComposer(renderer, renderTarget);
      const renderPass = new RenderPass(scene, camera);
      bloomPass = new UnrealBloomPass(
        new THREE.Vector2(currentViewW, currentViewH),
        bloomStrengthRef.current,
        0.4,
        1.28,
      );
      const outputPass = new OutputPass();
      composer.addPass(renderPass);
      composer.addPass(bloomPass);
      composer.addPass(outputPass);
      if (liveRefs.current) {
        liveRefs.current.bloomPass = bloomPass;
      }
      return composer;
    };

    const studioBg = new THREE.Color(0x050403);
    const applyMode = (m: "studio" | "floating") => {
      if (m === "studio") {
        scene.background = studioBg;
        studioGroup.visible = true;
        renderer.setClearColor(0x050403, 1);
      } else {
        scene.background = null;
        studioGroup.visible = false;
        renderer.setClearColor(0x000000, 0);
      }
    };
    applyMode(modeRef.current);

    // Mascot hierarchy & expression state
    const mascotPivot = new THREE.Group();
    mascotPivot.rotation.order = "YXZ";
    scene.add(mascotPivot);

    const accents = createExpressionAccentsGroup();
    mascotPivot.add(accents.group);

    const visorUniforms = createVisorShaderUniforms();
    let visorDisplayMat: THREE.ShaderMaterial | null = null;
    let capeController: CapePhysicsController | null = null;
    const discoveryProps: DiscoveryPropRig = createDiscoveryPropRig();
    scene.add(discoveryProps.root);
    const writingProps: WritingPropRig = createWritingPropRig();
    scene.add(writingProps.root);
    let handLBone: THREE.Bone | null = null;
    let handRBone: THREE.Bone | null = null;
    let mixer: THREE.AnimationMixer | null = null;
    let carryAction: THREE.AnimationAction | null = null;
    let walkAction: THREE.AnimationAction | null = null;
    let waveAction: THREE.AnimationAction | null = null;
    let discJumpInAction: THREE.AnimationAction | null = null;
    let discDigAction: THREE.AnimationAction | null = null;
    let discThrowAction: THREE.AnimationAction | null = null;
    let discJumpOutAction: THREE.AnimationAction | null = null;
    let writeSummonAction: THREE.AnimationAction | null = null;
    let writeLoopAction: THREE.AnimationAction | null = null;
    let writeFinishAction: THREE.AnimationAction | null = null;
    type RestBoneEntry = {
      bone: THREE.Bone;
      position: THREE.Vector3;
      quaternion: THREE.Quaternion;
      scale: THREE.Vector3;
    };
    const restBones: RestBoneEntry[] = [];
    const capeAnimatedBones: {
      bone: THREE.Bone;
      prevAnimQuat: THREE.Quaternion;
      ready: boolean;
    }[] = [];
    type MorphEntry = { mesh: THREE.Mesh; idx: number };
    const blinkTargets: MorphEntry[] = [];
    const carryPinchTargets: MorphEntry[] = [];
    const carryHelperMeshes: THREE.Object3D[] = [];
    let hasVisorDisplay = false;
    let hasCarryAnim = false;
    let hasWalkAnim = false;
    let hasDiscoveryAnim = false;
    let hasWritingAnim = false;
    let hasWaveAnim = false;
    let mascotTriangles = 0;
    let isLoaded = false;

    let targetAnimation: MascotAnimation = animationRef.current;
    let carryBlend = targetAnimation === "carry" ? 1 : 0;
    let walkBlend = targetAnimation === "walk" ? 1 : 0;
    let discoveryBlend = targetAnimation === "discovery" ? 1 : 0;
    let writingBlend = targetAnimation === "writing" ? 1 : 0;
    let waveBlend = targetAnimation === "wave" ? 1 : 0;
    let wasCarryRestored =
      carryBlend === 0 &&
      walkBlend === 0 &&
      discoveryBlend === 0 &&
      writingBlend === 0 &&
      waveBlend === 0;

    let discBeat: DiscoveryBeat = targetAnimation === "discovery" ? "jump_in" : "inactive";
    let reportedDiscBeat: DiscoveryBeat = "inactive";
    let scrapeQueue = 0;
    let goalQueued = false;
    let gemThrownInThrowClip = false;
    let jumpInThumped = false;
    let jumpOutThumped = false;
    let counterPulse = 0;
    let discSubWeights = { jump_in: 1, dig: 0, throw_gem: 0, jump_out: 0 };

    let writeBeat: WritingBeat = targetAnimation === "writing" ? "summon" : "inactive";
    let reportedWriteBeat: WritingBeat = "inactive";
    let writeFinishQueued = false;
    let writeSubWeights = { summon: 1, writing: 0, finish: 0 };

    let cameraGoalActive = false;
    const cameraGoalPos = DEFAULT_CAMERA_POS.clone();
    const cameraGoalTarget = DEFAULT_CAMERA_TARGET.clone();
    const onControlsStart = () => {
      cameraGoalActive = false;
    };
    controls.addEventListener("start", onControlsStart);

    const setDiscBeat = (nextBeat: DiscoveryBeat) => {
      discBeat = nextBeat;
      if (nextBeat !== reportedDiscBeat) {
        reportedDiscBeat = nextBeat;
        onDiscoveryPhaseChangeRef.current?.(nextBeat);
      }
    };

    const setWriteBeat = (nextBeat: WritingBeat) => {
      writeBeat = nextBeat;
      if (nextBeat !== reportedWriteBeat) {
        reportedWriteBeat = nextBeat;
        onWritingPhaseChangeRef.current?.(nextBeat);
      }
    };

    let spinImpulseVel = 0;
    let accumulatedSpinY = 0;
    let autoRotateOffsetY = 0;
    let prevAzimuth = controls.getAzimuthalAngle();
    let prevPivotRotY = 0;
    let prevPivotPosY = 0;
    let kinematicsInitialized = false;

    const initialIdx = getExpressionIndex(expressionRef.current);
    const exprState = {
      fromIdx: initialIdx,
      toIdx: initialIdx,
      mix: 1.0,
      activeExpr: expressionRef.current,
      impulse: 0.0,
    };

    const targetLook = new THREE.Vector2(0, 0);
    const currentLook = new THREE.Vector2(0, 0);
    let currentPitchX = 0;
    let currentRollZ = 0;

    let blinkProgress = -1;
    let nextAutoBlinkAt = 3.2;

    const setExpression = (nextExpr: MascotExpression) => {
      if (nextExpr === exprState.activeExpr) return;
      const nextIdx = getExpressionIndex(nextExpr);
      exprState.fromIdx = exprState.toIdx;
      exprState.toIdx = nextIdx;
      exprState.mix = 0.0;
      exprState.activeExpr = nextExpr;
      if (nextExpr === "wow" || nextExpr === "excited" || nextExpr === "angry") {
        exprState.impulse = 1.0;
      }
      visorUniforms.uExprFrom.value = exprState.fromIdx;
      visorUniforms.uExprTo.value = exprState.toIdx;
      visorUniforms.uExprMix.value = 0.0;
    };

    const beginDiscoverySequence = () => {
      discoveryProps.reset();
      scrapeQueue = 0;
      goalQueued = false;
      gemThrownInThrowClip = false;
      jumpInThumped = false;
      jumpOutThumped = false;
      discSubWeights = { jump_in: 1, dig: 0, throw_gem: 0, jump_out: 0 };
      if (discJumpInAction) {
        discJumpInAction.reset().play();
      }
      if (discDigAction) {
        discDigAction.reset().play();
        discDigAction.setEffectiveWeight(0);
      }
      if (discThrowAction) {
        discThrowAction.stop();
      }
      if (discJumpOutAction) {
        discJumpOutAction.stop();
      }
      setDiscBeat("jump_in");
    };

    const beginWritingSequence = () => {
      writingProps.reset();
      writeFinishQueued = false;
      writeSubWeights = { summon: 1, writing: 0, finish: 0 };
      if (writeSummonAction) {
        writeSummonAction.reset().play();
      }
      if (writeLoopAction) {
        writeLoopAction.reset().play();
        writeLoopAction.setEffectiveWeight(0);
      }
      if (writeFinishAction) {
        writeFinishAction.stop();
      }
      setWriteBeat("summon");
    };

    const setAnimation = (nextAnim: MascotAnimation) => {
      const prevAnim = targetAnimation;
      targetAnimation = nextAnim;
      if (nextAnim === "discovery" && prevAnim !== "discovery") {
        writingProps.reset();
        setWriteBeat("inactive");
        beginDiscoverySequence();
        if (modeRef.current === "studio") {
          cameraGoalPos.copy(DISCOVERY_CAMERA_POS);
          cameraGoalTarget.copy(DISCOVERY_CAMERA_TARGET);
          cameraGoalActive = true;
        }
      } else if (nextAnim === "writing" && prevAnim !== "writing") {
        discoveryProps.reset();
        setDiscBeat("inactive");
        beginWritingSequence();
        if (modeRef.current === "studio") {
          cameraGoalPos.copy(WRITING_CAMERA_POS);
          cameraGoalTarget.copy(WRITING_CAMERA_TARGET);
          cameraGoalActive = true;
        }
      } else if (nextAnim !== "discovery" && nextAnim !== "writing") {
        if (prevAnim === "discovery") {
          discoveryProps.reset();
          setDiscBeat("inactive");
        }
        if (prevAnim === "writing") {
          writingProps.reset();
          setWriteBeat("inactive");
        }
        if ((prevAnim === "discovery" || prevAnim === "writing") && modeRef.current === "studio") {
          cameraGoalPos.copy(DEFAULT_CAMERA_POS);
          cameraGoalTarget.copy(DEFAULT_CAMERA_TARGET);
          cameraGoalActive = true;
        }
      }
    };

    const triggerDiscoveryScrape = () => {
      if (targetAnimation !== "discovery") return;
      scrapeQueue = Math.min(3, scrapeQueue + 1);
    };

    const triggerDiscoveryGoal = () => {
      if (targetAnimation !== "discovery") return;
      goalQueued = true;
      if (discBeat === "inactive" || discBeat === "jump_in" || discBeat === "digging") {
        if (discJumpOutAction) {
          discJumpOutAction.reset().play();
          jumpOutThumped = false;
        }
        setDiscBeat("jump_out");
      }
    };

    const resetDiscovery = () => {
      if (targetAnimation !== "discovery") return;
      beginDiscoverySequence();
    };

    const triggerWritingFinish = () => {
      if (targetAnimation !== "writing") return;
      writeFinishQueued = true;
      if (writeBeat === "inactive" || writeBeat === "summon" || writeBeat === "writing") {
        if (writeFinishAction) {
          writeFinishAction.reset().play();
        }
        writeFinishQueued = false;
        setWriteBeat("finish");
      }
    };

    const resetWriting = () => {
      if (targetAnimation !== "writing") return;
      beginWritingSequence();
    };

    const triggerBlink = () => {
      if ((hasVisorDisplay || blinkTargets.length > 0) && blinkProgress < 0) {
        blinkProgress = 0;
      }
    };

    const triggerSpin = () => {
      spinImpulseVel = Math.min(spinImpulseVel + 14.5, 24.0);
    };

    const resetView = () => {
      spinImpulseVel = 0;
      accumulatedSpinY = 0;
      autoRotateOffsetY = 0;
      mascotPivot.rotation.y = 0;
      cameraGoalActive = false;
      if (targetAnimation === "discovery" && modeRef.current === "studio") {
        camera.position.copy(DISCOVERY_CAMERA_POS);
        controls.target.copy(DISCOVERY_CAMERA_TARGET);
      } else if (targetAnimation === "writing" && modeRef.current === "studio") {
        camera.position.copy(WRITING_CAMERA_POS);
        controls.target.copy(WRITING_CAMERA_TARGET);
      } else {
        camera.position.copy(DEFAULT_CAMERA_POS);
        controls.target.copy(DEFAULT_CAMERA_TARGET);
      }
      controls.update();
      prevAzimuth = controls.getAzimuthalAngle();
      prevPivotRotY = mascotPivot.rotation.y;
      capeController?.reset();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!eyeFollowCursorRef.current) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = THREE.MathUtils.clamp(
        (e.clientX - (rect.left + rect.width * 0.5)) / (window.innerWidth * 0.45),
        -1,
        1,
      );
      const ny = THREE.MathUtils.clamp(
        -((e.clientY - (rect.top + rect.height * 0.44)) / (window.innerHeight * 0.45)),
        -1,
        1,
      );
      targetLook.set(nx * 0.015, ny * 0.009);
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });

    liveRefs.current = {
      renderer,
      scene,
      camera,
      controls,
      bloomPass,
      studioGroup,
      triggerBlink,
      triggerSpin,
      resetView,
      applyMode,
      setExpression,
      setAnimation,
      triggerDiscoveryScrape,
      triggerDiscoveryGoal,
      resetDiscovery,
      triggerWritingFinish,
      resetWriting,
    };

    const loader = new GLTFLoader();
    loader.load(
      modelUrl,
      (gltf) => {
        if (disposed) return;
        const root = gltf.scene;

        const eyeFallbackMeshes: THREE.Mesh[] = [];
        let triCount = 0;

        root.traverse((obj) => {
          if (obj instanceof THREE.Bone) {
            restBones.push({
              bone: obj,
              position: obj.position.clone(),
              quaternion: obj.quaternion.clone(),
              scale: obj.scale.clone(),
            });
            if (/^Cape_C_\d+$/.test(obj.name)) {
              capeAnimatedBones.push({
                bone: obj,
                prevAnimQuat: obj.quaternion.clone(),
                ready: false,
              });
            }
            return;
          }
          if (!(obj instanceof THREE.Mesh)) return;

          if (obj.name.includes("Visor_Display")) {
            hasVisorDisplay = true;
            const prevMat = obj.material;
            if (Array.isArray(prevMat)) prevMat.forEach((m) => m.dispose());
            else prevMat?.dispose();

            visorUniforms.uExprFrom.value = exprState.fromIdx;
            visorUniforms.uExprTo.value = exprState.toIdx;
            visorUniforms.uExprMix.value = exprState.mix;
            visorDisplayMat = createVisorDisplayMaterial(visorUniforms);

            obj.material = visorDisplayMat;
            obj.castShadow = false;
            obj.receiveShadow = false;
            obj.renderOrder = 2;
            obj.frustumCulled = false;
            return;
          }

          if (obj.name.includes("Carry_Panties") || obj.name.includes("Carry_WaistCuff")) {
            carryHelperMeshes.push(obj);
            obj.visible = targetAnimation === "carry";
            obj.frustumCulled = false;
          }

          if (obj.name.includes("Head_Eye")) {
            eyeFallbackMeshes.push(obj);
          }

          obj.castShadow = obj.name.includes("MAST_Mascot") || obj.name.includes("Body_Cape");
          obj.receiveShadow = false;
          if (obj instanceof THREE.SkinnedMesh) {
            obj.frustumCulled = false;
          }

          const geom = obj.geometry;
          if (geom) {
            if (geom.index) {
              triCount += geom.index.count / 3;
            } else if (geom.attributes.position) {
              triCount += geom.attributes.position.count / 3;
            }
          }

          if (obj.morphTargetDictionary && obj.morphTargetDictionary.Blink !== undefined) {
            blinkTargets.push({ mesh: obj, idx: obj.morphTargetDictionary.Blink });
          }
          if (obj.morphTargetDictionary && obj.morphTargetDictionary.Carry_Pinch !== undefined) {
            carryPinchTargets.push({ mesh: obj, idx: obj.morphTargetDictionary.Carry_Pinch });
          }

          const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
          const updated = materials.map((mat) => {
            const mName = mat?.name || "";
            if (mName.includes("Eye_Glow") || obj.name.includes("Head_Eye")) {
              return upgradeFallbackEyeMaterial(mat);
            }
            if (
              mat instanceof THREE.MeshPhysicalMaterial ||
              mat instanceof THREE.MeshStandardMaterial
            ) {
              const pbr = mat as THREE.MeshPhysicalMaterial;
              if (mName.includes("Gold")) {
                pbr.color.setRGB(0.94, 0.65, 0.18);
                pbr.metalness = 0.98;
                pbr.roughness = 0.16;
                pbr.clearcoat = 0.0;
                pbr.envMapIntensity = 1.65;
              } else if (mName.includes("Carry_Panties")) {
                pbr.color.setRGB(1.0, 1.0, 1.0);
                pbr.metalness = 0.0;
                pbr.roughness = 0.52;
                pbr.specularIntensity = 0.18;
                pbr.clearcoat = 0.0;
                pbr.sheen = 0.28;
                pbr.sheenColor.setRGB(0.95, 0.98, 1.0);
                pbr.envMapIntensity = 0.28;
                if (pbr.map) {
                  pbr.emissiveMap = pbr.map;
                }
                pbr.emissive.setRGB(0.22, 0.23, 0.25);
                pbr.side = THREE.DoubleSide;
              } else if (mName.includes("Carry_WaistCuff")) {
                pbr.color.setRGB(0.01, 0.011, 0.016);
                pbr.metalness = 0.0;
                pbr.roughness = 0.58;
                pbr.specularIntensity = 0.12;
                pbr.clearcoat = 0.0;
                pbr.envMapIntensity = 0.14;
              } else if (mName.includes("Armor_Obsidian")) {
                pbr.color.setRGB(0.007, 0.007, 0.01);
                pbr.metalness = 0.14;
                pbr.roughness = 0.16;
                pbr.clearcoat = 0.0;
                pbr.envMapIntensity = 0.48;
              } else if (mName.includes("Visor_Glass")) {
                upgradeVisorGlassMaterial(pbr, visorUniforms);
              } else if (mName.includes("Cape_Black")) {
                pbr.color.setRGB(0.0022, 0.0022, 0.0032);
                pbr.metalness = 0.0;
                pbr.roughness = 0.64;
                pbr.specularIntensity = 0.14;
                pbr.clearcoat = 0.0;
                pbr.sheen = 0.0;
                pbr.envMapIntensity = 0.08;
              }
              pbr.needsUpdate = true;
            }
            return mat;
          });
          obj.material = Array.isArray(obj.material) ? updated : updated[0];
        });

        // Hide static fallback pill eyes when the dynamic GLSL SDF visor overlay is present
        if (hasVisorDisplay) {
          for (const eyeMesh of eyeFallbackMeshes) {
            eyeMesh.visible = false;
          }
        }

        const box = new THREE.Box3().setFromObject(root);
        const center = new THREE.Vector3();
        box.getCenter(center);
        root.position.set(-center.x, -box.min.y, -center.z);

        mascotPivot.add(root);
        capeController = createCapePhysicsController(root);
        handLBone =
          (root.getObjectByName("Hand_L") as THREE.Bone | undefined) ??
          (root.getObjectByName("Forearm_L") as THREE.Bone | undefined) ??
          null;
        handRBone =
          (root.getObjectByName("Hand_R") as THREE.Bone | undefined) ??
          (root.getObjectByName("Forearm_R") as THREE.Bone | undefined) ??
          null;

        if (gltf.animations && gltf.animations.length > 0) {
          mixer = new THREE.AnimationMixer(root);
          const carryClip =
            THREE.AnimationClip.findByName(gltf.animations, "Carry") ?? gltf.animations[0];
          if (carryClip) {
            carryAction = mixer.clipAction(carryClip);
            carryAction.setLoop(THREE.LoopRepeat, Infinity);
            carryAction.play();
            carryAction.setEffectiveWeight(carryBlend);
            hasCarryAnim = true;
          }
          const walkClip = THREE.AnimationClip.findByName(gltf.animations, "Walk");
          if (walkClip) {
            walkAction = mixer.clipAction(walkClip);
            walkAction.setLoop(THREE.LoopRepeat, Infinity);
            walkAction.play();
            walkAction.setEffectiveWeight(walkBlend);
            hasWalkAnim = true;
          }
          const waveClip = THREE.AnimationClip.findByName(gltf.animations, "Wave");
          if (waveClip) {
            waveAction = mixer.clipAction(waveClip);
            waveAction.setLoop(THREE.LoopRepeat, Infinity);
            waveAction.play();
            waveAction.setEffectiveWeight(waveBlend);
            hasWaveAnim = true;
          }
          const dJumpIn = THREE.AnimationClip.findByName(gltf.animations, "Discovery_JumpIn");
          const dDig = THREE.AnimationClip.findByName(gltf.animations, "Discovery_Dig");
          const dThrow = THREE.AnimationClip.findByName(gltf.animations, "Discovery_Throw");
          const dJumpOut = THREE.AnimationClip.findByName(gltf.animations, "Discovery_JumpOut");
          if (dJumpIn && dDig && dThrow && dJumpOut) {
            discJumpInAction = mixer.clipAction(dJumpIn);
            discJumpInAction.setLoop(THREE.LoopOnce, 1);
            discJumpInAction.clampWhenFinished = true;
            discDigAction = mixer.clipAction(dDig);
            discDigAction.setLoop(THREE.LoopRepeat, Infinity);
            discThrowAction = mixer.clipAction(dThrow);
            discThrowAction.setLoop(THREE.LoopOnce, 1);
            discThrowAction.clampWhenFinished = true;
            discJumpOutAction = mixer.clipAction(dJumpOut);
            discJumpOutAction.setLoop(THREE.LoopOnce, 1);
            discJumpOutAction.clampWhenFinished = true;
            hasDiscoveryAnim = true;
            if (targetAnimation === "discovery") {
              beginDiscoverySequence();
            }
          }
          const wSummon = THREE.AnimationClip.findByName(gltf.animations, "Write_Summon");
          const wLoop = THREE.AnimationClip.findByName(gltf.animations, "Write_Loop");
          const wFinish = THREE.AnimationClip.findByName(gltf.animations, "Write_Finish");
          if (wSummon && wLoop && wFinish) {
            writeSummonAction = mixer.clipAction(wSummon);
            writeSummonAction.setLoop(THREE.LoopOnce, 1);
            writeSummonAction.clampWhenFinished = true;
            writeLoopAction = mixer.clipAction(wLoop);
            writeLoopAction.setLoop(THREE.LoopRepeat, Infinity);
            writeFinishAction = mixer.clipAction(wFinish);
            writeFinishAction.setLoop(THREE.LoopOnce, 1);
            writeFinishAction.clampWhenFinished = true;
            hasWritingAnim = true;
            if (targetAnimation === "writing") {
              beginWritingSequence();
            }
          }
        }

        // Pre-compile carry helper shaders during load so first click to Carry never freezes a frame
        for (const cm of carryHelperMeshes) {
          cm.visible = true;
        }
        for (const entry of carryPinchTargets) {
          if (entry.mesh.morphTargetInfluences) {
            entry.mesh.morphTargetInfluences[entry.idx] = 0.001;
          }
        }
        renderer.compile(scene, camera);
        for (const entry of carryPinchTargets) {
          if (entry.mesh.morphTargetInfluences) {
            entry.mesh.morphTargetInfluences[entry.idx] = targetAnimation === "carry" ? 1 : 0;
          }
        }
        for (const cm of carryHelperMeshes) {
          cm.visible = targetAnimation === "carry";
        }

        mascotTriangles = Math.round(triCount);
        isLoaded = true;

        onStatsRef.current?.({
          triangles: mascotTriangles,
          fps: 60,
          loaded: true,
          hasBlinkMorph: hasVisorDisplay || blinkTargets.length > 0,
          hasCapeRig: capeController.hasRig,
          hasCarryAnim,
          hasWalkAnim,
          hasDiscoveryAnim,
          hasWritingAnim,
          hasWaveAnim,
        });
      },
      undefined,
      (err) => {
        if (disposed) return;
        const msg = err instanceof Error ? err.message : "Failed to load GLB model";
        onStatsRef.current?.({
          triangles: 0,
          fps: 0,
          loaded: false,
          hasBlinkMorph: false,
          error: msg,
        });
      },
    );

    const ro = new ResizeObserver((entries) => {
      if (disposed) return;
      const entry = entries[0];
      if (!entry) return;
      const w = Math.max(1, Math.floor(entry.contentRect.width));
      const h = Math.max(1, Math.floor(entry.contentRect.height));
      currentViewW = w;
      currentViewH = h;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      if (composer && bloomPass) {
        composer.setSize(w, h);
        bloomPass.resolution.set(w, h);
      }
    });
    ro.observe(container);

    let prevTime: number | null = null;
    let elapsed = 0;
    let frameCount = 0;
    let fpsAccumulator = 0;
    let lastReportedFps = -1;
    let lastDebugAttr = "";
    const tmpGemHandPos = new THREE.Vector3();
    const tmpHandLPos = new THREE.Vector3(0.11, 0.34, 0.25);
    const tmpHandRPos = new THREE.Vector3(-0.08, 0.34, 0.24);
    const tmpMascotOrigin = new THREE.Vector3(0, 0.35, 0.2);
    const tmpProj = new THREE.Vector3();

    const animate = (now: number) => {
      if (disposed) return;
      rafId = requestAnimationFrame(animate);

      const dt = prevTime === null ? 1 / 60 : Math.max(0, Math.min((now - prevTime) / 1000, 0.1));
      prevTime = now;
      elapsed += dt;
      frameCount += 1;
      fpsAccumulator += dt;

      if (fpsAccumulator >= 1.0 && isLoaded) {
        const fps = Math.round(frameCount / fpsAccumulator);
        if (lastReportedFps < 0 || Math.abs(fps - lastReportedFps) >= 2) {
          lastReportedFps = fps;
          onStatsRef.current?.({
            triangles: mascotTriangles,
            fps,
            loaded: true,
            hasBlinkMorph: hasVisorDisplay || blinkTargets.length > 0,
            hasCapeRig: capeController?.hasRig ?? false,
            hasCarryAnim,
            hasWalkAnim,
            hasDiscoveryAnim,
            hasWritingAnim,
            hasWaveAnim,
          });
        }
        frameCount = 0;
        fpsAccumulator = 0;
      }

      // Smoothly cross-fade skeletal + morph Carry, Walk, Discovery, Writing & Wave animation blends
      const targetCarry = targetAnimation === "carry" ? 1 : 0;
      const targetWalk = targetAnimation === "walk" ? 1 : 0;
      const targetDiscovery = targetAnimation === "discovery" ? 1 : 0;
      const targetWriting = targetAnimation === "writing" ? 1 : 0;
      const targetWave = targetAnimation === "wave" ? 1 : 0;
      const safeDt = Math.min(dt, 1 / 30);

      const carryTweenDur = targetCarry > carryBlend ? 0.44 : 0.36;
      const carryStep = safeDt / carryTweenDur;
      carryBlend =
        carryBlend < targetCarry
          ? Math.min(1, carryBlend + carryStep)
          : Math.max(0, carryBlend - carryStep);

      const walkTweenDur = targetWalk > walkBlend ? 0.3 : 0.26;
      const walkStep = safeDt / walkTweenDur;
      walkBlend =
        walkBlend < targetWalk
          ? Math.min(1, walkBlend + walkStep)
          : Math.max(0, walkBlend - walkStep);

      const discTweenDur = targetDiscovery > discoveryBlend ? 0.28 : 0.24;
      const discStep = safeDt / discTweenDur;
      discoveryBlend =
        discoveryBlend < targetDiscovery
          ? Math.min(1, discoveryBlend + discStep)
          : Math.max(0, discoveryBlend - discStep);

      const writeTweenDur = targetWriting > writingBlend ? 0.26 : 0.22;
      const writeStep = safeDt / writeTweenDur;
      writingBlend =
        writingBlend < targetWriting
          ? Math.min(1, writingBlend + writeStep)
          : Math.max(0, writingBlend - writeStep);

      const waveTweenDur = targetWave > waveBlend ? 0.28 : 0.24;
      const waveStep = safeDt / waveTweenDur;
      waveBlend =
        waveBlend < targetWave
          ? Math.min(1, waveBlend + waveStep)
          : Math.max(0, waveBlend - waveStep);

      const easeCarry =
        carryBlend * carryBlend * carryBlend * (carryBlend * (carryBlend * 6 - 15) + 10);
      const easeWalk = walkBlend * walkBlend * walkBlend * (walkBlend * (walkBlend * 6 - 15) + 10);
      const easeDiscovery =
        discoveryBlend *
        discoveryBlend *
        discoveryBlend *
        (discoveryBlend * (discoveryBlend * 6 - 15) + 10);
      const easeWriting =
        writingBlend * writingBlend * writingBlend * (writingBlend * (writingBlend * 6 - 15) + 10);
      const easeWave = waveBlend * waveBlend * waveBlend * (waveBlend * (waveBlend * 6 - 15) + 10);

      const carryWeight = easeCarry;
      const walkWeight = easeWalk * (1 - easeCarry);
      const discoveryWeight = easeDiscovery * Math.max(0, 1 - carryWeight - walkWeight);
      const writingWeight =
        easeWriting * Math.max(0, 1 - carryWeight - walkWeight - discoveryWeight);
      const waveWeight =
        easeWave * Math.max(0, 1 - carryWeight - walkWeight - discoveryWeight - writingWeight);

      const isCarryActive = Boolean(carryAction) && carryWeight > 0.004;
      const isWalkActive = Boolean(walkAction) && walkWeight > 0.004;
      const isDiscoveryActive = hasDiscoveryAnim && discoveryWeight > 0.004;
      const isWritingActive = hasWritingAnim && writingWeight > 0.004;
      const isWaveActive = Boolean(waveAction) && waveWeight > 0.004;

      for (const cm of carryHelperMeshes) {
        cm.visible = isCarryActive;
      }

      if (
        mixer &&
        (carryAction || walkAction || waveAction || hasDiscoveryAnim || hasWritingAnim)
      ) {
        if (
          isCarryActive ||
          isWalkActive ||
          isDiscoveryActive ||
          isWritingActive ||
          isWaveActive ||
          targetCarry > 0 ||
          targetWalk > 0 ||
          targetDiscovery > 0 ||
          targetWriting > 0 ||
          targetWave > 0
        ) {
          wasCarryRestored = false;
          // Restore ONLY Cape_C_1..5 to pre-physics animated base pose (never clobber body bones!)
          for (const cb of capeAnimatedBones) {
            if (cb.ready) {
              cb.bone.quaternion.copy(cb.prevAnimQuat);
            }
          }
          if (carryAction) {
            carryAction.setEffectiveWeight(carryWeight);
          }
          if (walkAction) {
            walkAction.setEffectiveWeight(walkWeight);
            if (!isWalkActive && targetWalk === 0) {
              walkAction.time = 0;
            }
          }
          if (waveAction) {
            waveAction.setEffectiveWeight(waveWeight);
            if (!isWaveActive && targetWave === 0) {
              waveAction.time = 0;
            }
          }

          if (hasDiscoveryAnim) {
            const subRate = safeDt / 0.13;
            const activeSubKey: keyof typeof discSubWeights =
              discBeat === "jump_in"
                ? "jump_in"
                : discBeat === "digging"
                  ? "dig"
                  : discBeat === "throw_gem"
                    ? "throw_gem"
                    : "jump_out";
            discSubWeights.jump_in =
              activeSubKey === "jump_in"
                ? Math.min(1, discSubWeights.jump_in + subRate)
                : Math.max(0, discSubWeights.jump_in - subRate);
            discSubWeights.dig =
              activeSubKey === "dig"
                ? Math.min(1, discSubWeights.dig + subRate)
                : Math.max(0, discSubWeights.dig - subRate);
            discSubWeights.throw_gem =
              activeSubKey === "throw_gem"
                ? Math.min(1, discSubWeights.throw_gem + subRate)
                : Math.max(0, discSubWeights.throw_gem - subRate);
            discSubWeights.jump_out =
              activeSubKey === "jump_out"
                ? Math.min(1, discSubWeights.jump_out + subRate)
                : Math.max(0, discSubWeights.jump_out - subRate);

            const subSum =
              discSubWeights.jump_in +
              discSubWeights.dig +
              discSubWeights.throw_gem +
              discSubWeights.jump_out;
            const norm = subSum > 1e-4 ? 1 / subSum : 0;

            discJumpInAction?.setEffectiveWeight(discoveryWeight * discSubWeights.jump_in * norm);
            discDigAction?.setEffectiveWeight(discoveryWeight * discSubWeights.dig * norm);
            discThrowAction?.setEffectiveWeight(discoveryWeight * discSubWeights.throw_gem * norm);
            discJumpOutAction?.setEffectiveWeight(discoveryWeight * discSubWeights.jump_out * norm);
          }

          if (hasWritingAnim) {
            const subRateW = safeDt / 0.14;
            const activeWriteKey: keyof typeof writeSubWeights =
              writeBeat === "summon"
                ? "summon"
                : writeBeat === "finish" || writeBeat === "done"
                  ? "finish"
                  : "writing";
            writeSubWeights.summon =
              activeWriteKey === "summon"
                ? Math.min(1, writeSubWeights.summon + subRateW)
                : Math.max(0, writeSubWeights.summon - subRateW);
            writeSubWeights.writing =
              activeWriteKey === "writing"
                ? Math.min(1, writeSubWeights.writing + subRateW)
                : Math.max(0, writeSubWeights.writing - subRateW);
            writeSubWeights.finish =
              activeWriteKey === "finish"
                ? Math.min(1, writeSubWeights.finish + subRateW)
                : Math.max(0, writeSubWeights.finish - subRateW);

            const wSum = writeSubWeights.summon + writeSubWeights.writing + writeSubWeights.finish;
            const wNorm = wSum > 1e-4 ? 1 / wSum : 0;

            writeSummonAction?.setEffectiveWeight(writingWeight * writeSubWeights.summon * wNorm);
            writeLoopAction?.setEffectiveWeight(writingWeight * writeSubWeights.writing * wNorm);
            writeFinishAction?.setEffectiveWeight(writingWeight * writeSubWeights.finish * wNorm);
          }

          mixer.update(safeDt);

          for (const cb of capeAnimatedBones) {
            cb.prevAnimQuat.copy(cb.bone.quaternion);
            cb.ready = true;
          }
          for (const entry of carryPinchTargets) {
            if (entry.mesh.morphTargetInfluences) {
              const isCuff = entry.mesh.name.includes("WaistCuff");
              const t0 = isCuff ? 0.04 : 0.14;
              const t1 = isCuff ? 0.52 : 0.98;
              const u = Math.max(0, Math.min(1, (easeCarry - t0) / (t1 - t0)));
              entry.mesh.morphTargetInfluences[entry.idx] = u * u * (3.0 - 2.0 * u);
            }
          }

          // Advance Writing sequence beats
          if (isWritingActive && writeBeat !== "inactive") {
            if (writeBeat === "summon" && writeSummonAction) {
              const dur = writeSummonAction.getClip().duration;
              if (writeFinishQueued) {
                writeFinishQueued = false;
                writeFinishAction?.reset().play();
                setWriteBeat("finish");
              } else if (writeSummonAction.time >= dur - 0.015) {
                writeLoopAction?.reset().play();
                setWriteBeat("writing");
              }
            } else if (writeBeat === "writing") {
              if (writeFinishQueued) {
                writeFinishQueued = false;
                writeFinishAction?.reset().play();
                setWriteBeat("finish");
              }
            } else if (writeBeat === "finish" && writeFinishAction) {
              const dur = writeFinishAction.getClip().duration;
              if (writeFinishAction.time >= dur - 0.015) {
                setWriteBeat("done");
              }
            }
          }

          // Advance Discovery sequence beats & trigger gem release / box thumps
          if (isDiscoveryActive && discBeat !== "inactive") {
            if (discBeat === "jump_in" && discJumpInAction) {
              const dur = discJumpInAction.getClip().duration;
              if (!jumpInThumped && discJumpInAction.time >= dur * 0.72) {
                jumpInThumped = true;
                discoveryProps.triggerBoxThump(1.3);
              }
              if (discJumpInAction.time >= dur - 0.015) {
                discDigAction?.reset().play();
                setDiscBeat("digging");
              }
            } else if (discBeat === "digging") {
              if (goalQueued) {
                goalQueued = false;
                discJumpOutAction?.reset().play();
                jumpOutThumped = false;
                setDiscBeat("jump_out");
              } else if (scrapeQueue > 0) {
                scrapeQueue -= 1;
                gemThrownInThrowClip = false;
                discThrowAction?.reset().play();
                discoveryProps.triggerBoxThump(0.75);
                setDiscBeat("throw_gem");
              }
            } else if (discBeat === "throw_gem" && discThrowAction) {
              const dur = discThrowAction.getClip().duration;
              const throwNorm = dur > 0 ? Math.min(1, discThrowAction.time / dur) : 0;
              if (handRBone) {
                handRBone.updateWorldMatrix(true, false);
                handRBone.getWorldPosition(tmpGemHandPos);
                tmpGemHandPos.y += 0.095;
                tmpGemHandPos.z += 0.06;
              }
              if (!gemThrownInThrowClip && throwNorm >= 0.44) {
                gemThrownInThrowClip = true;
                discoveryProps.startGemThrow(tmpGemHandPos);
              }
              if (discThrowAction.time >= dur - 0.015) {
                if (goalQueued || discoveryCountRef.current >= discoveryGoalRef.current) {
                  goalQueued = false;
                  discJumpOutAction?.reset().play();
                  jumpOutThumped = false;
                  setDiscBeat("jump_out");
                } else {
                  discDigAction?.reset().play();
                  setDiscBeat("digging");
                }
              }
            } else if (discBeat === "jump_out" && discJumpOutAction) {
              const dur = discJumpOutAction.getClip().duration;
              if (!jumpOutThumped && discJumpOutAction.time >= dur * 0.14) {
                jumpOutThumped = true;
                discoveryProps.triggerBoxThump(1.35);
              }
              if (discJumpOutAction.time >= dur - 0.015) {
                setDiscBeat("celebrating");
              }
            }
          }
        } else if (!wasCarryRestored) {
          for (const cb of capeAnimatedBones) {
            cb.ready = false;
          }
          for (const rb of restBones) {
            rb.bone.position.copy(rb.position);
            rb.bone.quaternion.copy(rb.quaternion);
            rb.bone.scale.copy(rb.scale);
          }
          for (const entry of carryPinchTargets) {
            if (entry.mesh.morphTargetInfluences) {
              entry.mesh.morphTargetInfluences[entry.idx] = 0;
            }
          }
          carryAction?.setEffectiveWeight(0);
          if (walkAction) {
            walkAction.setEffectiveWeight(0);
            walkAction.time = 0;
          }
          if (waveAction) {
            waveAction.setEffectiveWeight(0);
            waveAction.time = 0;
          }
          discJumpInAction?.setEffectiveWeight(0);
          discDigAction?.setEffectiveWeight(0);
          discThrowAction?.setEffectiveWeight(0);
          discJumpOutAction?.setEffectiveWeight(0);
          writeSummonAction?.setEffectiveWeight(0);
          writeLoopAction?.setEffectiveWeight(0);
          writeFinishAction?.setEffectiveWeight(0);
          wasCarryRestored = true;
        }
      }

      const throwClipDur = discThrowAction?.getClip().duration ?? 1.4;
      const throwNormNow =
        discThrowAction && discBeat === "throw_gem"
          ? Math.min(1, discThrowAction.time / Math.max(0.01, throwClipDur))
          : 0;
      const showDiscoveryProps = targetDiscovery > 0 && modeRef.current === "studio";
      discoveryProps.update({
        dt: safeDt,
        elapsed,
        visible: showDiscoveryProps,
        beat: discBeat,
        throwNormalizedTime: throwNormNow,
        heldGemWorldPos: tmpGemHandPos,
        onGemImpact: () => {
          counterPulse = 1.0;
          const nextCount = discoveryCountRef.current + 1;
          onDiscoveryGemImpactRef.current?.();
          if (nextCount >= discoveryGoalRef.current) {
            goalQueued = true;
          }
        },
      });

      const showWritingProps = targetWriting > 0 && modeRef.current === "studio";
      if (showWritingProps) {
        if (handLBone) {
          handLBone.updateWorldMatrix(true, false);
          // Sample actual center of Hand_L palm/fingers (+0.035m along bone +Y) instead of wrist joint
          tmpHandLPos.set(0, 0.035, 0);
          handLBone.localToWorld(tmpHandLPos);
        }
        if (handRBone) {
          handRBone.updateWorldMatrix(true, false);
          // Sample actual center of Hand_R palm/fingers (+0.035m along bone +Y) instead of wrist joint
          tmpHandRPos.set(0, 0.035, 0);
          handRBone.localToWorld(tmpHandRPos);
        }
      }
      const wSummonDur = writeSummonAction?.getClip().duration ?? 1.47;
      const wLoopDur = writeLoopAction?.getClip().duration ?? 3.2;
      const wFinishDur = writeFinishAction?.getClip().duration ?? 1.33;
      const wSummonNorm =
        writeSummonAction && writeBeat === "summon"
          ? Math.min(1, writeSummonAction.time / Math.max(0.01, wSummonDur))
          : writeBeat === "summon"
            ? 0
            : 1;
      const wLoopNorm =
        writeLoopAction && writeBeat === "writing"
          ? (writeLoopAction.time / Math.max(0.01, wLoopDur)) % 1
          : 0;
      const wFinishNorm =
        writeFinishAction && (writeBeat === "finish" || writeBeat === "done")
          ? Math.min(1, writeFinishAction.time / Math.max(0.01, wFinishDur))
          : 0;
      writingProps.update({
        dt: safeDt,
        elapsed,
        visible: showWritingProps,
        beat: writeBeat,
        summonNormTime: wSummonNorm,
        loopNormTime: wLoopNorm,
        finishNormTime: wFinishNorm,
        handLWorldPos: tmpHandLPos,
        handRWorldPos: tmpHandRPos,
        mascotForwardOrigin: tmpMascotOrigin,
      });

      const debugKey =
        targetAnimation === "writing"
          ? `${targetAnimation}|${writeBeat}|props=${writingProps.root.visible ? 1 : 0}|w=${writingWeight.toFixed(2)}`
          : `${targetAnimation}|${discBeat}|box=${discoveryProps.root.visible ? 1 : 0}|w=${discoveryWeight.toFixed(2)}`;
      if (debugKey !== lastDebugAttr) {
        lastDebugAttr = debugKey;
        container.dataset.mastState = debugKey;
      }

      // Smoothly transition SDF expression over 220ms
      if (exprState.mix < 1.0) {
        exprState.mix = Math.min(1.0, exprState.mix + dt / 0.22);
      }
      if (exprState.impulse > 0.0) {
        exprState.impulse = Math.max(0.0, exprState.impulse - dt * 3.5);
      }

      // Expressive posture + idle float + periodic blink (attenuated during Walk, Carry, Discovery, or Writing)
      const activeExpr = exprState.activeExpr;
      const posture = getExpressionPosture(activeExpr);
      const damp = 1.0 - Math.exp(-dt * 7.5);
      const idleScale = Math.max(
        0,
        1.0 - carryWeight - walkWeight - discoveryWeight - writingWeight - waveWeight,
      );

      if (autoRotateRef.current) {
        autoRotateOffsetY += dt * 0.65;
      }
      if (Math.abs(spinImpulseVel) > 0.01) {
        accumulatedSpinY += spinImpulseVel * dt;
        spinImpulseVel *= Math.exp(-dt * 1.65);
      } else {
        spinImpulseVel = 0;
      }

      if (idleMotionRef.current) {
        const modeLift = modeRef.current === "floating" ? 0.018 : 0.0;
        const impulseHop =
          activeExpr === "wow" || activeExpr === "excited"
            ? Math.sin(exprState.impulse * Math.PI) * 0.028 * idleScale
            : 0.0;
        const jitterX =
          activeExpr === "angry" ? Math.sin(elapsed * 42.0) * 0.002 * exprState.impulse : 0.0;

        mascotPivot.position.x = jitterX;
        mascotPivot.position.y =
          modeLift +
          (posture.baseY + impulseHop + Math.sin(elapsed * posture.bobFreq) * posture.bobAmp) *
            idleScale;

        currentPitchX += (posture.pitchX * idleScale - currentPitchX) * damp;
        currentRollZ += (posture.rollZ * idleScale - currentRollZ) * damp;
        mascotPivot.rotation.x = currentPitchX;
        mascotPivot.rotation.z = currentRollZ;
        const idleYaw = autoRotateRef.current
          ? 0
          : Math.sin(elapsed * 0.9) * (activeExpr === "love" ? 0.08 : 0.055) * idleScale;
        mascotPivot.rotation.y = idleYaw + autoRotateOffsetY + accumulatedSpinY;

        if (elapsed >= nextAutoBlinkAt && blinkProgress < 0) {
          blinkProgress = 0;
          nextAutoBlinkAt = elapsed + 3.4 + Math.random() * 2.4;
        }
      } else {
        mascotPivot.position.set(0, 0, 0);
        currentPitchX += (0 - currentPitchX) * damp;
        currentRollZ += (0 - currentRollZ) * damp;
        mascotPivot.rotation.x = currentPitchX;
        mascotPivot.rotation.z = currentRollZ;
        mascotPivot.rotation.y = autoRotateOffsetY + accumulatedSpinY;
      }

      // Position expression accents group cleanly near head while carried
      accents.group.position.set(0, -0.08 * easeCarry, 0.18 * easeCarry);

      // Drive 220ms blink influence across SDF visor + fallback morph targets
      let blinkInfluence = 0.0;
      if (blinkProgress >= 0) {
        blinkProgress += dt / 0.22;
        blinkInfluence = blinkProgress >= 1 ? 0 : Math.sin(Math.min(blinkProgress, 1) * Math.PI);
        for (const entry of blinkTargets) {
          if (entry.mesh.morphTargetInfluences) {
            entry.mesh.morphTargetInfluences[entry.idx] = blinkInfluence;
          }
        }
        if (blinkProgress >= 1) {
          blinkProgress = -1;
        }
      }

      // Smooth cursor eye tracking (+ patient downward gaze bias while carried)
      let eyeTrackGain = eyeFollowCursorRef.current ? 1.0 : 0.0;
      if (activeExpr === "sad" || activeExpr === "tired") eyeTrackGain *= 0.35;
      else if (activeExpr === "thinking") eyeTrackGain *= 0.2;

      const lookDamp = 1.0 - Math.exp(-dt * 10.0);
      let goalLookX = targetLook.x * eyeTrackGain;
      let goalLookY = targetLook.y * eyeTrackGain - 0.0038 * easeCarry;
      if (isWritingActive && writeBeat === "writing") {
        const wCur = evalWritingCursor(wLoopNorm);
        goalLookX = wCur.lx * 0.012;
        goalLookY = -0.006 + wCur.ly * 0.0035;
      } else if (isWritingActive && (writeBeat === "finish" || writeBeat === "done")) {
        goalLookX = 0;
        goalLookY = 0.002;
      }
      currentLook.x += (goalLookX - currentLook.x) * lookDamp;
      currentLook.y += (goalLookY - currentLook.y) * lookDamp;

      visorUniforms.uExprFrom.value = exprState.fromIdx;
      visorUniforms.uExprTo.value = exprState.toIdx;
      visorUniforms.uExprMix.value = exprState.mix;
      visorUniforms.uBlink.value = blinkInfluence;
      visorUniforms.uTime.value = elapsed;
      visorUniforms.uEyeLook.value.copy(currentLook);

      // Update 3D floating expression accents (? / ?? / Zzz / ✦ / ♥ / 💢)
      accents.update(activeExpr, elapsed, dt, showAccentsRef.current);

      // Smoothly glide camera on entering / leaving Discovery framing
      if (cameraGoalActive) {
        const camDamp = 1.0 - Math.exp(-dt * 6.5);
        camera.position.lerp(cameraGoalPos, camDamp);
        controls.target.lerp(cameraGoalTarget, camDamp);
        if (
          camera.position.distanceTo(cameraGoalPos) < 0.008 &&
          controls.target.distanceTo(cameraGoalTarget) < 0.008
        ) {
          cameraGoalActive = false;
        }
      }

      controls.update();

      // Update projected 60 FPS Circle Lead Counter overlay anchor during Discovery
      if (counterPulse > 0) {
        counterPulse = Math.max(0, counterPulse - dt * 2.8);
      }
      const counterEl = counterOverlayRef.current;
      if (counterEl) {
        if (targetDiscovery > 0 && isDiscoveryActive && modeRef.current === "studio") {
          tmpProj.copy(DISCOVERY_COUNTER_WORLD_POS).project(camera);
          if (tmpProj.z < 1) {
            const px = (tmpProj.x * 0.5 + 0.5) * currentViewW;
            const py = (-tmpProj.y * 0.5 + 0.5) * currentViewH;
            const popScale = 1.0 + Math.sin(counterPulse * Math.PI) * 0.26;
            counterEl.style.visibility = "visible";
            counterEl.style.opacity = String(Math.min(1, discoveryWeight * 1.4));
            counterEl.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%) scale(${popScale.toFixed(3)})`;
          } else {
            counterEl.style.opacity = "0";
            counterEl.style.visibility = "hidden";
          }
        } else {
          counterEl.style.opacity = "0";
          counterEl.style.visibility = "hidden";
        }
      }

      // Drive real-time 3-chain cape physics from both turntable spin & mouse-drag orbit angular velocity
      const azNow = controls.getAzimuthalAngle();
      if (!kinematicsInitialized) {
        prevAzimuth = azNow;
        prevPivotRotY = mascotPivot.rotation.y;
        prevPivotPosY = mascotPivot.position.y;
        kinematicsInitialized = true;
      } else if (capeController) {
        const orbitSpinVel = -computeSignedAngleVelocity(prevAzimuth, azNow, dt) * 1.35;
        const pivotSpinVel = computeSignedAngleVelocity(prevPivotRotY, mascotPivot.rotation.y, dt);
        const verticalVel = (mascotPivot.position.y - prevPivotPosY) / Math.max(dt, 1e-4);

        capeController.update({
          dt,
          elapsed,
          spinAngularVel: pivotSpinVel + orbitSpinVel,
          verticalVel,
          forwardPitchRad: currentPitchX,
          respectAnimatedPose:
            isCarryActive || isWalkActive || isDiscoveryActive || isWritingActive,
        });
        prevAzimuth = azNow;
        prevPivotRotY = mascotPivot.rotation.y;
        prevPivotPosY = mascotPivot.position.y;
      }

      if (modeRef.current === "studio" && bloomStrengthRef.current > 0.005) {
        const comp = ensureComposer();
        if (bloomPass) {
          bloomPass.strength = bloomStrengthRef.current;
        }
        comp.render();
      } else {
        renderer.render(scene, camera);
      }
    };

    rafId = requestAnimationFrame(animate);

    return () => {
      disposed = true;
      liveRefs.current = null;
      cancelAnimationFrame(rafId);
      window.removeEventListener("pointermove", onPointerMove);
      controls.removeEventListener("start", onControlsStart);
      ro.disconnect();
      controls.dispose();

      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry?.dispose();
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach((m) => m?.dispose());
        }
      });

      discoveryProps.dispose();
      writingProps.dispose();
      accents.dispose();
      visorDisplayMat?.dispose();
      alphaTex.dispose();
      floorGeo.dispose();
      floorMat.dispose();
      shadowFloorGeo.dispose();
      shadowFloorMat.dispose();
      envRT.dispose();
      bloomPass?.dispose();
      renderTarget?.dispose();
      composer?.dispose();
      renderer.dispose();

      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [modelUrl]);

  const clampedGoal = Math.max(1, discoveryGoal);
  const progressRatio = Math.min(1, discoveryCount / clampedGoal);
  const ringSize = 62;
  const ringStroke = 4.5;
  const ringRadius = (ringSize - ringStroke) / 2;
  const ringCirc = 2 * Math.PI * ringRadius;
  const ringOffset = ringCirc * (1 - progressRatio);
  const isGoalHit = discoveryCount >= clampedGoal;

  return (
    <div className={cn("relative w-full h-full select-none", className)}>
      <div ref={containerRef} className="w-full h-full" aria-label="Interactive 3D MAST Mascot" />
      {/* Projected Circle Lead Counter target synced to 3D gem trajectory */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div
          ref={counterOverlayRef}
          data-testid="discovery-circle-counter"
          style={{ opacity: 0, visibility: "hidden" }}
          className="absolute top-0 left-0 flex flex-col items-center gap-1.5"
        >
          <div
            className={cn(
              "relative grid place-items-center rounded-full bg-[#091224]/95 border backdrop-blur-md",
              isGoalHit
                ? "border-emerald-300/75 shadow-[0_0_28px_rgba(52,211,153,0.55)]"
                : "border-emerald-400/35 shadow-[0_0_20px_rgba(16,185,129,0.28)]",
            )}
            style={{ width: ringSize, height: ringSize }}
          >
            <svg
              width={ringSize}
              height={ringSize}
              viewBox={`0 0 ${ringSize} ${ringSize}`}
              className="-rotate-90 transform"
            >
              <circle
                cx={ringSize / 2}
                cy={ringSize / 2}
                r={ringRadius}
                fill="none"
                stroke="rgba(255, 255, 255, 0.14)"
                strokeWidth={ringStroke}
              />
              <circle
                cx={ringSize / 2}
                cy={ringSize / 2}
                r={ringRadius}
                fill="none"
                stroke={isGoalHit ? "#34d399" : "#10b981"}
                strokeWidth={ringStroke}
                strokeLinecap="round"
                strokeDasharray={ringCirc}
                strokeDashoffset={ringOffset}
                style={{
                  transition: "stroke-dashoffset 320ms cubic-bezier(0.16, 1, 0.3, 1)",
                }}
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center leading-none">
              <span
                data-testid="discovery-counter-value"
                className={cn(
                  "text-base font-extrabold tabular-nums",
                  isGoalHit ? "text-emerald-300" : "text-white",
                )}
              >
                {discoveryCount}
              </span>
              <span className="text-[9px] font-medium tabular-nums text-white/50">
                / {clampedGoal}
              </span>
            </div>
          </div>
          <span
            className={cn(
              "px-2 py-0.5 rounded-full text-[10px] font-semibold tracking-wide border backdrop-blur-sm whitespace-nowrap",
              isGoalHit
                ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
                : "bg-[#091224]/85 border-white/15 text-emerald-300/90",
            )}
          >
            {isGoalHit ? "Goal Hit!" : "Leads Scraped"}
          </span>
        </div>
      </div>
    </div>
  );
}
