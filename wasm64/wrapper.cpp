// Minimal libjxl encoder binding for emscripten MEMORY64 (wasm64) builds.
// Mirrors the jsquash jxl_enc interface: Module.encode(data, w, h, options).
#include <emscripten.h>
#include <jxl/encode.h>
#include <jxl/types.h>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <vector>

static uint8_t* g_out = nullptr;
static size_t g_size = 0;
static int g_err = 0;
#define FAIL(n) do { g_err = (n)*1000 + (int)JxlEncoderGetError(enc); JxlEncoderDestroy(enc); return (uint8_t*)(intptr_t)(g_err ? g_err : (n)); } while(0)

extern "C" {

static uint8_t* g_in = nullptr;
EMSCRIPTEN_KEEPALIVE
uint8_t* jxl_alloc(size_t n) { free(g_in); g_in = (uint8_t*)malloc(n ? n : 1); return g_in; }

EMSCRIPTEN_KEEPALIVE
uint8_t* jxl_encode64(int width, int height, int lossless, int quality, int effort) {
  const uint8_t* rgba = g_in;
  free(g_out);
  g_out = nullptr;
  g_size = 0;

  JxlEncoder* enc = JxlEncoderCreate(nullptr);
  if (!enc) return nullptr;

  JxlBasicInfo info;
  JxlEncoderInitBasicInfo(&info);
  info.xsize = (uint32_t)width;
  info.ysize = (uint32_t)height;
  info.bits_per_sample = 8;
  info.num_color_channels = 3;
  info.alpha_bits = 8;
  info.num_extra_channels = 1;
  info.uses_original_profile = lossless ? JXL_TRUE : JXL_FALSE;
  if (JxlEncoderSetBasicInfo(enc, &info) != JXL_ENC_SUCCESS) FAIL(1);

  JxlPixelFormat fmt = { 4, JXL_TYPE_UINT8, JXL_NATIVE_ENDIAN };
  JxlEncoderFrameSettings* fs = JxlEncoderFrameSettingsCreate(enc, nullptr);
  if (!fs) FAIL(2);
  if (lossless) {
    if (JxlEncoderSetFrameLossless(fs, JXL_TRUE) != JXL_ENC_SUCCESS) FAIL(3);
  } else {
    float distance = (100 - quality) / 10.0f; // q90 -> d1.0, q100 -> d0 (clamped)
    if (distance < 0.1f) distance = 0.1f;
    if (JxlEncoderSetFrameDistance(fs, distance) != JXL_ENC_SUCCESS) { JxlEncoderDestroy(enc); return nullptr; }
  }
  JxlEncoderFrameSettingsSetOption(fs, JXL_ENC_FRAME_SETTING_EFFORT, effort);

  if (JxlEncoderAddImageFrame(fs, &fmt, (void*)rgba, (size_t)width * height * 4) != JXL_ENC_SUCCESS) {
    JxlEncoderDestroy(enc);
    FAIL(4);
  }
  JxlEncoderCloseInput(enc);

  std::vector<uint8_t> buf(1 << 20);
  uint8_t* next_out = buf.data();
  for (;;) {
    size_t avail = buf.size() - (size_t)(next_out - buf.data());
    JxlEncoderStatus st = JxlEncoderProcessOutput(enc, &next_out, &avail);
    if (st == JXL_ENC_ERROR) FAIL(5);
    if (st == JXL_ENC_SUCCESS) break;
    if (st == JXL_ENC_NEED_MORE_OUTPUT) {
      size_t used = (size_t)(next_out - buf.data());
      buf.resize(buf.size() * 2);
      next_out = buf.data() + used;
      continue;
    }
    JxlEncoderDestroy(enc);
    return nullptr;
  }
  JxlEncoderDestroy(enc);

  size_t total = (size_t)(next_out - buf.data());
  g_out = (uint8_t*)malloc(total ? total : 1);
  if (!g_out) return nullptr;
  memcpy(g_out, buf.data(), total);
  g_size = total;
  return g_out;
}

EMSCRIPTEN_KEEPALIVE
size_t jxl_out_size() { return g_size; }
EMSCRIPTEN_KEEPALIVE
int jxl_last_err() { return g_err; }

EMSCRIPTEN_KEEPALIVE
void jxl_free_out() { free(g_out); g_out = nullptr; g_size = 0; }

} // extern "C"
