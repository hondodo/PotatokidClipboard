#pragma once
#include <stdint.h>
#include <stddef.h>

// Nonblocking HTTP body adapter. Transport owns timeouts and cancellation.
// No allocation; never returns chunk framing to the audio decoder.
template <class Transport> class HttpAudioBody {
 public:
  HttpAudioBody(Transport* transport, bool chunked) : net(transport), encoded(chunked) {}
  bool failed() const { return state == Bad; }
  bool ended() const { return state == Done; }
  size_t available() {
    if (!encoded) return net->available();
    unsigned budget = 256;
    while (budget-- && state != Bad && state != Done) {
      if (state == Data) {
        size_t n = net->available();
        return n < remaining ? n : remaining;
      }
      if (!net->available()) break;
      int c = net->read();
      if (c < 0) break;
      switch (state) {
        case Size: {
          int digit = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
          if (digit >= 0) {
            if (remaining > (UINT32_MAX - digit) / 16) { state = Bad; break; }
            remaining = remaining * 16 + digit; hasDigit = true;
          } else if (hasDigit && c == ';') { state = Extension; lineBytes = 0; }
          else if (hasDigit && c == '\r') state = SizeLf;
          else state = Bad;
          break;
        }
        case Extension:
          if (++lineBytes > 1024 || c == '\n') state = Bad;
          else if (c == '\r') state = SizeLf;
          break;
        case SizeLf:
          if (c != '\n') state = Bad;
          else { state = remaining ? Data : Trailer; lineBytes = 0; trailerBytes = 0; }
          break;
        case DataCr: state = c == '\r' ? DataLf : Bad; break;
        case DataLf:
          if (c != '\n') state = Bad;
          else { state = Size; remaining = 0; hasDigit = false; }
          break;
        case Trailer:
          if (++trailerBytes > 8192 || c == '\n') state = Bad;
          else if (c == '\r') state = TrailerLf;
          else ++lineBytes;
          break;
        case TrailerLf:
          if (c != '\n') state = Bad;
          else if (!lineBytes) state = Done;
          else { lineBytes = 0; state = Trailer; }
          break;
        default: state = Bad; break;
      }
    }
    return 0;
  }
  size_t readBytes(uint8_t* out, size_t count) {
    size_t n = available();
    if (count > n) count = n;
    if (!count) return 0;
    size_t got = net->readBytes(out, count);
    if (encoded) { remaining -= got; if (!remaining) state = DataCr; }
    return got;
  }
 private:
  enum State : uint8_t { Size, Extension, SizeLf, Data, DataCr, DataLf, Trailer, TrailerLf, Done, Bad };
  Transport* net;
  uint32_t remaining = 0;
  uint16_t lineBytes = 0, trailerBytes = 0;
  State state = Size;
  bool encoded, hasDigit = false;
};
