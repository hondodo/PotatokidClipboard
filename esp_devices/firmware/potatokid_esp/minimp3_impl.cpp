// minimp3 实现的唯一编译单元：MP3 软解（公共领域库）。
// .ino 侧只包含声明（不定义 MINIMP3_IMPLEMENTATION），避免重复符号。
// 只启用 Layer3（MP3）解码，减小固件体积。
#define MINIMP3_IMPLEMENTATION
#define MINIMP3_ONLY_MP3
#include "minimp3.h"
