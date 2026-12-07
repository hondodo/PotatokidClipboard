/*
 * wav_capture.ino — 粤语 KWS 训练数据采集固件（独立 sketch，不碰主固件）
 *
 * 用途：把 INMP441 的 1 秒音频通过串口发给 PC，由 capture.py 落成 WAV。
 *       采集/推理必须用同一条声学链路，MFCC 特征才对得上，所以这里
 *       完整复刻 potatokid_esp.ino 的 recordAndUpload() 采样处理：
 *         - INMP441 24bit 左对齐，I2S 给满 32bit 时隙，只取左声道
 *         - 24bit >> 16 截成 16bit
 *         - 一阶高通 40Hz 去直流（DMA 启动有缓慢衰减的直流偏置）
 *         - 16kHz / 16bit / mono
 *
 * 硬件：ESP32-S3，INMP441 接 BCLK=14 / WS=15 / SD=16（与主固件一致）。
 *       编译选项：FlashSize=16M,PSRAM=opi,CDCOnBoot=default,PartitionScheme=no_fs
 *       若串口传输出错，把波特率降到 460800 并同步改 capture.py。
 *
 * 串口协议（PC 发命令，ESP 回二进制）：
 *   PC  -> "PING\n"              存活检测
 *   ESP <- "PONG\n"
 *   PC  -> "REC <label>\n"       录 1 秒，label 是类别名（wake/c1/c2/.../noise/unknown）
 *   ESP <- "DATA <n> <label>\n"  n = 16bit 采样点数
 *   ESP <- <n*2 字节 PCM>        二进制
 *   ESP <- "END\n"
 *   出错时 ESP <- "ERR <msg>\n"
 *
 * 注意：串口收到 REC 时不能正在录，PC 端脚本必须等 END 再发下一条。
 */
#include <ESP_I2S.h>

static const int   PIN_BCLK      = 14;
static const int   PIN_WS        = 15;
static const int   PIN_SD        = 16;
static const uint32_t RATE       = 16000;
static const size_t  CAP_SAMPLES = RATE;      // 1 秒
static const uint32_t SKIP_MS    = 100;       // 丢 DMA 启动瞬态

I2SClass i2sMic;

static int32_t rawBuf[256 * 2];               // 一次读 256 帧（左右各 32bit）
static int16_t pcmBuf[CAP_SAMPLES];

void setup() {
  Serial.begin(921600);
  unsigned long t0 = millis();
  while (!Serial && millis() - t0 < 3000) delay(10);
  Serial.println("CAPTURE_READY");
}

void loop() {
  if (!Serial.available()) return;
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd == "PING") {
    Serial.println("PONG");
  } else if (cmd.startsWith("REC ")) {
    capture(cmd.substring(4));
  } else {
    Serial.println("ERR unknown_cmd");
  }
}

void capture(const String &label) {
  i2sMic.setPins(PIN_BCLK, PIN_WS, -1, PIN_SD);
  if (!i2sMic.begin(I2S_MODE_STD, RATE, I2S_DATA_BIT_WIDTH_32BIT,
                    I2S_SLOT_MODE_STEREO)) {
    Serial.println("ERR mic_init");
    return;
  }

  // 丢掉 DMA 刚启动的满幅毛刺，留着会顶住后续处理
  uint8_t dump[256 * 8];
  size_t drop = (size_t)RATE * SKIP_MS / 1000 * 8;
  while (drop) {
    size_t want = drop > sizeof(dump) ? sizeof(dump) : drop;
    size_t got = i2sMic.readBytes((char *)dump, want);
    if (!got) { delay(1); continue; }
    drop -= got;
  }

  size_t n = 0;
  while (n < CAP_SAMPLES) {
    size_t want = (CAP_SAMPLES - n) > 256 ? 256 : (CAP_SAMPLES - n);
    size_t got = i2sMic.readBytes((char *)rawBuf, want * 8);
    got -= got % 8;                            // 只处理完整帧
    size_t frames = got / 8;
    for (size_t f = 0; f < frames && n < CAP_SAMPLES; f++) {
      pcmBuf[n++] = (int16_t)(rawBuf[f * 2] >> 16);
    }
    if (!frames) delay(1);
  }
  i2sMic.end();

  // 一阶高通 40Hz 去直流，与主固件 recordAndUpload() 完全一致
  {
    const float hpA = 1.0f / (1.0f + 2.0f * PI * 40.0f / (float)RATE);
    float yPrev = 0.0f;
    int32_t xPrev = pcmBuf[0];
    for (size_t i = 0; i < n; i++) {
      int32_t x = pcmBuf[i];
      float y = hpA * (yPrev + (float)x - (float)xPrev);
      yPrev = y;
      xPrev = x;
      pcmBuf[i] = (int16_t)constrain(y, -32768, 32767);
    }
  }

  Serial.print("DATA ");
  Serial.print(n);
  Serial.print(" ");
  Serial.println(label);
  Serial.write((uint8_t *)pcmBuf, n * 2);
  Serial.println("\nEND");
}
