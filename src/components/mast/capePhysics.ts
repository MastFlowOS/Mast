import * as THREE from "three";

interface CapeBoneNode {
  bone: THREE.Bone;
  segIndex: number; // 0..4
  restQuat: THREE.Quaternion;
  liftAxisLocal: THREE.Vector3;
  swayAxisLocal: THREE.Vector3;
  curlAxisLocal: THREE.Vector3;
  liftAngle: number;
  liftVel: number;
  swayAngle: number;
  swayVel: number;
  curlAngle: number;
  curlVel: number;
}

export interface CapePhysicsController {
  hasRig: boolean;
  boneCount: number;
  update: (params: {
    dt: number;
    elapsed: number;
    spinAngularVel: number;
    verticalVel: number;
    forwardPitchRad: number;
    respectAnimatedPose?: boolean;
  }) => void;
  reset: () => void;
}

// 5-segment continuous spine springs: smooth C1 curve from upper shoulders down to flowing hem
const LIFT_STIFFNESS = [86, 62, 44, 31, 22] as const;
const LIFT_DAMPING = [12.0, 9.5, 7.4, 5.8, 4.4] as const;
const SWAY_STIFFNESS = [76, 54, 38, 27, 19] as const;
const SWAY_DAMPING = [10.8, 8.5, 6.6, 5.1, 3.9] as const;

// Smooth progressive lift & tangential sweep distribution across all 5 spine bones
const SEG_LIFT_SHARE = [0.21, 0.26, 0.28, 0.26, 0.21] as const;
const SEG_SWAY_SHARE = [0.12, 0.17, 0.21, 0.24, 0.25] as const;
const MIN_LIFT_FLOOR = [-0.014, -0.018, -0.022, -0.026, -0.028] as const;

function shortestAngleDelta(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

export function computeSignedAngleVelocity(
  prevAngle: number,
  nextAngle: number,
  dt: number,
): number {
  if (dt <= 1e-5) return 0;
  return shortestAngleDelta(prevAngle, nextAngle) / dt;
}

/**
 * Single continuous 5-segment spline cape controller (Cape_C_1..5):
 * Every vertex is driven smoothly by at most two adjacent spine bones, eliminating any cross-width
 * pinching or crinkling so the cape looks liquid-smooth both at static rest and during fast spins.
 */
export function createCapePhysicsController(modelRoot: THREE.Object3D): CapePhysicsController {
  modelRoot.updateMatrixWorld(true);

  const rootWorldQuat = new THREE.Quaternion();
  modelRoot.getWorldQuaternion(rootWorldQuat);
  const invRootWorldQuat = rootWorldQuat.clone().invert();

  const boneMap = new Map<string, THREE.Bone>();
  modelRoot.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh) {
      obj.frustumCulled = false;
    }
    if (obj instanceof THREE.Bone) {
      boneMap.set(obj.name, obj);
    }
  });

  const nodes: CapeBoneNode[] = [];
  const boneWorldQuat = new THREE.Quaternion();

  for (let s = 1; s <= 5; s += 1) {
    const bone = boneMap.get(`Cape_C_${s}`);
    if (!bone) continue;

    bone.getWorldQuaternion(boneWorldQuat);
    const boneInRootQuat = invRootWorldQuat.clone().multiply(boneWorldQuat);
    const invBoneInRoot = boneInRootQuat.clone().invert();

    const liftAxisLocal = new THREE.Vector3(1, 0, 0).applyQuaternion(invBoneInRoot).normalize();
    const swayAxisLocal = new THREE.Vector3(0, 1, 0).applyQuaternion(invBoneInRoot).normalize();
    const curlAxisLocal = new THREE.Vector3(0, 0, -1).applyQuaternion(invBoneInRoot).normalize();

    nodes.push({
      bone,
      segIndex: s - 1,
      restQuat: bone.quaternion.clone(),
      liftAxisLocal,
      swayAxisLocal,
      curlAxisLocal,
      liftAngle: 0,
      liftVel: 0,
      swayAngle: 0,
      swayVel: 0,
      curlAngle: 0,
      curlVel: 0,
    });
  }

  let smoothOmega = 0;
  let prevSmoothOmega = 0;
  let airLiftEnvelope = 0;
  let signedSwayEnvelope = 0;

  const qLift = new THREE.Quaternion();
  const qSway = new THREE.Quaternion();
  const qCurl = new THREE.Quaternion();
  const qCombined = new THREE.Quaternion();

  const reset = () => {
    smoothOmega = 0;
    prevSmoothOmega = 0;
    airLiftEnvelope = 0;
    signedSwayEnvelope = 0;
    for (const n of nodes) {
      n.liftAngle = 0;
      n.liftVel = 0;
      n.swayAngle = 0;
      n.swayVel = 0;
      n.curlAngle = 0;
      n.curlVel = 0;
      n.bone.quaternion.copy(n.restQuat);
    }
  };

  const update: CapePhysicsController["update"] = ({
    dt,
    elapsed,
    spinAngularVel,
    verticalVel,
    forwardPitchRad,
    respectAnimatedPose = false,
  }) => {
    if (nodes.length === 0 || dt <= 0) return;

    const clampedDt = Math.min(dt, 0.06);
    const subSteps = Math.max(1, Math.ceil(clampedDt / (1 / 120)));
    const h = clampedDt / subSteps;

    const clampedInputOmega = THREE.MathUtils.clamp(spinAngularVel, -26, 26);
    const animGain = respectAnimatedPose ? 0.48 : 1.0;

    for (let step = 0; step < subSteps; step += 1) {
      const subTime = elapsed - clampedDt + (step + 1) * h;

      const omegaFilter = 1 - Math.exp(-h * 30);
      prevSmoothOmega = smoothOmega;
      smoothOmega += (clampedInputOmega - smoothOmega) * omegaFilter;

      const angularAccel = THREE.MathUtils.clamp((smoothOmega - prevSmoothOmega) / h, -110, 110);
      const absW = Math.abs(smoothOmega);

      const instantFlight = 1 - Math.exp(-0.11 * absW * absW - 0.16 * absW);
      const liftRate = instantFlight > airLiftEnvelope ? 18.0 : 2.1;
      airLiftEnvelope += (instantFlight - airLiftEnvelope) * (1 - Math.exp(-h * liftRate));

      const instantSway =
        -Math.tanh(smoothOmega * 0.25) - THREE.MathUtils.clamp(angularAccel * 0.006, -0.28, 0.28);
      const swayRate = Math.abs(instantSway) > Math.abs(signedSwayEnvelope) ? 16.0 : 3.0;
      signedSwayEnvelope += (instantSway - signedSwayEnvelope) * (1 - Math.exp(-h * swayRate));

      const hopLift = THREE.MathUtils.clamp(-verticalVel * 1.7, -0.03, 0.5);
      const pitchClearance = Math.max(0, forwardPitchRad * 0.5);
      const minFloorFactor = respectAnimatedPose ? 0.0 : 1.0;

      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i];
        const s = n.segIndex;
        const parentNode = i > 0 ? nodes[i - 1] : null;

        // Ultra-subtle breathing drape at idle, flowing traveling S-wave only when actively flying
        const idleBreath = (0.008 + 0.005 * Math.sin(subTime * 1.45 - s * 0.65)) * (0.25 + 0.2 * s);
        const flightWave =
          airLiftEnvelope *
          (0.015 + 0.03 * (s / 4)) *
          Math.sin(subTime * (8.5 + absW * 0.7) - s * 0.9);

        const directLift =
          ((airLiftEnvelope * 1.06 + hopLift) * SEG_LIFT_SHARE[s] +
            (s <= 1 ? pitchClearance * 0.42 : 0) +
            idleBreath +
            flightWave) *
          animGain;

        const parentPropLift = parentNode
          ? parentNode.liftAngle * (SEG_LIFT_SHARE[s] / SEG_LIFT_SHARE[s - 1])
          : directLift;
        const floorMin = MIN_LIFT_FLOOR[s] * minFloorFactor;
        const targetLift = Math.max(
          floorMin,
          parentNode ? directLift * 0.52 + parentPropLift * 0.48 : directLift,
        );

        const idleSway = 0.005 * Math.sin(subTime * 1.1 - s * 0.55) * (0.2 + 0.2 * s);
        const directSway = (signedSwayEnvelope * SEG_SWAY_SHARE[s] + idleSway) * animGain;
        const parentPropSway = parentNode
          ? parentNode.swayAngle * (SEG_SWAY_SHARE[s] / SEG_SWAY_SHARE[s - 1])
          : directSway;
        const targetSway = parentNode ? directSway * 0.5 + parentPropSway * 0.5 : directSway;

        const targetCurl = signedSwayEnvelope * 0.08 * (0.25 + 0.2 * s) * animGain;

        const kL = LIFT_STIFFNESS[s];
        const cL = LIFT_DAMPING[s];
        n.liftVel += ((targetLift - n.liftAngle) * kL - n.liftVel * cL) * h;
        n.liftAngle += n.liftVel * h;

        if (n.liftAngle < floorMin) {
          n.liftAngle = floorMin;
          if (n.liftVel < 0) n.liftVel *= -0.15;
        }

        const kS = SWAY_STIFFNESS[s];
        const cS = SWAY_DAMPING[s];
        n.swayVel += ((targetSway - n.swayAngle) * kS - n.swayVel * cS) * h;
        n.swayAngle += n.swayVel * h;

        n.curlVel += ((targetCurl - n.curlAngle) * (kS * 0.9) - n.curlVel * (cS * 0.94)) * h;
        n.curlAngle += n.curlVel * h;
      }
    }

    for (const n of nodes) {
      qLift.setFromAxisAngle(n.liftAxisLocal, n.liftAngle);
      qSway.setFromAxisAngle(n.swayAxisLocal, n.swayAngle);
      qCurl.setFromAxisAngle(n.curlAxisLocal, n.curlAngle);

      const baseQuat = respectAnimatedPose ? n.bone.quaternion : n.restQuat;
      qCombined.copy(baseQuat).multiply(qLift).multiply(qSway).multiply(qCurl);
      n.bone.quaternion.copy(qCombined);
    }
  };

  return {
    hasRig: nodes.length > 0,
    boneCount: nodes.length,
    update,
    reset,
  };
}
