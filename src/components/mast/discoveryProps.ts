import * as THREE from "three";

export type DiscoveryBeat =
  | "inactive"
  | "jump_in"
  | "digging"
  | "throw_gem"
  | "jump_out"
  | "celebrating";

export const DISCOVERY_COUNTER_WORLD_POS = new THREE.Vector3(-1.12, 0.9, 0.18);

type DebrisItem = {
  mesh: THREE.Mesh;
  active: boolean;
  age: number;
  life: number;
  vel: THREE.Vector3;
  rotVel: THREE.Vector3;
  baseScale: number;
};

type SparkItem = {
  mesh: THREE.Mesh;
  active: boolean;
  age: number;
  life: number;
  vel: THREE.Vector3;
  baseScale: number;
};

function createCardboardTexture(inner = false): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = inner ? "#593b21" : "#b88450";
    ctx.fillRect(0, 0, size, size);

    // Subtle corrugated cardboard vertical ribbing
    for (let x = 0; x < size; x += 4) {
      const shade = Math.sin(x * 0.45) * 6;
      ctx.fillStyle = inner
        ? `rgba(28, 16, 8, ${shade > 0 ? 0.12 : 0.04})`
        : `rgba(80, 48, 22, ${shade > 0 ? 0.08 : 0.02})`;
      ctx.fillRect(x, 0, 2, size);
    }

    // Subtle organic kraft paper flecks
    for (let i = 0; i < 650; i += 1) {
      const px = (i * 73) % size;
      const py = (i * 137 + i * 7) % size;
      ctx.fillStyle = i % 3 === 0 ? "rgba(255,236,210,0.06)" : "rgba(42,24,10,0.08)";
      ctx.fillRect(px, py, 2, 2);
    }

    if (!inner) {
      // Subtle seam border & amber kraft tape band near top
      ctx.fillStyle = "rgba(72, 42, 18, 0.18)";
      ctx.fillRect(0, 0, size, 8);
      ctx.fillRect(0, size - 6, size, 6);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Builds the 3D opened shipping cardboard box, dynamic debris emitter,
 * shiny emerald gem projectile, and impact burst particles for Discovery mode.
 */
export function createDiscoveryPropRig() {
  const root = new THREE.Group();
  root.visible = false;

  const cardboardTex = createCardboardTexture(false);
  const cardboardInnerTex = createCardboardTexture(true);

  const outerMat = new THREE.MeshStandardMaterial({
    map: cardboardTex,
    roughness: 0.86,
    metalness: 0.02,
    envMapIntensity: 0.35,
  });

  const innerMat = new THREE.MeshStandardMaterial({
    map: cardboardInnerTex,
    roughness: 0.92,
    metalness: 0.0,
    envMapIntensity: 0.18,
  });

  const tapeMat = new THREE.MeshStandardMaterial({
    color: 0xd8a85e,
    roughness: 0.58,
    metalness: 0.04,
    envMapIntensity: 0.45,
  });

  const boxGroup = new THREE.Group();
  root.add(boxGroup);

  // Dimensions tuned so Mast Pet's +-0.401m helmet & deep front visor fit inside cleanly without wall clipping!
  const boxW = 1.02;
  const boxH = 0.66;
  const boxD = 1.06;
  const wallT = 0.024;

  const makeBoxMesh = (w: number, h: number, d: number, mat: THREE.Material) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  };

  // Floor slab + recessed dark inner pad
  const floorPanel = makeBoxMesh(boxW, wallT, boxD, outerMat);
  floorPanel.position.y = wallT * 0.5;
  boxGroup.add(floorPanel);

  const innerFloor = makeBoxMesh(boxW - wallT * 2, 0.008, boxD - wallT * 2, innerMat);
  innerFloor.position.y = wallT + 0.004;
  boxGroup.add(innerFloor);

  // 4 Outer walls + inner liner panels (true hollow open box!)
  const wallLeft = makeBoxMesh(wallT, boxH, boxD, outerMat);
  wallLeft.position.set(-boxW * 0.5 + wallT * 0.5, boxH * 0.5, 0);
  boxGroup.add(wallLeft);

  const wallRight = makeBoxMesh(wallT, boxH, boxD, outerMat);
  wallRight.position.set(boxW * 0.5 - wallT * 0.5, boxH * 0.5, 0);
  boxGroup.add(wallRight);

  const wallBack = makeBoxMesh(boxW - wallT * 2, boxH, wallT, outerMat);
  wallBack.position.set(0, boxH * 0.5, -boxD * 0.5 + wallT * 0.5);
  boxGroup.add(wallBack);

  const wallFront = makeBoxMesh(boxW - wallT * 2, boxH, wallT, outerMat);
  wallFront.position.set(0, boxH * 0.5, boxD * 0.5 - wallT * 0.5);
  boxGroup.add(wallFront);

  // Inner dark shadow walls so inside cavity reads deep
  const innerWallH = boxH - 0.025;
  const innerBack = makeBoxMesh(boxW - wallT * 2.1, innerWallH, 0.006, innerMat);
  innerBack.position.set(0, innerWallH * 0.5 + 0.015, -boxD * 0.5 + wallT + 0.003);
  boxGroup.add(innerBack);

  const innerLeft = makeBoxMesh(0.006, innerWallH, boxD - wallT * 2.1, innerMat);
  innerLeft.position.set(-boxW * 0.5 + wallT + 0.003, innerWallH * 0.5 + 0.015, 0);
  boxGroup.add(innerLeft);

  const innerRight = makeBoxMesh(0.006, innerWallH, boxD - wallT * 2.1, innerMat);
  innerRight.position.set(boxW * 0.5 - wallT - 0.003, innerWallH * 0.5 + 0.015, 0);
  boxGroup.add(innerRight);

  // Packing tape accents on front/sides + subtle shipping diamond
  const frontTape = makeBoxMesh(0.11, 0.16, 0.006, tapeMat);
  frontTape.position.set(0, boxH - 0.08, boxD * 0.5 + 0.003);
  boxGroup.add(frontTape);

  const stripeFront = makeBoxMesh(boxW * 0.92, 0.032, 0.004, tapeMat);
  stripeFront.position.set(0, 0.085, boxD * 0.5 + 0.002);
  boxGroup.add(stripeFront);

  // 4 Articulated top flaps hinged along top rim (y = boxH)
  const flapThick = 0.018;
  const flapSidePivotL = new THREE.Group();
  flapSidePivotL.position.set(-boxW * 0.5 + wallT * 0.4, boxH, 0);
  const flapL = makeBoxMesh(0.018, 0.23, boxD - 0.04, outerMat);
  flapL.position.set(0, 0.115, 0);
  flapSidePivotL.add(flapL);
  boxGroup.add(flapSidePivotL);

  const flapSidePivotR = new THREE.Group();
  flapSidePivotR.position.set(boxW * 0.5 - wallT * 0.4, boxH, 0);
  const flapR = makeBoxMesh(0.018, 0.23, boxD - 0.04, outerMat);
  flapR.position.set(0, 0.115, 0);
  flapSidePivotR.add(flapR);
  boxGroup.add(flapSidePivotR);

  const flapBackPivot = new THREE.Group();
  flapBackPivot.position.set(0, boxH, -boxD * 0.5 + wallT * 0.4);
  const flapBack = makeBoxMesh(boxW - 0.04, 0.24, flapThick, outerMat);
  flapBack.position.set(0, 0.12, 0);
  flapBackPivot.add(flapBack);
  boxGroup.add(flapBackPivot);

  const flapFrontPivot = new THREE.Group();
  flapFrontPivot.position.set(0, boxH, boxD * 0.5 - wallT * 0.4);
  const flapFront = makeBoxMesh(boxW - 0.04, 0.22, flapThick, outerMat);
  flapFront.position.set(0, 0.11, 0);
  const flapFrontTape = makeBoxMesh(0.11, 0.16, 0.006, tapeMat);
  flapFrontTape.position.set(0, 0.08, flapThick * 0.5 + 0.003);
  flapFrontPivot.add(flapFront, flapFrontTape);
  boxGroup.add(flapFrontPivot);

  const baseFlapAngles = {
    left: 2.52, // ~144 deg folded neatly outward-down hugging side wall
    right: -2.52,
    back: -1.18, // ~68 deg flared backward for framing
    front: 2.32, // ~133 deg folded open toward camera
  };

  // Shiny Faceted Green Emerald Gem
  const gemGroup = new THREE.Group();
  gemGroup.visible = false;
  root.add(gemGroup);

  const gemMat = new THREE.MeshPhysicalMaterial({
    color: 0x10b981,
    emissive: 0x22c55e,
    emissiveIntensity: 1.05,
    roughness: 0.06,
    metalness: 0.12,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    flatShading: true,
    envMapIntensity: 1.9,
  });

  // 6-sided faceted gemstone (upper crown + elongated bottom pavilion)
  const gemGeo = new THREE.OctahedronGeometry(0.105, 0);
  gemGeo.scale(0.88, 1.24, 0.88);
  const gemMesh = new THREE.Mesh(gemGeo, gemMat);
  gemGroup.add(gemMesh);

  // Bright inner emerald core for unmistakable shine even in shadow
  const gemCore = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.058, 0),
    new THREE.MeshBasicMaterial({ color: 0xa7f3d0 }),
  );
  gemGroup.add(gemCore);

  const gemLight = new THREE.PointLight(0x34d399, 1.8, 2.2, 1.6);
  gemGroup.add(gemLight);

  // Orbiting diamond glints around gem
  const glintGeo = new THREE.OctahedronGeometry(0.018, 0);
  const glintMat = new THREE.MeshBasicMaterial({ color: 0xd1fae5 });
  const gemGlints: THREE.Mesh[] = [];
  for (let i = 0; i < 3; i += 1) {
    const gl = new THREE.Mesh(glintGeo, glintMat);
    gemGroup.add(gl);
    gemGlints.push(gl);
  }

  // Flying box debris pool (bursts out of open box top during "digging")
  const debrisGroup = new THREE.Group();
  root.add(debrisGroup);

  const debrisGeos = [
    new THREE.IcosahedronGeometry(0.036, 0), // crumpled paper ball
    new THREE.BoxGeometry(0.068, 0.048, 0.012), // card / envelope scrap
    new THREE.TorusGeometry(0.028, 0.01, 6, 12), // little cog / ring
    new THREE.BoxGeometry(0.055, 0.032, 0.016), // kraft cardboard chip
  ];
  const debrisMats = [
    new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.8 }),
    new THREE.MeshStandardMaterial({ color: 0xfde68a, roughness: 0.65 }),
    new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.25, metalness: 0.88 }),
    new THREE.MeshStandardMaterial({ color: 0xc48f5a, roughness: 0.85 }),
  ];

  const debrisPool: DebrisItem[] = [];
  for (let i = 0; i < 14; i += 1) {
    const mesh = new THREE.Mesh(
      debrisGeos[i % debrisGeos.length],
      debrisMats[i % debrisMats.length],
    );
    mesh.visible = false;
    debrisGroup.add(mesh);
    debrisPool.push({
      mesh,
      active: false,
      age: 0,
      life: 0.9,
      vel: new THREE.Vector3(),
      rotVel: new THREE.Vector3(),
      baseScale: 0.8 + (i % 4) * 0.16,
    });
  }

  // Emerald impact burst particles around Circle Lead Counter when gem hits
  const sparkGroup = new THREE.Group();
  root.add(sparkGroup);
  const sparkGeo = new THREE.OctahedronGeometry(0.026, 0);
  const sparkMat = new THREE.MeshBasicMaterial({ color: 0x34d399 });
  const sparkPool: SparkItem[] = [];
  for (let i = 0; i < 10; i += 1) {
    const mesh = new THREE.Mesh(sparkGeo, sparkMat);
    mesh.visible = false;
    sparkGroup.add(mesh);
    sparkPool.push({
      mesh,
      active: false,
      age: 0,
      life: 0.55,
      vel: new THREE.Vector3(),
      baseScale: 0.7 + (i % 3) * 0.25,
    });
  }

  let debrisSpawnTimer = 0;
  let debrisCursor = 0;
  let gemFlying = false;
  let gemFlightT = 0;
  let gemImpactFired = false;
  const gemStartPos = new THREE.Vector3();
  const gemTmpPos = new THREE.Vector3();

  let boxBounce = 0;
  let impactImpulse = 0;

  const triggerBoxThump = (strength = 1.0) => {
    boxBounce = Math.min(1.6, boxBounce + strength);
  };

  const spawnDebris = () => {
    const item = debrisPool[debrisCursor];
    debrisCursor = (debrisCursor + 1) % debrisPool.length;
    item.active = true;
    item.age = 0;
    item.life = 0.75 + Math.random() * 0.45;
    item.mesh.visible = true;
    item.mesh.position.set(
      (Math.random() - 0.5) * 0.48,
      0.56 + Math.random() * 0.08,
      (Math.random() - 0.5) * 0.42,
    );
    const angle = Math.random() * Math.PI * 2;
    const radialSpeed = 0.65 + Math.random() * 1.15;
    item.vel.set(
      Math.cos(angle) * radialSpeed,
      2.1 + Math.random() * 1.15,
      Math.sin(angle) * radialSpeed,
    );
    item.rotVel.set(
      (Math.random() - 0.5) * 14,
      (Math.random() - 0.5) * 14,
      (Math.random() - 0.5) * 14,
    );
  };

  const spawnImpactSparks = (center: THREE.Vector3) => {
    impactImpulse = 1.0;
    for (let i = 0; i < sparkPool.length; i += 1) {
      const sp = sparkPool[i];
      sp.active = true;
      sp.age = 0;
      sp.life = 0.48;
      sp.mesh.visible = true;
      sp.mesh.position.copy(center);
      const a = (i / sparkPool.length) * Math.PI * 2;
      const spd = 0.9 + (i % 2) * 0.45;
      sp.vel.set(Math.cos(a) * spd, Math.sin(a) * spd, (Math.random() - 0.5) * 0.4);
    }
  };

  const reset = () => {
    gemFlying = false;
    gemFlightT = 0;
    gemImpactFired = false;
    gemGroup.visible = false;
    debrisSpawnTimer = 0;
    boxBounce = 0;
    impactImpulse = 0;
    boxGroup.scale.set(1, 1, 1);
    boxGroup.rotation.set(0, 0, 0);
    for (const d of debrisPool) {
      d.active = false;
      d.mesh.visible = false;
    }
    for (const sp of sparkPool) {
      sp.active = false;
      sp.mesh.visible = false;
    }
  };

  const startGemThrow = (releaseWorldPos: THREE.Vector3) => {
    gemFlying = true;
    gemFlightT = 0;
    gemImpactFired = false;
    gemStartPos.copy(releaseWorldPos);
    gemGroup.position.copy(releaseWorldPos);
    gemGroup.visible = true;
  };

  const update = (params: {
    dt: number;
    elapsed: number;
    visible: boolean;
    beat: DiscoveryBeat;
    throwNormalizedTime: number;
    heldGemWorldPos?: THREE.Vector3;
    onGemImpact?: () => void;
  }) => {
    const { dt, elapsed, visible, beat, throwNormalizedTime, heldGemWorldPos, onGemImpact } =
      params;
    root.visible = visible;
    if (!visible) return;

    // 1. Cardboard box squash-stretch, wiggle, and 4-flap flutter
    boxBounce = Math.max(0, boxBounce - dt * 3.8);
    if (impactImpulse > 0) impactImpulse = Math.max(0, impactImpulse - dt * 2.5);

    const digIntensity = beat === "digging" ? 1.0 : 0.0;
    const digWiggleX = digIntensity * Math.sin(elapsed * 22.0) * 0.048;
    const digWiggleZ = digIntensity * Math.cos(elapsed * 18.0) * 0.036;
    const bounceWave = Math.sin(boxBounce * Math.PI * 2.2) * boxBounce * 0.085;
    const digSquash = digIntensity * (0.5 + 0.5 * Math.sin(elapsed * 16.0)) * 0.045;

    const sx = 1.0 + bounceWave + digSquash;
    const sy = 1.0 - (bounceWave + digSquash) * 0.85;
    const sz = 1.0 + bounceWave + digSquash;
    boxGroup.scale.set(sx, Math.max(0.75, sy), sz);
    boxGroup.rotation.set(digWiggleZ, 0, digWiggleX);

    const flapWag = digIntensity * 0.16 * Math.sin(elapsed * 20.0) + bounceWave * 1.4;
    flapSidePivotL.rotation.z = baseFlapAngles.left + flapWag;
    flapSidePivotR.rotation.z = baseFlapAngles.right - flapWag;
    flapBackPivot.rotation.x = baseFlapAngles.back - flapWag * 0.8;
    flapFrontPivot.rotation.x = baseFlapAngles.front + flapWag * 0.7;

    // 2. Spawn & step flying box debris while digging inside
    if (beat === "digging") {
      debrisSpawnTimer += dt;
      while (debrisSpawnTimer >= 0.11) {
        debrisSpawnTimer -= 0.11;
        spawnDebris();
      }
    } else {
      debrisSpawnTimer = 0;
    }

    for (const d of debrisPool) {
      if (!d.active) continue;
      d.age += dt;
      if (d.age >= d.life || d.mesh.position.y < 0.02) {
        d.active = false;
        d.mesh.visible = false;
        continue;
      }
      d.vel.y -= 7.8 * dt;
      d.mesh.position.addScaledVector(d.vel, dt);
      d.mesh.rotation.x += d.rotVel.x * dt;
      d.mesh.rotation.y += d.rotVel.y * dt;
      d.mesh.rotation.z += d.rotVel.z * dt;
      const lifeRatio = 1.0 - d.age / d.life;
      const popIn = Math.min(1.0, d.age / 0.08);
      d.mesh.scale.setScalar(d.baseScale * popIn * Math.min(1.0, lifeRatio * 1.6));
    }

    // 3. Shiny Green Gem: held in hands (Throw 0.12..0.46) -> flying parabolic arc -> impact!
    if (gemFlying) {
      gemFlightT += dt / 0.42;
      if (gemFlightT >= 1.0) {
        gemFlying = false;
        gemGroup.visible = false;
        if (!gemImpactFired) {
          gemImpactFired = true;
          spawnImpactSparks(DISCOVERY_COUNTER_WORLD_POS);
          onGemImpact?.();
        }
      } else {
        const u = gemFlightT;
        const ease = 1.0 - Math.pow(1.0 - u, 1.4);
        gemTmpPos.lerpVectors(gemStartPos, DISCOVERY_COUNTER_WORLD_POS, ease);
        gemTmpPos.y += Math.sin(u * Math.PI) * 0.56;
        gemGroup.position.copy(gemTmpPos);
        const pulse = 1.0 + 0.12 * Math.sin(u * Math.PI);
        gemGroup.scale.setScalar(pulse);
        gemMesh.rotation.y += dt * 11.0;
        gemMesh.rotation.z += dt * 6.5;
      }
    } else if (
      beat === "throw_gem" &&
      throwNormalizedTime >= 0.12 &&
      throwNormalizedTime < 0.46 &&
      heldGemWorldPos
    ) {
      gemGroup.visible = true;
      gemGroup.position.copy(heldGemWorldPos);
      const scaleIn = Math.min(1.0, (throwNormalizedTime - 0.12) / 0.12);
      gemGroup.scale.setScalar(scaleIn);
      gemMesh.rotation.y = elapsed * 4.5;
      gemMesh.rotation.z = Math.sin(elapsed * 3.0) * 0.2;
    } else if (!gemFlying) {
      gemGroup.visible = false;
    }

    if (gemGroup.visible) {
      for (let i = 0; i < gemGlints.length; i += 1) {
        const a = elapsed * 5.2 + (i * Math.PI * 2) / 3;
        gemGlints[i].position.set(Math.cos(a) * 0.17, Math.sin(a * 1.3) * 0.14, Math.sin(a) * 0.17);
        gemGlints[i].rotation.y = elapsed * 8.0 + i;
      }
    }

    // 4. Emerald impact sparks at counter ring
    for (const sp of sparkPool) {
      if (!sp.active) continue;
      sp.age += dt;
      if (sp.age >= sp.life) {
        sp.active = false;
        sp.mesh.visible = false;
        continue;
      }
      sp.mesh.position.addScaledVector(sp.vel, dt);
      sp.vel.multiplyScalar(Math.exp(-dt * 4.0));
      const fade = 1.0 - sp.age / sp.life;
      sp.mesh.scale.setScalar(sp.baseScale * fade);
      sp.mesh.rotation.y += dt * 9.0;
    }
  };

  const dispose = () => {
    cardboardTex.dispose();
    cardboardInnerTex.dispose();
    outerMat.dispose();
    innerMat.dispose();
    tapeMat.dispose();
    gemMat.dispose();
    (gemCore.material as THREE.Material).dispose();
    gemCore.geometry.dispose();
    gemGeo.dispose();
    glintGeo.dispose();
    glintMat.dispose();
    sparkGeo.dispose();
    sparkMat.dispose();
    debrisGeos.forEach((g) => g.dispose());
    debrisMats.forEach((m) => m.dispose());
    boxGroup.traverse((o) => {
      if (o instanceof THREE.Mesh) o.geometry.dispose();
    });
  };

  return {
    root,
    triggerBoxThump,
    startGemThrow,
    reset,
    update,
    dispose,
  };
}

export type DiscoveryPropRig = ReturnType<typeof createDiscoveryPropRig>;
