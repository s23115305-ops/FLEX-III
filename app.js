import { GestureTracker } from './gesture-tracker.js';

(() => {
  'use strict';

  const DEFAULTS = {
    deviceId: 'DL-RobotArm',
    brokerUrl: 'wss://broker.emqx.io:8084/mqtt'
  };
  const MOTORS = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky', 'Wrist'];
  const MOTOR_ZH = ['拇指', '食指', '中指', '无名指', '小指', '手腕'];
  const GESTURE_ZH = {
    'Closed fist': '握拳',
    'Open palm': '张开手掌',
    'Thumbs up': '竖拇指',
    'Peace sign': 'V 字手势',
    Pointing: '指向',
    'Middle finger': '中指手势',
    'Rock & roll': '摇滚手势',
    Eyy: '摇摆挥腕',
    'L sign': 'L 手势挥腕',
    'Custom one-finger pose': '自定义单指手势',
    'Custom two-finger pose': '自定义双指手势',
    'Custom three-finger pose': '自定义三指手势',
    'Custom four-finger pose': '自定义四指手势',
    'One finger': '单指手势',
    'Two fingers': '双指手势',
    'Three fingers': '三指',
    'Four fingers': '四指手势',
    Wave: '挥手'
  };
  const GESTURE_TO_POSE = {
    'Closed fist': 'grab',
    'Open palm': 'release',
    'Peace sign': 'peace',
    'Thumbs up': 'thumbsup',
    Pointing: 'point',
    'Middle finger': 'bird',
    'Rock & roll': 'rockroll',
    Eyy: 'eyy',
    'L sign': 'lsign',
    Wave: 'wave'
  };
  const isCustomOrCountGesture = (gesture) =>
    /^Custom (one|two|three|four)-finger pose$/i.test(gesture) ||
    /^(One|Two|Three|Four) fingers?$/i.test(gesture);
  const MIRROR_COOLDOWN_MS = 1800;

  // Hand Calculator (0–9 Chinese single-hand gestures)
  const DIGIT_HOLD_MS = 2200;
  const DIGIT_SETTLE_MS = 400;
  const DIGIT_REPEAT_PULSE_MS = 750;
  const CHINESE_DIGIT_SIGNS = {
    '0': { pose: 'rock', label: '0 · 零 (Fist)' },
    '1': { pose: 'point', label: '1 · 一 (Index)' },
    '2': { pose: 'peace', label: '2 · 二 (V-sign)' },
    '3': { pose: 'three', label: '3 · 三 (3 fingers)' },
    '4': { pose: 'mask,01111', label: '4 · 四 (4 fingers)' },
    '5': { pose: 'paper', label: '5 · 五 (Open palm)' },
    '6': { pose: 'mask,10001', label: '6 · 六 (Thumb+Pinky)' },
    '7': { pose: 'mask,11000', label: '7 · 七 (Thumb+Index)' },
    '8': { pose: 'mask,11100', label: '8 · 八 (Thumb+Index+Middle)' },
    '9': { pose: 'mask,11110', label: '9 · 九 (Thumb+Index+Middle+Ring)' }
  };

  // Decimal to Binary (no G,paper resets between bits)
  const BINARY_HOLD_MS = 2200;
  const BINARY_SETTLE_MS = 400;
  const BINARY_REPEAT_HOLD_MS = 650;

  const MOVES_ZH = { rock: '石头', paper: '布', scissors: '剪刀' };
  const POSES_ZH = {
    grab: '抓取',
    release: '松开',
    highfive: '击掌',
    wave: '挥手',
    rockroll: '摇滚手势',
    ok: 'OK 手势',
    bird: '中指手势',
    rock: '石头',
    paper: '布',
    scissors: '剪刀',
    thumbsup: '竖拇指',
    point: '指向',
    eyy: '摇摆挥腕',
    lsign: 'L 手势挥腕',
    one: '单指手势',
    two: '双指手势',
    three: '三指',
    four: '四指手势'
  };
  const bi = (english, chinese) => `${english} · ${chinese}`;
  const $ = (id) => document.getElementById(id);
  const setBilingualButton = (id, english, chinese) => {
    const element = $(id);
    if (element) element.textContent = `${english}\n${chinese}`;
  };
  const readStore = (key, fallback) => {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  };
  const writeStore = (key, value) => {
    try { localStorage.setItem(key, value); } catch { /* Storage may be disabled by the browser. */ }
  };

  let deviceId = readStore('deviceId', DEFAULTS.deviceId);
  let brokerUrl = readStore('brokerUrl', DEFAULTS.brokerUrl);
  let client = null;
  let deviceOnline = false;
  let lastStatusAt = 0;
  let status = null;
  let speed = Math.max(20, Math.min(400, Number(readStore('jogSpeed', '160')) || 160));
  let tracker = null;
  let cameraGesture = '';
  let cameraFingers = [false, false, false, false, false];
  let cameraConfidence = 0;
  let mirrorEnabled = false;
  let lastMirroredPose = '';
  let lastMirrorSentAt = 0;
  let gameLocked = false;

  let calcRunning = false;
  let calcAbortController = null;
  let binaryRunning = false;
  let binaryAbortController = null;

  const isSequenceBusy = () => gameLocked || calcRunning || binaryRunning;
  const heldMotors = new Map();
  const scores = { you: 0, robot: 0 };

  const baseTopic = () => `shutech/robotarm-jog/${deviceId}`;
  let toastTimer;
  function toast(message) {
    const element = $('toast');
    element.textContent = message;
    element.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => element.classList.remove('show'), 2400);
  }

  function publish(payload) {
    if (!client?.connected) return false;
    client.publish(`${baseTopic()}/cmd`, payload, { qos: 0 }, (error) => {
      if (error) toast(`${bi('Command failed', '命令失败')}: ${error.message}`);
    });
    return true;
  }

  function sendPose(poseName, { silentOffline = false, ignoreLock = false } = {}) {
    if (isSequenceBusy() && !ignoreLock) {
      if (!silentOffline) toast(bi('Wait for the active sequence to finish.', '请等待当前动作序列结束。'));
      return false;
    }
    const labelZh = POSES_ZH[poseName] || poseName;
    if (!deviceOnline || !publish(`G,${poseName}`)) {
      if (!silentOffline) {
        toast(bi(`ESP32 is offline. Pose G,${poseName} not sent.`, `ESP32 已离线，未发送动作 G,${poseName}。`));
      }
      return false;
    }
    toast(bi(`Sent pose G,${poseName}`, `已发送动作 G,${poseName}（${labelZh}）`));
    return true;
  }

  function sleepAbortable(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Aborted'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error('Aborted'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // --- Feature 1: Hand Calculator (0–9 Chinese Single-Hand Gestures) ---

  function evaluateMathExpression(raw) {
    const normalized = String(raw ?? '')
      .replace(/×/g, '*')
      .replace(/÷/g, '/')
      .replace(/−/g, '-')
      .replace(/\s+/g, '');
    if (!normalized) return { error: 'Enter an equation · 请输入算式' };

    const tokens = normalized.match(/\d+(?:\.\d+)?|[()+\-*/%]/g);
    if (!tokens || tokens.join('') !== normalized) {
      return { error: 'Invalid character in equation · 算式包含无效字符' };
    }

    let pos = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    function parseExpr() {
      let left = parseTerm();
      while (peek() === '+' || peek() === '-') {
        const op = consume();
        const right = parseTerm();
        left = op === '+' ? left + right : left - right;
      }
      return left;
    }

    function parseTerm() {
      let left = parseFactor();
      while (peek() === '*' || peek() === '/' || peek() === '%') {
        const op = consume();
        const right = parseFactor();
        if ((op === '/' || op === '%') && right === 0) throw new Error('DIV_ZERO');
        left = op === '*' ? left * right : op === '/' ? left / right : left % right;
      }
      return left;
    }

    function parseFactor() {
      if (peek() === '+') { consume(); return parseFactor(); }
      if (peek() === '-') { consume(); return -parseFactor(); }
      if (peek() === '(') {
        consume();
        const val = parseExpr();
        if (consume() !== ')') throw new Error('UNMATCHED_PAREN');
        return val;
      }
      const tok = consume();
      if (!tok || !/^\d+(?:\.\d+)?$/.test(tok)) throw new Error('BAD_TOKEN');
      return Number(tok);
    }

    try {
      const result = parseExpr();
      if (pos !== tokens.length || !Number.isFinite(result)) {
        return { error: 'Incomplete equation · 算式不完整' };
      }
      if (result < 0) {
        return { error: 'Answer must be ≥ 0 · 结果必须大于等于 0' };
      }
      if (!Number.isInteger(result)) {
        return { error: `Answer (${result.toFixed(2)}) must be a whole number · 结果必须为整数` };
      }
      return { value: BigInt(Math.trunc(result)) };
    } catch (err) {
      if (err?.message === 'DIV_ZERO') {
        return { error: 'Cannot divide by zero · 不能除以 0' };
      }
      return { error: 'Check parentheses/operators · 请检查括号或运算符' };
    }
  }

  function formatDecimalCalculation(rawValue) {
    const evaluated = evaluateMathExpression(rawValue);
    if (!evaluated || evaluated.error) {
      return { error: evaluated?.error || 'Enter an equation · 请输入算式' };
    }
    const valueStr = evaluated.value.toString();
    const digits = valueStr.split('');
    let totalMs = digits.length * (DIGIT_HOLD_MS + DIGIT_SETTLE_MS);
    for (let i = 0; i < digits.length - 1; i += 1) {
      if (digits[i + 1] === digits[i]) {
        totalMs += DIGIT_REPEAT_PULSE_MS;
      }
    }
    const estSeconds = (totalMs / 1000).toFixed(1);
    return {
      value: valueStr,
      digits,
      digitSequence: digits.join(' → '),
      digitCount: digits.length,
      estSeconds
    };
  }

  function updateCalcPreview() {
    const input = $('calcInput');
    const answerEl = $('calcAnswer');
    const digitsEl = $('calcDigits');
    const metaEl = $('calcMeta');
    if (!input || !answerEl) return;
    const formatted = formatDecimalCalculation(input.value);
    if (formatted.error) {
      answerEl.textContent = '—';
      if (digitsEl) digitsEl.textContent = '—';
      if (metaEl) metaEl.textContent = formatted.error;
      return;
    }
    answerEl.textContent = formatted.value;
    if (digitsEl) digitsEl.textContent = formatted.digitSequence;
    if (metaEl) {
      metaEl.textContent = `${formatted.digitCount} ${formatted.digitCount === 1 ? 'digit' : 'digits'} · ~${formatted.estSeconds}s`;
    }
  }

  function setCalcUiState(running, stepLabel = 'Idle · 待机') {
    calcRunning = running;
    if ($('btnSolveCalc')) $('btnSolveCalc').disabled = running || binaryRunning;
    if ($('btnStopCalc')) $('btnStopCalc').disabled = !running;
    if ($('calcInput')) $('calcInput').disabled = running;
    document.querySelectorAll('#calcPad [data-calc]').forEach((btn) => {
      btn.disabled = running;
    });
    if ($('calcStep')) $('calcStep').textContent = stepLabel;
  }

  function stopCalcSequence(sendStopCmd = false) {
    if (calcAbortController) {
      calcAbortController.abort();
      calcAbortController = null;
    }
    if (sendStopCmd) {
      publish('S');
    }
    setCalcUiState(false, 'Stopped · 已停止');
    if ($('btnSendBinary')) $('btnSendBinary').disabled = binaryRunning;
  }

  async function runDecimalCalculator() {
    if (isSequenceBusy()) return;
    const formatted = formatDecimalCalculation($('calcInput')?.value);
    if (formatted.error) {
      toast(formatted.error);
      return;
    }

    const { value, digits, digitSequence } = formatted;
    if ($('calcAnswer')) $('calcAnswer').textContent = value;
    if ($('calcDigits')) $('calcDigits').textContent = digitSequence;
    if (!deviceOnline) {
      toast(bi(`Answer = ${value} (${digitSequence}) · ESP32 offline.`, `结果 = ${value}（${digitSequence}）· ESP32 离线。`));
      setCalcUiState(false, `${value} · Offline`);
      return;
    }

    const controller = new AbortController();
    calcAbortController = controller;
    if ($('btnSendBinary')) $('btnSendBinary').disabled = true;
    setCalcUiState(true, `Answer: ${value}`);
    toast(bi(`Answer = ${value} · Flashing digits…`, `结果 = ${value} · 正在逐位演示…`));

    try {
      for (let i = 0; i < digits.length; i += 1) {
        const digit = digits[i];
        const nextDigit = digits[i + 1];
        const sign = CHINESE_DIGIT_SIGNS[digit] || CHINESE_DIGIT_SIGNS['0'];

        setCalcUiState(true, `Digit ${i + 1}/${digits.length}: ${sign.label}`);
        publish(`G,${sign.pose}`);

        await sleepAbortable(DIGIT_HOLD_MS, controller.signal);
        await sleepAbortable(DIGIT_SETTLE_MS, controller.signal);

        if (nextDigit !== undefined && nextDigit === digit) {
          setCalcUiState(true, `Repeat break: ${digit} → ${nextDigit}`);
          const pulsePose = digit === '0' ? 'paper' : 'rock';
          publish(`G,${pulsePose}`);
          await sleepAbortable(DIGIT_REPEAT_PULSE_MS, controller.signal);
        }
      }
      setCalcUiState(false, `Done ${value} · 完成`);
      toast(bi(`Finished flashing ${value}.`, `已完成数字演示 ${value}。`));
    } catch {
      // Aborted by stop or emergency stop.
    } finally {
      if (calcAbortController === controller) {
        calcAbortController = null;
        calcRunning = false;
        if ($('btnSolveCalc')) $('btnSolveCalc').disabled = binaryRunning;
        if ($('btnStopCalc')) $('btnStopCalc').disabled = true;
        if ($('calcInput')) $('calcInput').disabled = false;
        document.querySelectorAll('#calcPad [data-calc]').forEach((btn) => {
          btn.disabled = false;
        });
        if ($('btnSendBinary')) $('btnSendBinary').disabled = binaryRunning;
      }
    }
  }

  // --- Feature 2: Decimal to Binary (No G,paper Resets Between Bits) ---

  function formatBinaryValue(rawValue) {
    const cleaned = String(rawValue ?? '').trim();
    if (!/^\d+$/.test(cleaned)) return null;
    const bigVal = BigInt(cleaned);
    const bits = bigVal.toString(2);
    let totalMs = bits.length * (BINARY_HOLD_MS + BINARY_SETTLE_MS);
    for (let i = 0; i < bits.length - 1; i += 1) {
      if (bits[i + 1] === bits[i]) {
        totalMs += BINARY_REPEAT_HOLD_MS;
      }
    }
    const estSeconds = (totalMs / 1000).toFixed(1);
    return {
      value: bigVal.toString(),
      bits,
      bitCount: bits.length,
      estSeconds
    };
  }

  function updateBinaryPreview() {
    const input = $('binaryInput');
    const output = $('binaryOutput');
    const meta = $('binaryMeta');
    if (!input || !output) return;
    const formatted = formatBinaryValue(input.value);
    if (!formatted) {
      output.textContent = '—';
      if (meta) meta.textContent = 'Enter a whole number ≥ 0 · 请输入大于等于 0 的整数';
      return;
    }
    output.textContent = formatted.bits;
    if (meta) {
      meta.textContent = `${formatted.bitCount} ${formatted.bitCount === 1 ? 'bit' : 'bits'} · ~${formatted.estSeconds}s`;
    }
  }

  function setBinaryUiState(running, stepLabel = 'Idle · 待机') {
    binaryRunning = running;
    if ($('btnSendBinary')) $('btnSendBinary').disabled = running || calcRunning;
    if ($('btnStopBinary')) $('btnStopBinary').disabled = !running;
    if ($('binaryInput')) $('binaryInput').disabled = running;
    if ($('binaryStep')) $('binaryStep').textContent = stepLabel;
  }

  function stopBinarySequence(sendStopCmd = false) {
    if (binaryAbortController) {
      binaryAbortController.abort();
      binaryAbortController = null;
    }
    if (sendStopCmd) {
      publish('S');
    }
    setBinaryUiState(false, 'Stopped · 已停止');
    if ($('btnSolveCalc')) $('btnSolveCalc').disabled = calcRunning;
  }

  async function runDecimalToBinary() {
    if (isSequenceBusy()) return;
    const formatted = formatBinaryValue($('binaryInput')?.value);
    if (!formatted) {
      toast(bi('Enter a whole number of 0 or higher.', '请输入 0 或以上的整数。'));
      return;
    }

    const { value, bits } = formatted;
    if ($('binaryOutput')) $('binaryOutput').textContent = bits;
    if (!deviceOnline) {
      toast(bi(`Binary ${bits} previewed (ESP32 offline).`, `已生成二进制 ${bits}（ESP32 离线）。`));
      setBinaryUiState(false, `${bits} · Offline`);
      return;
    }

    const controller = new AbortController();
    binaryAbortController = controller;
    if ($('btnSolveCalc')) $('btnSolveCalc').disabled = true;
    setBinaryUiState(true, `Start ${value} → ${bits}`);
    toast(bi(`Translating ${value} (${bits})…`, `正在演示 ${value}（${bits}）…`));

    try {
      let activePose = '';
      for (let i = 0; i < bits.length; i += 1) {
        const bit = bits[i];
        const nextBit = bits[i + 1];
        const pose = bit === '1' ? 'point' : 'rock';
        const poseText = bit === '1' ? 'Pointing · 指向' : 'Closed fist · 握拳';

        setBinaryUiState(true, `Bit ${i + 1}/${bits.length}: ${bit} (${poseText})`);
        if (pose !== activePose) {
          publish(`G,${pose}`);
          activePose = pose;
        }

        await sleepAbortable(BINARY_HOLD_MS, controller.signal);
        await sleepAbortable(BINARY_SETTLE_MS, controller.signal);

        if (nextBit !== undefined && nextBit === bit) {
          setBinaryUiState(true, `Hold ${i + 1}/${bits.length}: Repeat ${bit}`);
          await sleepAbortable(BINARY_REPEAT_HOLD_MS, controller.signal);
        }
      }
      setBinaryUiState(false, `Done ${bits} · 完成`);
      toast(bi(`Finished binary ${bits}.`, `已完成二进制演示 ${bits}。`));
    } catch {
      // Aborted by stop or emergency stop.
    } finally {
      if (binaryAbortController === controller) {
        binaryAbortController = null;
        binaryRunning = false;
        if ($('btnSendBinary')) $('btnSendBinary').disabled = calcRunning;
        if ($('btnStopBinary')) $('btnStopBinary').disabled = true;
        if ($('binaryInput')) $('binaryInput').disabled = false;
        if ($('btnSolveCalc')) $('btnSolveCalc').disabled = calcRunning;
      }
    }
  }

  function stopAllSequences(sendStopCmd = false) {
    stopCalcSequence(false);
    stopBinarySequence(false);
    if (sendStopCmd) {
      publish('S');
    }
  }

  // --- Camera, Mirroring, Jog, RPS & MQTT ---

  function renderMirrorButton() {
    const button = $('btnMirror');
    if (!button) return;
    button.setAttribute('aria-pressed', String(mirrorEnabled));
    button.classList.toggle('active-toggle', mirrorEnabled);
    setBilingualButton(
      'btnMirror',
      mirrorEnabled ? 'Mirror: ON' : 'Mirror: OFF',
      mirrorEnabled ? '模仿：开启' : '模仿：关闭'
    );
  }

  function setMirrorEnabled(nextState) {
    mirrorEnabled = Boolean(nextState);
    lastMirroredPose = '';
    renderMirrorButton();
    toast(
      mirrorEnabled
        ? bi('Live mirror ON: recognized poses will send G,<pose>.', '自动模仿已开启：识别手势将发送 G,<动作>。')
        : bi('Live mirror OFF.', '自动模仿已关闭。')
    );
  }

  function maybeMirrorGesture(gesture, fingers) {
    if (!mirrorEnabled || !tracker || isSequenceBusy() || !deviceOnline) return;
    const mask = Array.isArray(fingers) && fingers.length === 5
      ? fingers.map((f) => (f ? '1' : '0')).join('')
      : '';

    let payloadPose = GESTURE_TO_POSE[gesture];
    if (!payloadPose && mask === '01110') {
      payloadPose = 'three';
    }
    if (!payloadPose && isCustomOrCountGesture(gesture) && mask && mask !== '00000') {
      payloadPose = `mask,${mask}`;
    }
    if (!payloadPose) return;

    const now = Date.now();
    if (payloadPose === lastMirroredPose && now - lastMirrorSentAt < MIRROR_COOLDOWN_MS * 2) return;
    if (now - lastMirrorSentAt < MIRROR_COOLDOWN_MS) return;

    if (!deviceOnline || !publish(`G,${payloadPose}`)) return;
    lastMirroredPose = payloadPose;
    lastMirrorSentAt = now;
    toast(bi(`Sent pose G,${payloadPose}`, `已发送动作 G,${payloadPose}`));
  }

  function setPill(id, state, label) {
    const pill = $(id);
    pill.className = `pill ${state}`;
    pill.lastChild.textContent = label;
  }

  function renderConnection() {
    const brokerConnected = Boolean(client?.connected);
    setPill('pillBroker', brokerConnected ? 'on' : client ? 'wait' : '', brokerConnected ? bi('Broker', '服务器') : client ? bi('Connecting', '连接中') : bi('Broker', '服务器'));
    setPill('pillDevice', deviceOnline ? 'on' : '', bi('Hand', '机械手'));
    $('networkStatus').textContent = deviceOnline ? bi('Device is online', '设备已连接') : brokerConnected ? bi('Waiting for ESP32', '等待 ESP32') : bi('Broker disconnected', '服务器已断开');
    $('modeText').textContent = deviceOnline ? bi('ESP32 online · manual jog available', 'ESP32 已连接 · 可手动点动') : brokerConnected ? bi('Connected to broker · waiting for device', '服务器已连接 · 等待设备') : bi('MQTT disconnected', 'MQTT 已断开');
    $('activeMode').textContent = deviceOnline ? bi('Manual jog', '手动点动') : bi('Offline', '离线');
    const heroLink = $('heroLink');
    if (heroLink) heroLink.textContent = deviceOnline ? 'ONLINE' : brokerConnected ? 'LINKED' : 'STANDBY';
    const stripMode = $('stripMode');
    const stripLink = $('stripLink');
    if (stripMode) stripMode.textContent = deviceOnline ? 'ONLINE' : brokerConnected ? 'LINKED' : 'STANDBY';
    if (stripLink) stripLink.textContent = brokerConnected ? 'ACTIVE' : 'STALLED';
  }

  function renderMotorStatus() {
    if (!status) {
      $('motorStatus').textContent = bi('No live motor data', '暂无电机数据');
      document.querySelectorAll('[data-travel-index]').forEach((element) => { element.textContent = bi('Travel —', '行程 —'); });
      return;
    }
    const active = status.m.map((direction, index) => direction ? `${MOTORS[index]} ${direction > 0 ? '+' : '−'} (${MOTOR_ZH[index]})` : null).filter(Boolean);
    $('motorStatus').textContent = active.length ? `${bi('Moving', '正在移动')}: ${active.join(' · ')}` : bi('All motors stopped', '所有电机已停止');
    status.t.forEach((value, index) => {
      const element = document.querySelector(`[data-travel-index="${index}"]`);
      if (element) element.textContent = `${bi('Travel', '行程')} ${(value / 10).toFixed(1)}`;
    });
  }

  function handleStatus(payload) {
    try {
      const message = JSON.parse(payload);
      if (!Array.isArray(message.t) || message.t.length !== 6 ||
          !Array.isArray(message.m) || message.m.length !== 6 ||
          !Number.isFinite(message.v)) return;
      status = {
        t: message.t.map(Number),
        m: message.m.map(Number),
        v: Number(message.v)
      };
      lastStatusAt = Date.now();
      deviceOnline = true;
      if (document.activeElement !== $('speed')) {
        $('speed').value = status.v;
      }
      $('speedVal').textContent = `${status.v} μs`;
      renderMotorStatus();
      renderConnection();
    } catch (error) {
      console.warn('Ignoring malformed ESP32 status packet.', error);
    }
  }

  function connect() {
    if (client) {
      client.end(true);
      client = null;
    }
    deviceOnline = false;
    status = null;
    $('topicHint').textContent = `Command: ${baseTopic()}/cmd · Status: ${baseTopic()}/status · Online: ${baseTopic()}/online`;
    if (typeof mqtt === 'undefined') {
      toast(bi('MQTT library failed to load.', 'MQTT 库加载失败。'));
      renderConnection();
      return;
    }

    client = mqtt.connect(brokerUrl, {
      clientId: `robotjog-web-${Math.random().toString(16).slice(2, 10)}`,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 3000,
      connectTimeout: 8000
    });
    const thisClient = client;
    thisClient.on('connect', () => {
      thisClient.subscribe([`${baseTopic()}/status`, `${baseTopic()}/online`], { qos: 0 });
      renderConnection();
    });
    thisClient.on('reconnect', renderConnection);
    thisClient.on('close', () => {
      deviceOnline = false;
      stopAllSequences(false);
      stopAllHeldMotors();
      renderConnection();
      renderMotorStatus();
    });
    thisClient.on('error', (error) => {
      console.error('MQTT connection error.', error);
      renderConnection();
    });
    thisClient.on('message', (topic, payload) => {
      const text = payload.toString();
      if (topic.endsWith('/online')) {
        deviceOnline = text === '1';
        if (deviceOnline) {
          lastStatusAt = Date.now();
        } else {
          status = null;
        }
        renderConnection();
        renderMotorStatus();
      } else if (topic.endsWith('/status')) {
        handleStatus(text);
      }
    });
    renderConnection();
  }

  function startJog(motor, direction, button) {
    if (heldMotors.has(motor)) return;
    if (!deviceOnline) {
      toast(bi('ESP32 is offline. No motor command sent.', 'ESP32 已离线，未发送电机指令。'));
      return;
    }
    stopAllSequences(false);
    button.classList.add('moving');
    const send = () => publish(`M,${motor},${direction}`);
    send();
    const timer = setInterval(send, 100);
    heldMotors.set(motor, { timer, button });
  }

  function stopJog(motor) {
    const active = heldMotors.get(motor);
    if (!active) return;
    clearInterval(active.timer);
    active.button.classList.remove('moving');
    heldMotors.delete(motor);
    publish(`M,${motor},0`);
  }

  function stopAllHeldMotors() {
    heldMotors.forEach(({ timer, button }) => {
      clearInterval(timer);
      button.classList.remove('moving');
    });
    heldMotors.clear();
  }

  function buildMotorControls() {
    const parent = $('motorControls');
    MOTORS.forEach((name, index) => {
      const row = document.createElement('div');
      row.className = 'motor-row';
      row.innerHTML = `<span class="motor-id"><span class="motor-name">${name} · ${MOTOR_ZH[index]}</span><small class="motor-value" data-travel-index="${index}">${bi('Travel —', '行程 —')}</small></span><button class="jog-btn" type="button" data-motor="${index}" data-dir="-1" aria-label="Hold to run ${name} in reverse / 按住使${MOTOR_ZH[index]}反转">− Reverse<small>− 反转</small></button><button class="jog-btn" type="button" data-motor="${index}" data-dir="1" aria-label="Hold to run ${name} forward / 按住使${MOTOR_ZH[index]}正转">+ Forward<small>+ 正转</small></button>`;
      row.querySelectorAll('.jog-btn').forEach((button) => {
        const motor = Number(button.dataset.motor);
        const direction = Number(button.dataset.dir);
        button.addEventListener('pointerdown', (event) => {
          event.preventDefault();
          button.setPointerCapture?.(event.pointerId);
          startJog(motor, direction, button);
        });
        ['pointerup', 'pointercancel', 'lostpointercapture', 'pointerleave'].forEach((eventName) => {
          button.addEventListener(eventName, () => stopJog(motor));
        });
        button.addEventListener('contextmenu', (event) => event.preventDefault());
      });
      parent.appendChild(row);
    });
  }

  function classifyMove(gesture) {
    if (/closed fist/i.test(gesture)) return 'rock';
    if (/open palm/i.test(gesture)) return 'paper';
    if (/peace sign|two fingers|two-finger/i.test(gesture)) return 'scissors';
    return null;
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function playGame(userMove) {
    if (isSequenceBusy()) return;
    if (!['rock', 'paper', 'scissors'].includes(userMove)) {
      toast(bi('Use a clear fist, open palm, or peace sign.', '请清晰地握拳、张开手掌或比出 V 字手势。'));
      return;
    }
    gameLocked = true;
    $('btnPlayCamera').disabled = true;
    if (deviceOnline) publish('G,paper');
    const robotMove = ['rock', 'paper', 'scissors'][Math.floor(Math.random() * 3)];
    $('gameResult').textContent = '…';
    $('gameMessage').textContent = `${bi(`Your move: ${userMove}`, `你的手势：${MOVES_ZH[userMove]}`)} · ${bi('Reveal in 3…', '3 秒后揭晓…')}`;
    for (let count = 2; count >= 0; count -= 1) {
      await wait(850);
      $('gameMessage').textContent = count
        ? `${bi(`Your move: ${userMove}`, `你的手势：${MOVES_ZH[userMove]}`)} · ${bi(`Reveal in ${count}…`, `${count} 秒后揭晓…`)}`
        : bi('Revealing robotic move…', '机器人正在出手…');
    }

    const sentToHand = deviceOnline && publish(`G,${robotMove}`);

    let result = 'DRAW';
    let resultZh = '平局';
    if (userMove !== robotMove) {
      const wins = (userMove === 'rock' && robotMove === 'scissors') ||
        (userMove === 'paper' && robotMove === 'rock') ||
        (userMove === 'scissors' && robotMove === 'paper');
      result = wins ? 'WIN' : 'LOSE';
      resultZh = wins ? '你赢了' : '你输了';
      scores[wins ? 'you' : 'robot'] += 1;
    }

    const handNote = sentToHand
      ? bi(`sent G,${robotMove}`, `已发送 G,${robotMove}`)
      : bi('ESP32 offline · phone-only', 'ESP32 离线 · 仅手机端');

    $('gameResult').textContent = bi(result, resultZh);
    $('gameMessage').textContent = `${bi('You', '你')}: ${userMove.toUpperCase()} (${MOVES_ZH[userMove]}) · ${bi('Robo', '机器人')}: ${robotMove.toUpperCase()} (${MOVES_ZH[robotMove]}) · ${handNote}`;
    $('scoreYou').textContent = scores.you;
    $('scoreRobot').textContent = scores.robot;
    gameLocked = false;
    if (cameraGesture && classifyMove(cameraGesture)) {
      $('btnPlayCamera').disabled = false;
    }
  }

  function renderCameraState(update) {
    const tracking = Boolean(update.tracking);
    const cameraActive = Boolean(tracker) && !update.stopped;
    $('trackingStatus').textContent = tracking ? bi('TRACKING', '追踪中') : cameraActive ? bi('SEARCHING', '搜索中') : bi('OFF', '关闭');
    $('cameraBadge').textContent = tracking ? bi('HAND DETECTED', '已检测到手') : cameraActive ? bi('SEARCHING', '搜索中') : bi('TRACKING OFF', '追踪已关闭');
    $('cameraBadge').classList.toggle('on', tracking);
    $('cameraFrame').classList.toggle('active', tracking || cameraActive);
    if (update.stopped) {
      tracker = null;
      cameraGesture = '';
      cameraFingers = [false, false, false, false, false];
      cameraConfidence = 0;
      lastMirroredPose = '';
      $('cameraFrame').classList.remove('active');
      setBilingualButton('btnCamera', 'Start camera', '开启摄像头');
      $('cameraPlaceholder').querySelector('strong').textContent = bi('Camera is off', '摄像头已关闭');
      $('cameraPlaceholder').querySelector('small').textContent = bi('Allow camera permission to recognize hand gestures', '允许摄像头权限以识别手势');
      $('recognized').textContent = bi('No gesture detected', '未检测到手势');
      $('gestureName').textContent = '—';
      $('gestureConfidence').textContent = bi('Confidence —', '置信度 —');
      $('btnPlayCamera').disabled = true;
    }
    if (tracking) {
      cameraGesture = update.gesture === 'Stabilizing…' ? '' : update.gesture;
      cameraFingers = Array.isArray(update.fingers) ? update.fingers : [false, false, false, false, false];
      cameraConfidence = update.confidence;
      const gestureLabel = update.gesture === 'Stabilizing…' ? bi('Stabilizing…', '识别中…') : `${update.gesture} · ${GESTURE_ZH[update.gesture] || '自定义手势'}`;
      $('recognized').textContent = gestureLabel;
      $('gestureName').textContent = gestureLabel;
      $('gestureConfidence').textContent = `${bi('Confidence', '置信度')} ${update.confidence}%`;
      $('btnPlayCamera').disabled = !classifyMove(cameraGesture) || isSequenceBusy();
      if (cameraGesture) {
        maybeMirrorGesture(cameraGesture, cameraFingers);
      }
    } else if (!update.stopped) {
      cameraGesture = '';
      cameraFingers = [false, false, false, false, false];
      cameraConfidence = 0;
      $('recognized').textContent = cameraActive ? bi('Searching for hand…', '正在寻找手部…') : bi('No gesture detected', '未检测到手势');
      $('gestureName').textContent = cameraActive ? bi('Searching…', '搜索中…') : bi('No gesture detected', '未检测到手势');
      $('gestureConfidence').textContent = bi('Confidence —', '置信度 —');
      $('btnPlayCamera').disabled = true;
    }
  }

  async function toggleCamera() {
    if (tracker) {
      await tracker.stop();
      return;
    }
    $('btnCamera').disabled = true;
    setBilingualButton('btnCamera', 'Loading vision model…', '正在加载视觉模型…');
    try {
      tracker = new GestureTracker($('cameraVideo'), renderCameraState);
      await tracker.start();
      $('cameraFrame').classList.add('active');
      setBilingualButton('btnCamera', 'Stop camera', '关闭摄像头');
      $('cameraPlaceholder').querySelector('strong').textContent = bi('Looking for a hand…', '正在寻找手部…');
      $('cameraPlaceholder').querySelector('small').textContent = bi('Keep your hand in view', '请将手保持在画面中');
      $('trackingStatus').textContent = bi('SEARCHING', '搜索中');
      $('cameraBadge').textContent = bi('SEARCHING', '搜索中');
    } catch (error) {
      console.error('Could not start camera gesture tracking.', error);
      await tracker?.stop();
      tracker = null;
      toast(`${bi('Camera unavailable', '摄像头不可用')}: ${error.message}`);
      setBilingualButton('btnCamera', 'Start camera', '开启摄像头');
      $('cameraFrame').classList.remove('active');
      $('trackingStatus').textContent = bi('OFF', '关闭');
    } finally {
      $('btnCamera').disabled = false;
    }
  }

  function init() {
    buildMotorControls();
    renderMirrorButton();
    updateCalcPreview();
    updateBinaryPreview();
    $('deviceId').value = deviceId;
    $('brokerUrl').value = brokerUrl;
    $('speed').value = speed;
    $('speedVal').textContent = `${speed} μs`;

    // Hand calculator listeners
    $('calcInput')?.addEventListener('input', updateCalcPreview);
    $('calcInput')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        runDecimalCalculator();
      }
    });
    $('calcPad')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-calc]');
      const input = $('calcInput');
      if (!btn || !input || calcRunning) return;
      const key = btn.dataset.calc;
      if (key === 'clear') {
        input.value = '';
      } else if (key === 'back') {
        input.value = input.value.slice(0, -1);
      } else {
        input.value += key;
      }
      updateCalcPreview();
    });
    $('btnSolveCalc')?.addEventListener('click', runDecimalCalculator);
    $('btnStopCalc')?.addEventListener('click', () => {
      stopCalcSequence(true);
      toast(bi('Calculator sequence stopped.', '已停止计算演示。'));
    });

    // Decimal to binary listeners
    $('binaryInput')?.addEventListener('input', updateBinaryPreview);
    $('btnSendBinary')?.addEventListener('click', runDecimalToBinary);
    $('btnStopBinary')?.addEventListener('click', () => {
      stopBinarySequence(true);
      toast(bi('Binary sequence stopped.', '已停止二进制演示。'));
    });

    $('speed').addEventListener('input', (event) => {
      speed = Number(event.target.value);
      $('speedVal').textContent = `${speed} μs`;
      writeStore('jogSpeed', String(speed));
      publish(`V,${speed}`);
    });
    $('btnZeroTravel')?.addEventListener('click', () => {
      stopAllSequences(false);
      stopAllHeldMotors();
      if (!publish('Z')) {
        toast(bi('ESP32 is offline. Zero command not sent.', 'ESP32 已离线，未发送归零指令。'));
      } else {
        toast(bi('Open pose zeroed (travel = 0.0).', '已将目前位置归零为张开基准 (travel = 0.0)。'));
      }
    });
    $('btnResetUniform')?.addEventListener('click', () => {
      stopAllSequences(false);
      stopAllHeldMotors();
      if (!publish('Z')) {
        toast(bi('ESP32 is offline. Uniform reset not sent.', 'ESP32 已离线，未发送统一归零指令。'));
      } else {
        toast(bi('Uniform start set (all travel = 0.0).', '已设为统一起点（全部行程归零 0.0）。'));
      }
    });
    $('btnStop').addEventListener('click', () => {
      stopAllSequences(false);
      stopAllHeldMotors();
      if (!publish('S')) toast(bi('ESP32 is offline. Stop command not delivered.', 'ESP32 已离线，停止指令未送达。'));
      else toast(bi('Stop-all command sent.', '已发送全部停止指令。'));
    });
    $('btnHighFive')?.addEventListener('click', () => sendPose('highfive'));
    $('btnWave')?.addEventListener('click', () => sendPose('wave'));
    $('btnGrab')?.addEventListener('click', () => sendPose('grab'));
    $('btnRelease')?.addEventListener('click', () => sendPose('release'));
    $('btnRockRoll')?.addEventListener('click', () => sendPose('rockroll'));
    $('btnOpenPose')?.addEventListener('click', () => {
      stopAllSequences(false);
      stopAllHeldMotors();
      sendPose('paper');
    });
    $('btnOk')?.addEventListener('click', () => sendPose('ok'));
    $('btnBird')?.addEventListener('click', () => sendPose('bird'));
    $('btnThumbsUp')?.addEventListener('click', () => sendPose('thumbsup'));
    $('btnPeace')?.addEventListener('click', () => sendPose('peace'));
    $('btnPoint')?.addEventListener('click', () => sendPose('point'));
    $('btnEyy')?.addEventListener('click', () => sendPose('eyy'));
    $('btnLSign')?.addEventListener('click', () => sendPose('lsign'));
    $('btnMirror')?.addEventListener('click', () => setMirrorEnabled(!mirrorEnabled));
    $('btnCamera').addEventListener('click', toggleCamera);
    document.querySelectorAll('[data-move]').forEach((button) => {
      button.addEventListener('click', () => playGame(button.dataset.move));
    });
    $('btnPlayCamera').addEventListener('click', () => {
      const move = classifyMove(cameraGesture);
      if (move) playGame(move);
    });
    $('btnResetGame').addEventListener('click', () => {
      scores.you = 0;
      scores.robot = 0;
      $('scoreYou').textContent = '0';
      $('scoreRobot').textContent = '0';
      $('gameResult').textContent = bi('Ready?', '准备好了吗？');
      $('gameMessage').textContent = bi('Choose a move or use a recognized camera gesture.', '选择手势，或使用摄像头识别的手势。');
    });
    $('btnConnect').addEventListener('click', () => {
      const id = $('deviceId').value.trim();
      const url = $('brokerUrl').value.trim();
      if (!/^[\w-]{1,48}$/.test(id) || !/^wss?:\/\//i.test(url)) {
        toast(bi('Enter a valid device ID and MQTT WebSocket URL.', '请输入有效的设备编号和 MQTT WebSocket 地址。'));
        return;
      }
      deviceId = id;
      brokerUrl = url;
      writeStore('deviceId', id);
      writeStore('brokerUrl', url);
      connect();
      toast(bi('Reconnecting to device…', '正在重新连接设备…'));
    });

    let deferredInstall = null;
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    const isAppleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const installButton = $('btnInstall');

    if (!isStandalone) {
      installButton.hidden = false;
      installButton.innerHTML = isAppleMobile
        ? 'Add to Home Screen<br><small lang="zh-Hant">加入主畫面</small>'
        : 'Install app<br><small lang="zh-Hant">安裝應用程式</small>';
    }

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredInstall = event;
      installButton.hidden = false;
      installButton.innerHTML = 'Install app<br><small lang="zh-Hant">安裝應用程式</small>';
    });
    window.addEventListener('appinstalled', () => {
      deferredInstall = null;
      installButton.hidden = true;
      toast(bi('F.L.E.X. app installed.', 'F.L.E.X. 應用程式已安裝。'));
    });
    installButton.addEventListener('click', async () => {
      if (deferredInstall) {
        await deferredInstall.prompt();
        await deferredInstall.userChoice;
        deferredInstall = null;
        return;
      }
      toast(isAppleMobile
        ? bi('Tap Share, then Add to Home Screen.', '點選「分享」，然後選擇「加入主畫面」。')
        : bi('Open the browser menu, then choose Install app or Add to Home screen.', '請開啟瀏覽器選單，然後選擇「安裝應用程式」或「加入主畫面」。'));
    });

    setInterval(() => {
      if (deviceOnline && Date.now() - lastStatusAt > 7000) {
        deviceOnline = false;
        status = null;
        renderConnection();
        renderMotorStatus();
      }
    }, 1500);
    window.addEventListener('pagehide', () => {
      stopAllSequences(false);
      stopAllHeldMotors();
      tracker?.stop();
    });
    window.addEventListener('blur', stopAllHeldMotors);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopAllHeldMotors();
    });
    connect();

    document.querySelectorAll('[data-scroll-target]').forEach((button) => {
      button.addEventListener('click', () => {
        const target = document.querySelector(button.dataset.scrollTarget);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
    document.querySelector('[data-stop-all]')?.addEventListener('click', () => {
      stopAllSequences(false);
      stopAllHeldMotors();
      if (!publish('S')) toast(bi('ESP32 is offline. Stop command not delivered.', 'ESP32 已离线，停止指令未送达。'));
      else toast(bi('Stop-all command sent.', '已发送全部停止指令。'));
    });

    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        });
      }, { threshold: 0.08 });
      document.querySelectorAll('main > .card, main > .buddy-note, main > .status-grid, main > .system-strip').forEach((element) => {
        element.classList.add('reveal-ready');
        observer.observe(element);
      });
    }

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch((error) => console.error('Service worker registration failed.', error));
    }
  }

  init();
})();