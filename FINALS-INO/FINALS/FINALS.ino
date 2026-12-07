/*
  機器手臂點動與手勢控制 (Jog + Gestures) —— 連續旋轉版 MG996R × 6
  ESP32 + WiFi + MQTT (broker.emqx.io)

  連續旋轉伺服馬達：訊號脈寬 = 轉速與方向，沒有角度。
    約 1500 us = 停止；小於 1500 往一個方向轉；大於 1500 往另一個方向轉；離 1500 越遠轉越快。

  安全設計：
1. 開機後「所有馬達都不輸出訊號」，直到網頁按下按鈕或送出手勢指令才會啟動。
2. 放開或到達目標行程 → 先送「停止脈寬」，再斷開訊號 (防止中立點微幅飄移緩慢爬行)。
3. 手動按住才轉：網頁按住時每 80~100 ms 重送指令；超過 300 ms 沒收到就自動停止。
     MQTT 斷線時立即停止全部。
4. 沒有位置回授，所以用「轉動時間 × 速度」推算行程 (travel) 來執行手勢與軟體上下限保護。

  需要的函式庫：ESP32Servo、PubSubClient     開發板：ESP32 Dev Module

  接線 (訊號腳)：拇指 25、食指 26、中指 27、無名指 32、小指 33、手腕 13
  馬達紅線接外部 5~6 V 電源 (≥5 A)，GND 與 ESP32 共地，禁止由 ESP32 供電。
  建議每條訊號線對 GND 各接一顆 10 kΩ 下拉電阻。

  手勢使用方式 (重要)：
1. 開機後先用網頁「手動點動」將 5 根手指調整到「完全張開」的位置。
2. 送出 Z 指令 (歸零)，將目前張開位置設為 travel = 0.0。
3. 之後送出 G,rock / G,paper / G,scissors / G,one / G,two / G,three / G,four / G,wave / G,ok / G,bird / G,thumbsup / G,peace / G,point / G,eyy / G,lsign / G,rockroll / G,mask,XXXXX 等指令，手指會自動轉動到目標行程並停止。
4. 請依實際機構拉線長度，微調下方的 CURL_TRAVEL 與 TRAVEL_MIN / TRAVEL_MAX，避免拉線過緊！

  MQTT 主題 (BASE = shutech/robotarm-jog/<DEVICE_ID>)：
    BASE/cmd     網頁 → ESP32，文字指令：
                   M,<馬達0~5>,<方向>   方向 1 / -1 = 兩個轉向，0 = 停止 (手動點動)
                   V,<速度>             脈寬偏移 us (20~400)，越大越快
                   G,<手勢名稱>         執行預設手勢：
                                        rock, paper, scissors, grab, release,
                                        highfive, wave, thumbsup, point, ok, bird,
                                        peace, eyy, lsign, rockroll,
                                        one, two, three, four, mask,<5位元>
                   S 或 R               停止全部 (緊急停止)
                   Z                    行程計數歸零 (將目前位置設為張開基準點 0.0)
    BASE/status  ESP32 → 網頁，JSON：{"t":[行程x10 ...],"m":[轉向 ...],"v":速度}
    BASE/online  "1"=在線 / "0"=離線 (retained + LWT)
*/

#include <WiFi.h>
#include <PubSubClient.h>
#include <ESP32Servo.h>
#include <math.h>
#include <string.h>

// ======================= 使用者設定 =======================
const char* WIFI_SSID = "DL";
const char* WIFI_PASS = "0932859879";

const char*    MQTT_HOST = "broker.emqx.io";
const uint16_t MQTT_PORT = 1883;
const char*    DEVICE_ID = "DL-RobotArm";      // 公用 broker，請改成獨一無二的名稱

#define N 6
// 腳位順序：[0]拇指, [1]食指, [2]中指, [3]無名指, [4]小指, [5]手腕
const uint8_t PIN[N]      = {25, 26, 27, 32, 33, 13};

// 各馬達「停止」脈寬 (us)，依實測校正
int STOP_US[N]            = {1500, 1500, 1500, 1500, 1500, 1500};

// 網頁「+」按鈕對應的實際轉向：1 或 -1
// 注意：請確保「+1 (正轉)」是手指「彎曲/握拳」方向，「-1 (反轉)」是「張開」方向；若相反請改成 -1
const int8_t DIR_SIGN[N]  = {1, -1, -1, 1, 1, 1};

int   jogOffsetUs = 200;             // 轉速：脈寬偏移量 (網頁可調)，200 反應較快，可依機構微調
const int OFFSET_MIN = 20, OFFSET_MAX = 400;

// 握拳目標行程量 (基準：中速 160 us 轉 1 秒 = 1.0)
// ⚠️ 第一次測試請先設小一點 (例如 1.5 ~ 2.5)，確認不會拉斷線後再逐步加大！
const float CURL_TRAVEL   = 2.2f;
const float POSE_TOL      = 0.12f;   // 行程到達容許誤差

// 行程上下限保護 (先限制在較安全的範圍，確認不卡線後可依實際拉線微調)
const float TRAVEL_MIN[N] = {-0.5f, -0.5f, -0.5f, -0.5f, -0.5f, -4.0f};
const float TRAVEL_MAX[N] = { 3.0f,  3.0f,  3.0f,  3.0f,  3.0f,  4.0f};

// 手腕揮手非阻塞參數
const uint32_t WAVE_STEP_MS    = 350;
const uint8_t  WAVE_HALF_SWINGS = 4;
const uint32_t WAVE_BEAT_MS    = 450; // 手指到位後停頓一拍再開始揮腕

const uint32_t FAILSAFE_MS   = 300;  // 手動點動超過這段時間沒收到按住指令就停止
const uint32_t STOP_HOLD_MS  = 150;  // 送出停止脈寬後，保持這麼久再斷開訊號
const uint32_t MAX_RUN_MS    = 8000; // 單次最長連續轉動時間 (保護機構)，到時間自動停止
const int PULSE_MIN_US = 500;
const int PULSE_MAX_US = 2500;
// ==========================================================

Servo    servos[N];
bool     attached[N]     = {false, false, false, false, false, false};
int8_t   dir[N]          = {0, 0, 0, 0, 0, 0};        // 目前轉向 (網頁座標)
uint32_t lastCmd[N]      = {0, 0, 0, 0, 0, 0};
uint32_t runStart[N]     = {0, 0, 0, 0, 0, 0};
uint32_t detachAt[N]     = {0, 0, 0, 0, 0, 0};
uint32_t lastTry[N]      = {0, 0, 0, 0, 0, 0};        // 最近一次收到手動轉動指令的時間
bool     locked[N]       = {false, false, false, false, false, false};
float    travel[N]       = {0, 0, 0, 0, 0, 0};

// 自動手勢控制狀態
bool     autoMode[N]     = {false, false, false, false, false, false};
float    targetTravel[N] = {0, 0, 0, 0, 0, 0};

// 手腕揮手狀態 (通道 5)
bool     wavePending     = false;
uint32_t waveStartAt     = 0;
bool     waveActive      = false;
uint8_t  waveStepsLeft   = 0;
int8_t   waveDir         = 1;
uint32_t waveNextAt      = 0;

WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);
String topicCmd, topicStatus, topicOnline;

uint32_t lastTick = 0, lastPub = 0, lastMqttTry = 0, lastWifiTry = 0;
bool     statusDirty = true;

int pulseFor(int i, int d) {
  int us = STOP_US[i] + d * DIR_SIGN[i] * jogOffsetUs;
  return constrain(us, PULSE_MIN_US, PULSE_MAX_US);
}

void startMotor(int i, int d) {
  if (!attached[i]) {
    servos[i].setPeriodHertz(50);
    servos[i].attach(PIN[i], PULSE_MIN_US, PULSE_MAX_US);
    attached[i] = true;
  }
  detachAt[i] = 0;
  if (dir[i] != d) runStart[i] = millis();
  dir[i] = d;
  lastCmd[i] = millis();
  servos[i].writeMicroseconds(pulseFor(i, d));
  statusDirty = true;
}

// 先送停止脈寬，稍後在 servoTick() 中斷開訊號
void stopMotor(int i) {
  autoMode[i] = false;
  if (i == 5) {
    wavePending = false;
    waveActive = false;
  }
  if (dir[i] == 0) return;
  dir[i] = 0;
  if (attached[i]) {
    servos[i].writeMicroseconds(STOP_US[i]);
    detachAt[i] = millis() + STOP_HOLD_MS;
  }
  statusDirty = true;
}

void stopAll() {
  wavePending = false;
  waveActive = false;
  waveStepsLeft = 0;
  for (int i = 0; i < N; i++) stopMotor(i);
}

// 設定五指目標行程 (通道 0~4：拇指、食指、中指、無名指、小指)
void moveToPose(float t0, float t1, float t2, float t3, float t4) {
  float targets[5] = {t0, t1, t2, t3, t4};
  for (int i = 0; i < 5; i++) {
    targetTravel[i] = constrain(targets[i], TRAVEL_MIN[i], TRAVEL_MAX[i]);
    float diff = targetTravel[i] - travel[i];
    if (fabsf(diff) <= POSE_TOL) {
      stopMotor(i);
    } else {
      locked[i] = false;
      autoMode[i] = true;
      startMotor(i, diff > 0 ? 1 : -1);
    }
  }
}

void beginWristWaveNow(uint32_t now) {
  wavePending = false;
  waveActive = true;
  waveStepsLeft = WAVE_HALF_SWINGS;
  waveDir = 1;
  waveNextAt = now + WAVE_STEP_MS;
  locked[5] = false;
  autoMode[5] = true;
  startMotor(5, waveDir);
}

void startPoseThenWave(float t0, float t1, float t2, float t3, float t4) {
  wavePending = false;
  waveActive = false;
  waveStepsLeft = 0;
  moveToPose(t0, t1, t2, t3, t4);
  wavePending = true;
  waveStartAt = millis() + WAVE_BEAT_MS;
}

void startWaveGesture() {
  // 手掌張開並啟動手腕左右揮動 (通道 5)
  moveToPose(0, 0, 0, 0, 0);
  beginWristWaveNow(millis());
}

bool fingersStillMoving() {
  for (int i = 0; i < 5; i++) {
    if (autoMode[i] || dir[i] != 0) return true;
  }
  return false;
}

void waveTick(uint32_t now) {
  if (wavePending) {
    if (fingersStillMoving()) {
      waveStartAt = now + WAVE_BEAT_MS;
      return;
    }
    if (now >= waveStartAt) {
      beginWristWaveNow(now);
    }
    return;
  }

  if (!waveActive) return;
  if (now < waveNextAt) return;
  if (waveStepsLeft > 1) {
    waveStepsLeft -= 1;
    waveDir = -waveDir;
    waveNextAt = now + WAVE_STEP_MS;
    startMotor(5, waveDir);
  } else {
    waveActive = false;
    waveStepsLeft = 0;
    stopMotor(5);
  }
}

void executeGesture(const char* pose) {
  if (strncmp(pose, "mask,", 5) == 0 && strlen(pose) == 10) {
    float t[5];
    for (int i = 0; i < 5; i++) {
      if (pose[5 + i] == '1') {
        t[i] = 0.0f;
      } else if (pose[5 + i] == '0') {
        t[i] = CURL_TRAVEL;
      } else {
        return;
      }
    }
    moveToPose(t[0], t[1], t[2], t[3], t[4]);
  } else if (strcmp(pose, "paper") == 0 ||
      strcmp(pose, "release") == 0 ||
      strcmp(pose, "highfive") == 0 ||
      strcmp(pose, "open") == 0) {
    moveToPose(0, 0, 0, 0, 0);
  } else if (strcmp(pose, "rock") == 0 ||
             strcmp(pose, "grab") == 0 ||
             strcmp(pose, "fist") == 0) {
    moveToPose(CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL);
  } else if (strcmp(pose, "rockroll") == 0) {
    startPoseThenWave(0, 0, CURL_TRAVEL, CURL_TRAVEL, 0);
  } else if (strcmp(pose, "scissors") == 0 ||
             strcmp(pose, "peace") == 0 ||
             strcmp(pose, "two") == 0) {
    moveToPose(CURL_TRAVEL, 0, 0, CURL_TRAVEL, CURL_TRAVEL);
  } else if (strcmp(pose, "thumbsup") == 0) {
    moveToPose(0, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL);
  } else if (strcmp(pose, "point") == 0) {
    moveToPose(CURL_TRAVEL, 0, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL);
  } else if (strcmp(pose, "one") == 0) {
    moveToPose(0, 0, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL);
  } else if (strcmp(pose, "ok") == 0) {
    moveToPose(CURL_TRAVEL, CURL_TRAVEL, 0, 0, 0);
  } else if (strcmp(pose, "bird") == 0) {
    moveToPose(CURL_TRAVEL, CURL_TRAVEL, 0, CURL_TRAVEL, CURL_TRAVEL);
  } else if (strcmp(pose, "eyy") == 0) {
    startPoseThenWave(0, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL, 0);
  } else if (strcmp(pose, "lsign") == 0) {
    startPoseThenWave(0, 0, CURL_TRAVEL, CURL_TRAVEL, CURL_TRAVEL);
  } else if (strcmp(pose, "three") == 0) {
    moveToPose(CURL_TRAVEL, 0, 0, 0, CURL_TRAVEL);
  } else if (strcmp(pose, "four") == 0) {
    moveToPose(CURL_TRAVEL, 0, 0, 0, 0);
  } else if (strcmp(pose, "wave") == 0) {
    startWaveGesture();
  }
}

void servoTick() {
  uint32_t now = millis();
  if (now - lastTick < 10) return;
  float dt = (now - lastTick) / 1000.0f;
  if (dt > 0.1f) dt = 0.1f;          // 避免卡頓時行程被一次積分過大
  lastTick = now;

  waveTick(now);

  for (int i = 0; i < N; i++) {
    if (dir[i] != 0) {
      // 1. 失效保護 (僅限手動點動模式) & 單次最長時間鎖定保護
      if (!autoMode[i] && now - lastCmd[i] > FAILSAFE_MS) { stopMotor(i); continue; }
      if (now - runStart[i] > MAX_RUN_MS) { locked[i] = true; stopMotor(i); continue; }

      // 2. 更新估算行程
      travel[i] += dir[i] * (jogOffsetUs / 160.0f) * dt;

      // 3. 自動手勢到達目標行程時停止 (手腕揮手由 waveTick 控制步數)
      if (autoMode[i] && i != 5) {
        if ((dir[i] > 0 && travel[i] >= targetTravel[i]) ||
            (dir[i] < 0 && travel[i] <= targetTravel[i])) {
          travel[i] = targetTravel[i];
          stopMotor(i);
          continue;
        }
      }

      // 4. 軟體行程上下限保護
      if ((dir[i] > 0 && travel[i] >= TRAVEL_MAX[i]) || (dir[i] < 0 && travel[i] <= TRAVEL_MIN[i])) {
        stopMotor(i);
      }
      statusDirty = true;
    } else if (attached[i] && detachAt[i] && now >= detachAt[i]) {
      servos[i].detach();
      attached[i] = false;
      detachAt[i] = 0;
    }
  }
}

void handleCommand(const char* payload, unsigned int len) {
  char buf[48];
  if (len == 0 || len >= sizeof(buf)) return;
  memcpy(buf, payload, len);
  buf[len] = 0;

  switch (buf[0]) {
    case 'M': {
      int i, d;
      if (sscanf(buf, "M,%d,%d", &i, &d) != 2 || i < 0 || i >= N) return;
      autoMode[i] = false;  // 手動操作優先，取消該馬達的自動手勢
      if (i == 5) {
        wavePending = false;
        waveActive = false;
      }
      uint32_t now = millis();
      if (d == 0) { locked[i] = false; stopMotor(i); break; }
      d = d > 0 ? 1 : -1;
      if (now - lastTry[i] > FAILSAFE_MS) locked[i] = false;   // 已經放開過，解除鎖定
      lastTry[i] = now;
      if (locked[i]) break;                                    // 單次轉太久：放開後才能再轉
      if ((d > 0 && travel[i] >= TRAVEL_MAX[i]) || (d < 0 && travel[i] <= TRAVEL_MIN[i])) {
        stopMotor(i);
        break;
      }
      startMotor(i, d);
      break;
    }
    case 'G': {
      if (buf[1] == ',' && buf[2] != '\0') {
        executeGesture(buf + 2);
      }
      break;
    }
    case 'V': {
      int v;
      if (sscanf(buf, "V,%d", &v) == 1) {
        jogOffsetUs = constrain(v, OFFSET_MIN, OFFSET_MAX);
        for (int i = 0; i < N; i++)                // 轉動中的馬達立刻套用新速度
          if (dir[i] != 0) servos[i].writeMicroseconds(pulseFor(i, dir[i]));
        statusDirty = true;
      }
      break;
    }
    case 'S':
    case 'R':
      stopAll();
      break;
    case 'Z':
      stopAll();
      for (int i = 0; i < N; i++) {
        travel[i] = 0;
        targetTravel[i] = 0;
      }
      statusDirty = true;
      break;
  }
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  handleCommand((const char*)payload, length);
}

void publishStatus() {
  char buf[128];
  int n = snprintf(buf, sizeof(buf),
                   "{\"t\":[%d,%d,%d,%d,%d,%d],\"m\":[%d,%d,%d,%d,%d,%d],\"v\":%d}",
                   (int)roundf(travel[0] * 10), (int)roundf(travel[1] * 10), (int)roundf(travel[2] * 10),
                   (int)roundf(travel[3] * 10), (int)roundf(travel[4] * 10), (int)roundf(travel[5] * 10),
                   dir[0], dir[1], dir[2], dir[3], dir[4], dir[5], jogOffsetUs);
  mqtt.publish(topicStatus.c_str(), (const uint8_t*)buf, n, false);
  lastPub = millis();
  statusDirty = false;
}

void mqttEnsure() {
  if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;
  if (millis() - lastMqttTry < 4000) return;
  lastMqttTry = millis();
  String cid = String("robotjog-") + DEVICE_ID + "-" + String((uint32_t)ESP.getEfuseMac(), HEX);
  if (mqtt.connect(cid.c_str(), nullptr, nullptr, topicOnline.c_str(), 0, true, "0")) {
    mqtt.publish(topicOnline.c_str(), "1", true);
    mqtt.subscribe(topicCmd.c_str());
    statusDirty = true;
    Serial.println("MQTT connected");
  } else {
    Serial.printf("MQTT failed rc=%d\n", mqtt.state());
  }
}

void wifiEnsure() {
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastWifiTry < 10000) return;
  lastWifiTry = millis();
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

void setup() {
  Serial.begin(115200);
  delay(200);

  // 開機時不 attach 任何馬達，確保所有馬達無訊號
  ESP32PWM::allocateTimer(0);
  ESP32PWM::allocateTimer(1);
  ESP32PWM::allocateTimer(2);
  ESP32PWM::allocateTimer(3);
  for (int i = 0; i < N; i++) pinMode(PIN[i], INPUT_PULLDOWN);
  Serial.println("\n=== Robot arm jog + gesture control: all motors OFF ===");

  String base = String("shutech/robotarm-jog/") + DEVICE_ID;
  topicCmd    = base + "/cmd";
  topicStatus = base + "/status";
  topicOnline = base + "/online";
  Serial.println("Topic: " + base);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  lastWifiTry = millis();

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
}

void loop() {
  wifiEnsure();
  mqttEnsure();

  if (mqtt.connected()) {
    mqtt.loop();
    uint32_t now = millis();
    if ((statusDirty && now - lastPub >= 100) || now - lastPub >= 2000) publishStatus();
  } else {
    stopAll();                     // 斷線 → 立即停止
  }

  servoTick();
}
