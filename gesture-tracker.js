const VISION_VERSION = '0.10.14';
const WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VERSION}/wasm`;
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const GESTURES = {
  '00000': 'Closed fist',
  '11111': 'Open palm',
  '10000': 'Thumbs up',
  '01000': 'Pointing',
  '00100': 'Middle finger',
  '01100': 'Peace sign',
  '11001': 'Rock & roll',
  '10001': 'Eyy',
  '11000': 'L sign'
};

const CUSTOM_COUNT_LABELS = {
  1: 'Custom one-finger pose',
  2: 'Custom two-finger pose',
  3: 'Custom three-finger pose',
  4: 'Custom four-finger pose'
};

function dist2D(a, b) {
  return Math.hypot((a?.x ?? 0) - (b?.x ?? 0), (a?.y ?? 0) - (b?.y ?? 0));
}

function isFingerExtended(landmarks, tipIdx, pipIdx, mcpIdx, wrist) {
  const tip = landmarks[tipIdx];
  const pip = landmarks[pipIdx];
  const mcp = landmarks[mcpIdx];
  if (!tip || !pip || !mcp || !wrist) return false;

  const tipToMcp = dist2D(tip, mcp);
  const pipToMcp = dist2D(pip, mcp);
  const tipToWrist = dist2D(tip, wrist);
  const pipToWrist = dist2D(pip, wrist);
  const mcpToWrist = dist2D(mcp, wrist);

  const extendedOut = tipToMcp > pipToMcp * 1.08 && tipToWrist > pipToWrist * 1.02;
  const extendedUp = tip.y < pip.y - 0.015 && tipToWrist > mcpToWrist * 1.02;
  return extendedOut || extendedUp;
}

function isThumbExtended(landmarks, wrist) {
  const thumbCmc = landmarks?.[1];
  const thumbMcp = landmarks?.[2];
  const thumbIp = landmarks?.[3];
  const thumbTip = landmarks?.[4];
  const indexMcp = landmarks?.[5];
  const pinkyMcp = landmarks?.[17];
  if (!wrist || !thumbCmc || !thumbMcp || !thumbIp || !thumbTip) return false;

  const tipToIndexMcp = indexMcp ? dist2D(thumbTip, indexMcp) : dist2D(thumbTip, thumbMcp);
  const ipToIndexMcp = indexMcp ? dist2D(thumbIp, indexMcp) : dist2D(thumbIp, thumbMcp);
  const tipToPinkyMcp = pinkyMcp ? dist2D(thumbTip, pinkyMcp) : dist2D(thumbTip, wrist);
  const ipToPinkyMcp = pinkyMcp ? dist2D(thumbIp, pinkyMcp) : dist2D(thumbIp, wrist);
  const tipToWrist = dist2D(thumbTip, wrist);
  const ipToWrist = dist2D(thumbIp, wrist);

  const spreadOut = tipToIndexMcp > ipToIndexMcp * 1.08 && tipToWrist > ipToWrist * 1.02;
  const awayFromPalm = (tipToPinkyMcp > ipToPinkyMcp * 1.04) || Math.abs(thumbTip.x - thumbMcp.x) > 0.025;
  return spreadOut && awayFromPalm;
}

function fingerState(landmarks, handedness) {
  const wrist = landmarks?.[0];
  const fingers = [
    isThumbExtended(landmarks, wrist),
    isFingerExtended(landmarks, 8, 6, 5, wrist),
    isFingerExtended(landmarks, 12, 10, 9, wrist),
    isFingerExtended(landmarks, 16, 14, 13, wrist),
    isFingerExtended(landmarks, 20, 18, 17, wrist)
  ];

  const handConfidence = Number.isFinite(handedness?.score) ? handedness.score : 0;
  const handVisible = Boolean(wrist && Number.isFinite(wrist.x) && Number.isFinite(wrist.y) && handConfidence >= 0.4);
  return {
    fingers: fingers.map(Number),
    confidence: handVisible ? handConfidence : 0
  };
}

function identifyGesture(fingers) {
  const bits = fingers.map((value) => (value >= 0.52 ? '1' : '0'));
  const key = bits.join('');
  if (GESTURES[key]) return GESTURES[key];
  const extendedCount = bits.filter((b) => b === '1').length;
  return CUSTOM_COUNT_LABELS[extendedCount] || `Custom ${extendedCount}-finger pose`;
}

export class GestureTracker {
  constructor(video, onUpdate) {
    this.video = video;
    this.onUpdate = onUpdate;
    this.stream = null;
    this.landmarker = null;
    this.frame = 0;
    this.running = false;
    this.starting = false;
    this.lastVideoTime = -1;
    this.smoothed = [0, 0, 0, 0, 0];
    this.lastStable = '';
    this.stableFrames = 0;
    this.wristHistory = [];
  }

  resetTrackingState() {
    this.smoothed = [0, 0, 0, 0, 0];
    this.lastStable = '';
    this.stableFrames = 0;
    this.lastVideoTime = -1;
    this.wristHistory = [];
  }

  detectWave(wrist, now, extendedCount) {
    if (!wrist || !Number.isFinite(wrist.x) || extendedCount < 4) return false;
    this.wristHistory.push({ x: wrist.x, t: now });
    this.wristHistory = this.wristHistory.filter((pt) => now - pt.t <= 900);
    if (this.wristHistory.length < 8) return false;

    let minX = Infinity;
    let maxX = -Infinity;
    let flips = 0;
    let lastDir = 0;
    let prevX = this.wristHistory[0].x;

    for (let i = 1; i < this.wristHistory.length; i += 1) {
      const x = this.wristHistory[i].x;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      const dx = x - prevX;
      if (Math.abs(dx) > 0.025) {
        const dir = Math.sign(dx);
        if (lastDir !== 0 && dir !== lastDir) flips += 1;
        lastDir = dir;
        prevX = x;
      }
    }

    return maxX - minX >= 0.18 && flips >= 3;
  }

  async createLandmarkerWithFallback(vision, files) {
    for (const delegate of ['GPU', 'CPU']) {
      try {
        return await vision.HandLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: MODEL_URL, delegate },
          runningMode: 'VIDEO',
          numHands: 1,
          minHandDetectionConfidence: 0.55,
          minHandPresenceConfidence: 0.55,
          minTrackingConfidence: 0.55
        });
      } catch (err) {
        if (delegate === 'CPU') throw err;
      }
    }
    return null;
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera access is not available in this browser or page context.');
    }
    if (!this.video) {
      throw new Error('Camera video element was not found.');
    }

    this.starting = true;
    this.resetTrackingState();

    try {
      const vision = await import(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VERSION}/+esm`);
      const files = await vision.FilesetResolver.forVisionTasks(WASM_URL);
      const landmarker = await this.createLandmarkerWithFallback(vision, files);
      if (!this.starting) {
        landmarker?.close();
        return;
      }
      this.landmarker = landmarker;

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 }
        }
      });
      if (!this.starting) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
      this.video.srcObject = this.stream;
      await this.video.play();

      this.running = true;
      this.starting = false;
      this.frame = requestAnimationFrame(() => this.detect());
    } catch (error) {
      this.starting = false;
      await this.stop();
      throw error;
    }
  }

  detect() {
    if (!this.running || !this.landmarker || !this.video || this.video.readyState < 2) {
      if (this.running) this.frame = requestAnimationFrame(() => this.detect());
      return;
    }

    if (this.video.currentTime !== this.lastVideoTime) {
      const now = performance.now();
      const result = this.landmarker.detectForVideo(this.video, now);
      this.lastVideoTime = this.video.currentTime;
      const landmarks = result.landmarks?.[0];

      if (!landmarks) {
        this.resetTrackingState();
        this.onUpdate?.({ tracking: false });
      } else {
        const detection = fingerState(landmarks, result.handednesses?.[0]?.[0]);
        detection.fingers.forEach((value, index) => {
          this.smoothed[index] = this.smoothed[index] * 0.65 + value * 0.35;
        });

        const boolFingers = this.smoothed.map((value) => value >= 0.52);
        const extendedCount = boolFingers.filter(Boolean).length;
        const waving = this.detectWave(landmarks[0], now, extendedCount);
        const gesture = waving ? 'Wave' : identifyGesture(this.smoothed);

        if (gesture === this.lastStable) {
          this.stableFrames += 1;
        } else {
          this.lastStable = gesture;
          this.stableFrames = 1;
        }

        this.onUpdate?.({
          tracking: true,
          fingers: boolFingers,
          gesture: this.stableFrames >= 3 ? gesture : 'Stabilizing…',
          confidence: Math.round(detection.confidence * 100)
        });
      }
    }

    if (this.running) {
      this.frame = requestAnimationFrame(() => this.detect());
    }
  }

  async stop() {
    this.starting = false;
    this.running = false;
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
    }
    if (this.landmarker) {
      try {
        this.landmarker.close();
      } catch {
        // Ignore cleanup errors on already-closed models.
      }
      this.landmarker = null;
    }
    this.resetTrackingState();
    this.onUpdate?.({ tracking: false, stopped: true });
  }
}